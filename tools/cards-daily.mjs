// The station report card's unattended daily run (decision 170 (1)): run by the Report cards
// workflow in the public repository, after 00:15Z, with a bucket key held as GitHub secrets.
//
//   node tools/cards-daily.mjs
//     Builds yesterday's cards (CARDS_DAY=YYYY-MM-DD for another day) from the bucket and
//     writes them back. Reads, through the bucket's S3-compatible API (tools/r2.mjs):
//       capture/<day>/<ms>.gz       the day's capture rows, and the edges of the days beside it
//       pairs/<mode>/<day>/<HH>.bin.gz   the hour tables of the 7 days before (kept 5 weeks)
//       pairs/runs/<mode>/<day>.json     the last runs' judged items, pooled where a check is thin
//       pairs/figures/<mode>/<day>.json.gz   a run's figures, a week apart, for the weekly series
//       removals/v1/cards-withheld.json  the withheld list the Worker keeps (decision 170 (6))
//     and writes the day's hour tables, run, figures, area tables, every shard under
//     cards/v1/<asOf>/, the WSPR check on a month's last day when its summaries are in the
//     bucket, and last cards/v1/meta.json, which puts the new set in force. Then prunes hour
//     tables older than 5 weeks and card sets but the newest 3.
//     With any of the three secrets missing it does nothing, says so and succeeds. A day
//     already in force is not built again unless CARDS_FORCE=1; a day older than the one in
//     force never is.
//   node tools/cards-daily.mjs fresh <api origin>
//     The stale alarm: fails when the served daily proof says `stale` (the run in force is over
//     36 hours old). No cards served yet is not a failure.
//
// It prints counts, sizes and times only: never a callsign, a key's secret or an endpoint.
// An error it did not write itself is printed by its name and step alone, since its message
// could quote what it read.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { r2Store } from "./r2.mjs";

export const SECRETS = ["CARDS_R2_ENDPOINT", "CARDS_R2_ACCESS_KEY_ID", "CARDS_R2_SECRET_ACCESS_KEY"];
const META_KEY = "cards/v1/meta.json";
const WITHHELD_KEY = "removals/v1/cards-withheld.json";
const WSPR_KEY = "cards/v1/wspr-check.json";
const DAY_MS = 86_400_000;
/** Hour tables are kept for the 35 UTC days that end with the run's day: 5 weeks. */
export const KEEP_DAYS = 35;
/** Card sets kept: the one in force and the two before it. */
const KEEP_SETS = 3;
/** The day is built once its capture's last hour is closed (10 minutes) and stored. */
const SETTLE_MS = 15 * 60_000;
const STALE_S = 36 * 3600;
const CONCURRENT = 16;

const log = (msg) => console.log(`cards: ${msg}`);
/** An error whose message this file wrote, and so may be printed. */
const said = (msg) => Object.assign(new Error(msg), { said: true });
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s ?? "") && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const dayPlus = (day, k) => new Date(Date.parse(`${day}T00:00:00Z`) + k * DAY_MS).toISOString().slice(0, 10);
const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;

/** Runs f on every item, n at a time. */
async function each(items, n, f) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await f(items[i++]);
  }));
}
/** Three tries, a second and then two apart. */
async function retry(f) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await f();
    } catch (e) {
      if (attempt >= 3) throw e;
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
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
    const bucket = r2Store({ endpoint: env.CARDS_R2_ENDPOINT, bucket: env.CARDS_R2_BUCKET || "osn-capture", accessKeyId: env.CARDS_R2_ACCESS_KEY_ID, secretAccessKey: env.CARDS_R2_SECRET_ACCESS_KEY });
    const work = env.CARDS_WORK || `${tmpdir()}/osn-cards`;
    const t0 = performance.now();
    const took = () => `${Math.round((performance.now() - t0) / 1000)} s`;

    step = "meta";
    const before = await retry(() => bucket.get(META_KEY));
    const inForce = before ? JSON.parse(before.toString()).asOf : null;
    if (typeof inForce === "number" && inForce > asOf) throw said(`${day} is older than the cards in force: not built`);
    if (inForce === asOf && env.CARDS_FORCE !== "1") {
      log(`${day}: its cards are already in force; nothing to do`);
      return 0;
    }

    step = "withheld list";
    const listed = await retry(() => bucket.get(WITHHELD_KEY));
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
    const fetchKeys = (keys, pathOf = local) =>
      each(keys, CONCURRENT, async (key) => {
        const data = await retry(() => bucket.get(key));
        if (!data) return;
        const path = pathOf(key);
        mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
        writeFileSync(path, data);
        bytesIn += data.length;
      });

    step = "capture";
    // As tools/build-cards.mjs reads it: from 5 minutes before the day to 10 minutes after.
    const captured = [];
    for (const d of [dayPlus(day, -1), day, dayPlus(day, 1)]) {
      for (const key of (await retry(() => bucket.list(`capture/${d}/`))).keys) {
        const at = Number(key.slice(key.lastIndexOf("/") + 1, -3));
        if (/\/\d+\.gz$/.test(key) && at >= start - 5 * 60_000 && at < end + 10 * 60_000) captured.push(key);
      }
    }
    if (!captured.some((k) => k.startsWith(`capture/${day}/`))) throw said(`no capture for ${day} in the bucket: nothing built`);
    // tools/build-cards.mjs reads one folder of capture files named by their millisecond.
    await fetchKeys(captured, (key) => `${work}/capture-day/${key.slice(key.lastIndexOf("/") + 1)}`);
    log(`${captured.length} capture files, ${mb(bytesIn)}, ${took()}`);

    step = "hour tables";
    const C = await import("./build-cards.mjs");
    const kept = [];
    for (const mode of C.MODES) {
      for (let k = 1; k <= 7; k++) kept.push(...(await retry(() => bucket.list(`pairs/${mode}/${dayPlus(day, -k)}/`))).keys);
      const runs = (await retry(() => bucket.list(`pairs/runs/${mode}/`))).keys.filter((key) => {
        const d = key.slice(-15, -5);
        return isDay(d) && d >= dayPlus(day, -7) && d < day;
      });
      kept.push(...runs, ...Array.from({ length: 25 }, (_, k) => `pairs/figures/${mode}/${dayPlus(day, -7 * (k + 1))}.json.gz`));
    }
    const was = bytesIn;
    await fetchKeys(kept);
    log(`hour tables, runs and figures: ${mb(bytesIn - was)}, ${took()}`);

    step = "build";
    const built = C.buildPairs(day, `${work}/capture-day`, `${work}/pairs`);
    const checks = C.MODES.map((m) => C.dailyCheck(m, day, `${work}/pairs`));
    const cards = C.cardsRun(day, { pairsDir: `${work}/pairs`, bucketDir: `${work}/out`, withheld, daily: checks });
    log(`built: ${built.files} files, ${built.rows} rows, ${built.used} used, ${built.late} late; ${cards.stations} stations (${cards.full} full, ${cards.thin} thin, ${cards.withheld} withheld), ${cards.shards} shards, ${took()}`);
    for (const c of checks) log(`${c.mode} checks: next-day cut ${c.checks.nextDay.figure ?? "none"} (${c.checks.nextDay.pass ? "pass" : "fail"})`);

    step = "wspr check";
    let wspr = false;
    if (dayPlus(day, 1).endsWith("-01")) {
      const days = Array.from({ length: 7 }, (_, k) => dayPlus(day, k - 6));
      const keys = days.map((d) => `wspr/stations/${d.slice(0, 7)}/${d}.receivers.tsv.gz`);
      await fetchKeys(keys);
      if (keys.some((k) => existsSync(local(k)))) {
        C.wsprCheck(day, { wsprDir: `${work}/wspr`, pairsDir: `${work}/pairs`, bucketDir: `${work}/out` });
        wspr = true;
      } else log("no WSPR summaries in the bucket: the monthly WSPR check is not run");
    }

    step = "upload";
    // Everything but the meta file first: the set is in force only once that is written.
    const out = [
      ...C.MODES.flatMap((m) => {
        const dir = `${work}/pairs/${m}/${day}`;
        return existsSync(dir) ? readdirSync(dir).map((f) => [`pairs/${m}/${day}/${f}`, `${dir}/${f}`]) : [];
      }),
      ...C.MODES.flatMap((m) => [`pairs/runs/${m}/${day}.json`, `pairs/figures/${m}/${day}.json.gz`]).filter((k) => existsSync(local(k))).map((k) => [k, local(k)]),
      [`areas/v1/${day}.json`, `${work}/out/areas/v1/${day}.json`],
      ...readdirSync(`${work}/out/cards/v1/${asOf}`).sort().map((f) => [`cards/v1/${asOf}/${f}`, `${work}/out/cards/v1/${asOf}/${f}`]),
      ...(wspr ? [[WSPR_KEY, `${work}/out/${WSPR_KEY}`]] : []),
    ];
    let bytesOut = 0;
    await each(out, CONCURRENT, async ([key, path]) => {
      const data = readFileSync(path);
      await retry(() => bucket.put(key, data));
      bytesOut += data.length;
    });
    await retry(() => bucket.put(META_KEY, readFileSync(`${work}/out/${META_KEY}`)));
    log(`uploaded ${out.length + 1} files, ${mb(bytesOut)}, ${took()}`);

    step = "verify";
    const after = await retry(() => bucket.get(META_KEY));
    if (!after || JSON.parse(after.toString()).asOf !== asOf) throw said(`the meta file does not name ${day}'s run after the upload`);
    log(`${day}: in force`);

    step = "prune";
    const cut = dayPlus(day, -(KEEP_DAYS - 1));
    const old = [];
    for (const mode of C.MODES)
      for (const p of (await retry(() => bucket.list(`pairs/${mode}/`, "/"))).prefixes) if (p.slice(-11, -1) < cut) old.push(...(await retry(() => bucket.list(p))).keys);
    const sets = (await retry(() => bucket.list("cards/v1/", "/"))).prefixes.filter((p) => /^cards\/v1\/\d+\/$/.test(p));
    for (const p of sets) if (Number(p.slice(9, -1)) <= asOf - KEEP_SETS * 86400) old.push(...(await retry(() => bucket.list(p))).keys);
    await each(old, CONCURRENT, (key) => retry(() => bucket.del(key)));
    log(`pruned ${old.length} files (hour tables before ${cut}, card sets but the newest ${KEEP_SETS}), ${took()}`);
    rmSync(work, { recursive: true, force: true });
    return 0;
  } catch (e) {
    log(`FAILED at ${step}: ${e?.said ? e.message : `${e?.name ?? "error"} (its message is not printed: it could quote what was read)`}`);
    return 1;
  }
}

/** The stale alarm: 1 when the served daily proof is stale or cannot be read, 0 otherwise. */
export async function fresh(origin, now = Date.now()) {
  let r;
  try {
    r = await fetch(new URL("/v0/cards/check", origin), { headers: { "user-agent": "osn-cards-daily" } });
  } catch {
    log("STALE ALARM: the daily proof could not be fetched");
    return 1;
  }
  if (r.status === 404 || r.status === 503) {
    log(`no cards served yet (HTTP ${r.status})`);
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
  log(`fresh: the cards in force end ${new Date(body.asOf * 1000).toISOString()}`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [cmd, origin] = process.argv.slice(2);
  process.exitCode = cmd === "fresh" ? await fresh(origin) : cmd === undefined ? await daily() : (log("usage: node tools/cards-daily.mjs [fresh <api origin>]"), 2);
}
