// The station report card's unattended daily run (decision 170 (1)): run by the Report cards
// workflow in the public repository, after 00:15Z, with a bucket key held as GitHub secrets.
//
// Two buckets, each through its S3-compatible API (tools/r2.mjs) with its own key, one
// account endpoint (CARDS_R2_ENDPOINT):
//   osn-capture, read only (CAPTURE_R2_ACCESS_KEY_ID, CAPTURE_R2_SECRET_ACCESS_KEY): the
//     Worker's bucket. The run only reads it, and its key cannot write.
//       capture/<day>/<ms>.gz       the day's capture rows, and the edges of the days beside it
//       removals/v1/cards-withheld.json  the withheld list the Worker keeps (decision 170 (6))
//   osn-cards, read and write (CARDS_R2_ACCESS_KEY_ID, CARDS_R2_SECRET_ACCESS_KEY): the cards'
//     own bucket, the one the Worker serves them from.
//       pairs/<mode>/<day>/<HH>.bin.gz   hour tables (kept 5 weeks); pairs/<mode>/<day>/done.json
//                                        written after all of a day's, so a day without it is missing
//       pairs/runs/<mode>/<day>.json     the last runs' judged items, pooled where a check is thin
//       pairs/figures/<mode>/<day>.json.gz   a run's figures, a week apart, for the weekly series
//                                        and the early figures' check
//       areas/v1/<day>.json, cards/v1/<asOf>-<built>/<shard>.json.gz, cards/v1/meta.json
//       cards/v1/frozen/<mode>.json      the offsets the Worker's 15-minute cron applies to
//                                        newcomers, with the provisional and early checks' results
//       cards/v1/provisional.json        the cron's provisional figures, which the run judges
//       wspr/stations/<month>/<day>.receivers.tsv.gz and cards/v1/wspr-check.json
//       rbn/stations/<month>/<day>.{receivers,senders}.tsv.gz and cards/v1/rbn-check.json
//
//   node tools/cards-daily.mjs
//     Builds yesterday's cards (CARDS_DAY=YYYY-MM-DD for another day). Any of the 7 days before
//     it that has no done marker (a run stopped part way, or never ran) is built again from
//     the capture first, the newest 2 a run; a day still missing is left out of the fit and
//     the pooling. Writes the day's hour tables and markers, run, figures, area tables, every
//     shard under a new folder of its own, the WSPR check on a month's last day when its
//     summaries are in the bucket, the RBN check likewise but only while RBN_CHECK is on (set
//     in the workflow's build step, "off" there until RBN says yes; off, any earlier RBN check
//     is taken away), and cards/v1/meta.json, which names that folder and puts
//     the new set in force; then each mode's frozen offsets, at a fixed key. Then prunes hour
//     tables older than 5 weeks and card sets older than 3 days (the frozen offsets and the
//     cron's files are in no set's folder, and are never pruned).
//     The frozen offsets go after the meta file, not before it and not in the set's folder:
//     the cron reads them without first reading the meta file, and until they are written it
//     keeps the day before's. A station the new cards cover is served its card whatever the
//     cron's figures say (the card's shard is read first), so for those seconds nothing is
//     wrong; offsets written first could count a station as a newcomer whose card is not in
//     force yet. Their provisional check is the one judged against the cards they follow.
//     With any of the five secrets missing it does nothing, says so and succeeds. A day
//     already in force is not built again unless CARDS_FORCE=1 (with RBN_CHECK off, its RBN
//     check is still taken away); a day older than the one in
//     force never is. A day built again keeps its asOf, and so its ETag (src/cards.ts): a client
//     that sends that back can get a 304 for a card that changed or was newly withheld, until the
//     next daily run.
//   node tools/cards-daily.mjs fresh <api origin>
//     The stale alarm: fails when the served daily proof says `stale` (the run in force is over
//     36 hours old). Before cards were first served, no cards (HTTP 404 or 503) is not a
//     failure; the first time the proof is served it leaves cards/v1/served.json, and from
//     then on no cards, or no meta file in the bucket, fails.
//
// It prints counts, sizes and times only: never a callsign, a key's secret or an endpoint.
// An error it did not write itself is printed by its name and step alone, since its message
// could quote what it read.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { r2Store } from "./r2.mjs";

const CARDS_SECRETS = ["CARDS_R2_ENDPOINT", "CARDS_R2_ACCESS_KEY_ID", "CARDS_R2_SECRET_ACCESS_KEY"];
export const SECRETS = [...CARDS_SECRETS, "CAPTURE_R2_ACCESS_KEY_ID", "CAPTURE_R2_SECRET_ACCESS_KEY"];
export const CARDS_BUCKET = "osn-cards", CAPTURE_BUCKET = "osn-capture";
const META_KEY = "cards/v1/meta.json";
/** Left by the stale alarm the first time it finds cards served. */
const SERVED_KEY = "cards/v1/served.json";
const WITHHELD_KEY = "removals/v1/cards-withheld.json";
const WSPR_KEY = "cards/v1/wspr-check.json";
const RBN_KEY = "cards/v1/rbn-check.json";
/** The cron's provisional figures (src/provisional.ts), which the run judges against its own. */
const PROVISIONAL_KEY = "cards/v1/provisional.json";
const frozenKey = (mode) => `cards/v1/frozen/${mode}.json`;
const DAY_MS = 86_400_000;
/** Hour tables are kept for the 35 UTC days that end with the run's day: 5 weeks. */
export const KEEP_DAYS = 35;
/** Card sets kept: those of the day in force and the two before it. */
const KEEP_SETS = 3;
/** The day is built once its capture's last hour is closed (10 minutes) and stored. */
const SETTLE_MS = 15 * 60_000;
const STALE_S = 36 * 3600;
const CONCURRENT = 16;
/** Days before the run's day built again in one run, at most: each is a day's capture, about 1.5 GB. */
const REBUILD_MAX = 2;
const DONE = (mode, day) => `pairs/${mode}/${day}/done.json`;
const HOUR = /\/\d{2}\.bin\.gz$/;

const log = (msg) => console.log(`cards: ${msg}`);
/** An error whose message this file wrote, and so may be printed. */
const said = (msg) => Object.assign(new Error(msg), { said: true });
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s ?? "") && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const dayPlus = (day, k) => new Date(Date.parse(`${day}T00:00:00Z`) + k * DAY_MS).toISOString().slice(0, 10);
const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;

/** Runs f on every item, n at a time. */
export async function each(items, n, f) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await f(items[i++]);
  }));
}
/** Three tries, a second and then two apart. */
export async function retry(f) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await f();
    } catch (e) {
      if (attempt >= 3) throw e;
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}

/** The cards' bucket, read and write. */
const cardsStore = (env) => r2Store({ endpoint: env.CARDS_R2_ENDPOINT, bucket: CARDS_BUCKET, accessKeyId: env.CARDS_R2_ACCESS_KEY_ID, secretAccessKey: env.CARDS_R2_SECRET_ACCESS_KEY });
/** The capture bucket, read only: no put or del to call, and a key that could not. */
function captureStore(env) {
  const { get, list } = r2Store({ endpoint: env.CARDS_R2_ENDPOINT, bucket: CAPTURE_BUCKET, accessKeyId: env.CAPTURE_R2_ACCESS_KEY_ID, secretAccessKey: env.CAPTURE_R2_SECRET_ACCESS_KEY });
  return { get, list };
}

/** The RBN switch off: any earlier RBN check is taken away, on every run that reads the bucket. */
async function rbnOff(bucket) {
  await retry(() => bucket.del(RBN_KEY));
  log("the RBN check is off (RBN_CHECK is not on): none made, none served");
}

/** The daily run. Returns the exit code. */
export async function daily(env = process.env, now = Date.now()) {
  const missing = SECRETS.filter((s) => !env[s]);
  if (missing.length) {
    log(`no bucket key (${missing.join(", ")} not set): nothing done`);
    return 0;
  }
  let step = "start";
  try {
    const day = env.CARDS_DAY || new Date(now - DAY_MS).toISOString().slice(0, 10);
    if (!isDay(day)) throw said("CARDS_DAY must be a UTC day, YYYY-MM-DD");
    const start = Date.parse(`${day}T00:00:00Z`), end = start + DAY_MS, asOf = end / 1000;
    if (now < end + SETTLE_MS) throw said(`${day} is not closed yet: its cards are built from ${new Date(end + SETTLE_MS).toISOString()}`);
    const bucket = cardsStore(env), capture = captureStore(env);
    // Each run's shards go to a folder of their own, so a run built again never writes into the folder served.
    const set = `${asOf}-${Math.floor(now / 1000)}`;
    const work = env.CARDS_WORK || `${tmpdir()}/osn-cards`;
    const t0 = performance.now();
    const took = () => `${Math.round((performance.now() - t0) / 1000)} s`;

    step = "meta";
    const before = await retry(() => bucket.get(META_KEY));
    const inForce = before ? JSON.parse(before.toString()).asOf : null;
    if (typeof inForce === "number" && inForce > asOf) throw said(`${day} is older than the cards in force: not built`);
    if (inForce === asOf && env.CARDS_FORCE !== "1") {
      log(`${day}: its cards are already in force; nothing to do`);
      if (env.RBN_CHECK !== "on") await rbnOff(bucket);
      return 0;
    }

    step = "withheld list";
    const listed = await retry(() => capture.get(WITHHELD_KEY));
    if (!listed) throw said("no withheld list in the bucket (the Worker writes it at each removal and after 00:00Z each day): nothing built");
    let withheld;
    try {
      withheld = JSON.parse(listed.toString()).calls;
    } catch {}
    if (!Array.isArray(withheld) || !withheld.every((c) => typeof c === "string")) throw said("the withheld list cannot be read: nothing built");
    log(`${day}: ${withheld.length} withheld`);

    rmSync(work, { recursive: true, force: true });
    const local = (key) => `${work}/${key}`;
    let bytesIn = 0;
    const fetchKeys = (keys, pathOf = local, from = bucket) =>
      each(keys, CONCURRENT, async (key) => {
        const data = await retry(() => from.get(key));
        if (!data) return;
        const path = pathOf(key);
        mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
        writeFileSync(path, data);
        bytesIn += data.length;
      });

    step = "capture";
    /** The capture keys tools/build-cards.mjs reads for a day: from 5 minutes before it to 10 minutes after. */
    const captureOf = async (d) => {
      const from = Date.parse(`${d}T00:00:00Z`), to = from + DAY_MS, keys = [];
      for (const x of [dayPlus(d, -1), d, dayPlus(d, 1)]) {
        for (const key of (await retry(() => capture.list(`capture/${x}/`))).keys) {
          const at = Number(key.slice(key.lastIndexOf("/") + 1, -3));
          if (/\/\d+\.gz$/.test(key) && at >= from - 5 * 60_000 && at < to + 10 * 60_000) keys.push(key);
        }
      }
      return keys.some((k) => k.startsWith(`capture/${d}/`)) ? keys : null;
    };
    // tools/build-cards.mjs reads one folder of capture files named by their millisecond.
    const fetchCapture = (keys, dir) => fetchKeys(keys, (key) => `${dir}/${key.slice(key.lastIndexOf("/") + 1)}`, capture);
    const captured = await captureOf(day);
    if (!captured) throw said(`no capture for ${day} in the bucket: nothing built`);
    await fetchCapture(captured, `${work}/capture-day`);
    log(`${captured.length} capture files, ${mb(bytesIn)}, ${took()}`);

    step = "rebuild";
    const C = await import("./build-cards.mjs");
    // A day of the 7 before is whole when every mode's done marker is there; the rest are missing.
    const before7 = Array.from({ length: 7 }, (_, k) => dayPlus(day, -(k + 1)));
    const held = new Map();
    for (const mode of C.MODES) for (const d of before7) held.set(`${mode}/${d}`, (await retry(() => bucket.list(`pairs/${mode}/${d}/`))).keys);
    const whole = (d) => C.MODES.every((m) => held.get(`${m}/${d}`).includes(DONE(m, d)));
    const rebuilt = [];
    for (const d of before7.filter((x) => !whole(x))) {
      if (rebuilt.length >= REBUILD_MAX) {
        log(`${d}: incomplete, left out (at most ${REBUILD_MAX} days are built again in a run)`);
        continue;
      }
      const keys = await captureOf(d);
      if (!keys) {
        log(`${d}: incomplete and no capture to build it from: left out`);
        continue;
      }
      const dir = `${work}/capture-${d}`, was = bytesIn;
      await fetchCapture(keys, dir);
      const b = C.buildPairs(d, dir, `${work}/pairs`);
      rmSync(dir, { recursive: true, force: true });
      rebuilt.push(d);
      log(`${d}: incomplete, built again: ${b.files} files, ${mb(bytesIn - was)}, ${b.rows} rows, ${took()}`);
    }

    step = "hour tables";
    const kept = [];
    for (const mode of C.MODES) {
      for (const d of before7) if (whole(d)) kept.push(...held.get(`${mode}/${d}`).filter((k) => HOUR.test(k)));
      const runs = (await retry(() => bucket.list(`pairs/runs/${mode}/`))).keys.filter((key) => {
        const d = key.slice(-15, -5);
        return isDay(d) && d >= dayPlus(day, -7) && d < day;
      });
      kept.push(...runs, ...Array.from({ length: 25 }, (_, k) => `pairs/figures/${mode}/${dayPlus(day, -7 * (k + 1))}.json.gz`));
    }
    const was = bytesIn;
    await fetchKeys(kept);
    log(`hour tables, runs and figures: ${mb(bytesIn - was)}, ${took()}`);

    step = "provisional figures";
    // As they stand when this run reads them, which can be some hours after the day closed (the
    // cron keeps counting): judged against the day's own figures (the design's section 4).
    const figures = await retry(() => bucket.get(PROVISIONAL_KEY));
    let provisional = null;
    try {
      provisional = figures && JSON.parse(figures.toString());
    } catch {
      log("the provisional figures cannot be read: none judged");
    }

    step = "build";
    const built = C.buildPairs(day, `${work}/capture-day`, `${work}/pairs`);
    const checks = C.MODES.map((m) => C.dailyCheck(m, day, `${work}/pairs`));
    const cards = C.cardsRun(day, { pairsDir: `${work}/pairs`, bucketDir: `${work}/out`, withheld, daily: checks, set, provisional });
    log(`built: ${built.files} files, ${built.rows} rows, ${built.used} used, ${built.late} late; ${cards.stations} stations (${cards.full} full, ${cards.thin} thin, ${cards.withheld} withheld), ${cards.shards} shards, ${took()}`);
    for (const c of checks) log(`${c.mode} checks: next-day cut ${c.checks.nextDay.figure ?? "none"} (${c.checks.nextDay.pass ? "pass" : "fail"})`);
    for (const [mode, [low, high]] of Object.entries(cards.provisional))
      log(`${mode} provisional check: ${[low, high].map((c, k) => `${k ? "30+" : "10-29"} receivers ${c.figure ?? "none"} dB of ${c.n} (${c.pass ? "pass" : c.why ?? "fail"})`).join(", ")}`);

    const early = Object.entries(cards.early.firstDay).map(([c, x]) => ["first day", c, x]).concat(Object.entries(cards.early.daily).map(([c, x]) => ["daily", c, x]));
    log(`FT8 early figures: ${early.map(([kind, c, x], i) => `${i % 2 ? "" : `${kind} `}${c} ${x.figure ?? "none"} dB, ${x.inside ?? "none"} inside, of ${x.n} (${x.pass ? "pass" : x.why}${x.seed ? ", by the study's cases" : ""})`).join("; ")}`);

    step = "wspr check";
    let wspr = false;
    if (dayPlus(day, 1).endsWith("-01")) {
      const days = Array.from({ length: 7 }, (_, k) => dayPlus(day, k - 6));
      const keys = days.map((d) => `wspr/stations/${d.slice(0, 7)}/${d}.receivers.tsv.gz`); // in the cards' bucket
      await fetchKeys(keys);
      if (keys.some((k) => existsSync(local(k)))) {
        C.wsprCheck(day, { wsprDir: `${work}/wspr`, pairsDir: `${work}/pairs`, bucketDir: `${work}/out` });
        wspr = true;
      } else log("no WSPR summaries in the bucket: the monthly WSPR check is not run");
    }

    step = "rbn check";
    // RBN's daily files are for private testing until RBN says yes (decision 176): the check is
    // made only while the switch is on, and switched off it is taken away from the checks page.
    let rbn = false;
    if (env.RBN_CHECK !== "on") await rbnOff(bucket);
    else if (dayPlus(day, 1).endsWith("-01")) {
      const days = Array.from({ length: 7 }, (_, k) => dayPlus(day, k - 6));
      const keys = days.flatMap((d) => ["receivers", "senders"].map((side) => `rbn/stations/${d.slice(0, 7)}/${d}.${side}.tsv.gz`)); // in the cards' bucket
      await fetchKeys(keys);
      if (keys.some((k) => existsSync(local(k)))) {
        const c = C.rbnCheck(day, { rbnDir: `${work}/rbn`, pairsDir: `${work}/pairs`, bucketDir: `${work}/out` });
        log(`RBN check: hearing ${c.hearing.matched} matched, sending ${c.sending.matched} matched, ${c.missingFiles} of ${keys.length} files missing`);
        rbn = true;
      } else log("no RBN summaries in the bucket: the monthly RBN check is not run");
    }

    step = "upload";
    // A day's hour tables, then its done markers; the rest; and last the meta file: the set is
    // in force only once that is written. A day built again loses its markers first.
    const days = [day, ...rebuilt];
    const tables = C.MODES.flatMap((m) =>
      days.flatMap((d) => {
        const dir = `${work}/pairs/${m}/${d}`;
        return existsSync(dir) ? readdirSync(dir).map((f) => [`pairs/${m}/${d}/${f}`, `${dir}/${f}`]) : [];
      }),
    );
    const out = [
      ...C.MODES.flatMap((m) => [`pairs/runs/${m}/${day}.json`, `pairs/figures/${m}/${day}.json.gz`]).filter((k) => existsSync(local(k))).map((k) => [k, local(k)]),
      [`areas/v1/${day}.json`, `${work}/out/areas/v1/${day}.json`],
      ...readdirSync(`${work}/out/cards/v1/${set}`).sort().map((f) => [`cards/v1/${set}/${f}`, `${work}/out/cards/v1/${set}/${f}`]),
      ...(wspr ? [[WSPR_KEY, `${work}/out/${WSPR_KEY}`]] : []),
      ...(rbn ? [[RBN_KEY, `${work}/out/${RBN_KEY}`]] : []),
    ];
    const markers = C.MODES.flatMap((m) => days.map((d) => DONE(m, d)));
    let bytesOut = 0;
    const put = (list) =>
      each(list, CONCURRENT, async ([key, path]) => {
        const data = readFileSync(path);
        await retry(() => bucket.put(key, data));
        bytesOut += data.length;
      });
    await each(markers, CONCURRENT, (key) => retry(() => bucket.del(key)));
    await put(tables);
    await each(markers, CONCURRENT, (key) => retry(() => bucket.put(key, JSON.stringify({ v: 1, built: set }))));
    await put(out);
    await retry(() => bucket.put(META_KEY, readFileSync(`${work}/out/${META_KEY}`)));
    // After the meta file, at their fixed keys (see the head of this file).
    const frozen = C.MODES.map((m) => [frozenKey(m), `${work}/out/${frozenKey(m)}`]).filter(([, path]) => existsSync(path));
    await put(frozen);
    log(`uploaded ${tables.length + markers.length + out.length + 1 + frozen.length} files, ${mb(bytesOut)}, ${took()}`);

    step = "verify";
    const after = await retry(() => bucket.get(META_KEY));
    if (!after || JSON.parse(after.toString()).set !== set) throw said(`the meta file does not name ${day}'s run after the upload`);
    log(`${day}: in force`);

    step = "prune";
    const cut = dayPlus(day, -(KEEP_DAYS - 1));
    const old = [];
    for (const mode of C.MODES)
      for (const p of (await retry(() => bucket.list(`pairs/${mode}/`, "/"))).prefixes) if (p.slice(-11, -1) < cut) old.push(...(await retry(() => bucket.list(p))).keys);
    for (const p of (await retry(() => bucket.list("cards/v1/", "/"))).prefixes) {
      const m = /^cards\/v1\/(\d+)(-\d+)?\/$/.exec(p);
      if (m && Number(m[1]) <= asOf - KEEP_SETS * 86400) old.push(...(await retry(() => bucket.list(p))).keys);
    }
    await each(old, CONCURRENT, (key) => retry(() => bucket.del(key)));
    log(`pruned ${old.length} files (hour tables before ${cut}, card sets older than ${KEEP_SETS} days), ${took()}`);
    rmSync(work, { recursive: true, force: true });
    return 0;
  } catch (e) {
    log(`FAILED at ${step}: ${e?.said ? e.message : `${e?.name ?? "error"} (its message is not printed: it could quote what was read)`}`);
    return 1;
  }
}

/**
 * The stale alarm: 1 when the served daily proof is stale or cannot be read, or when cards once
 * served are gone (no proof served, or no meta file in the bucket); 0 otherwise. Reads the
 * cards' bucket with its key to know whether cards were ever served; without the key it
 * cannot tell, and no cards is not a failure.
 */
export async function fresh(origin, now = Date.now(), env = process.env) {
  const bucket = CARDS_SECRETS.every((s) => env[s]) ? cardsStore(env) : null;
  let served = null;
  try {
    if (bucket) served = (await retry(() => bucket.get(SERVED_KEY))) !== null;
  } catch {
    log("STALE ALARM: the cards' bucket cannot be read");
    return 1;
  }
  let r;
  try {
    r = await fetch(new URL("/v0/cards/check", origin), { headers: { "user-agent": "osn-cards-daily" } });
  } catch {
    log("STALE ALARM: the daily proof could not be fetched");
    return 1;
  }
  if (r.status === 404 || r.status === 503) {
    if (served) {
      log(`STALE ALARM: cards were served before, and now there are none (HTTP ${r.status})`);
      return 1;
    }
    log(`no cards served yet (HTTP ${r.status})${served === null ? "; with no bucket key it cannot tell whether they were before" : ""}`);
    return 0;
  }
  const body = r.ok ? await r.json().catch(() => null) : null;
  if (typeof body?.asOf !== "number") {
    log(`STALE ALARM: the daily proof is unreadable (HTTP ${r.status})`);
    return 1;
  }
  const age = now / 1000 - body.asOf;
  if (body.stale || age > STALE_S) {
    log(`STALE ALARM: the cards in force end ${new Date(body.asOf * 1000).toISOString()}, ${Math.floor(age / 3600)} hours ago (the limit is ${STALE_S / 3600})`);
    return 1;
  }
  if (bucket) {
    try {
      if (!served) await retry(() => bucket.put(SERVED_KEY, JSON.stringify({ v: 1, at: Math.floor(now / 1000) })));
      if (!(await retry(() => bucket.get(META_KEY)))) {
        log("STALE ALARM: the cards are served, but the meta file is gone from the bucket");
        return 1;
      }
    } catch {
      log("STALE ALARM: the cards' bucket cannot be read");
      return 1;
    }
  }
  log(`fresh: the cards in force end ${new Date(body.asOf * 1000).toISOString()}`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [cmd, origin] = process.argv.slice(2);
  process.exitCode = cmd === "fresh" ? await fresh(origin) : cmd === undefined ? await daily() : (log("usage: node tools/cards-daily.mjs [fresh <api origin>]"), 2);
}
