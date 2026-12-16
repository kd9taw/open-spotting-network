// Decision 124's hourly summaries, made by a daily run: the Summaries workflow in the public
// repository, with the cards environment's bucket keys (the owner's call, 2026-12-14). Private:
// not served by the Worker and not published.
//
// Reads osn-capture (CAPTURE_R2_ACCESS_KEY_ID, CAPTURE_R2_SECRET_ACCESS_KEY, read only):
//   capture/<day>/<ms>.gz   the day's capture rows, and the edges of the days beside it
// Writes osn-cards (CARDS_R2_ENDPOINT, CARDS_R2_ACCESS_KEY_ID, CARDS_R2_SECRET_ACCESS_KEY), under
// summaries/v<version>/ only:
//   summaries/v1/<day>/<HH>.csv.gz   one per UTC hour with reports (tools/summarise-capture.mjs)
//   summaries/v1/<day>/ledger.csv.gz decision 208's daily ledger for the reliability table: one
//                                    row per band, mode (FT8, FT4), pair of different fields and
//                                    UTC hour in which both ends were active, open 1 or 0
//                                    (src/summary.ts); the same bytes each time a day is built
//   summaries/v1/<day>/done.json     written last, after every file is read back and matches,
//                                    with the ledger's rows and SHA-256: a day without it, or
//                                    whose marker has no ledger, is incomplete
//
//   node tools/summaries-daily.mjs
//     Looks at the days from SUMMARIES_FROM to SUMMARIES_DAY (default: the 7 days ending
//     yesterday), never before FIRST_HOUR's day, and builds those that are closed and have no
//     done marker, oldest first, at most MAX_DAYS a run; the rest wait for the next run. A
//     day built again (incomplete, or SUMMARIES_FORCE=1) loses its marker first and is
//     rewritten whole: every hour, and any other file under the day removed. A day with no
//     capture is left out and said. With any of the five secrets missing it does nothing,
//     says so and succeeds.
//
// Rows hold no callsign or locator, only two-letter fields, and a cell with fewer than 5
// senders or 5 receivers, or one station over half its reports, is withheld (src/summary.ts),
// so the withheld list of decision 170 (6) is not read: no row names a station.
// It prints counts, sizes and times only, never a callsign, a key's secret or an endpoint.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { each, retry } from "./cards-daily.mjs";
import { r2Store } from "./r2.mjs";
import { LEDGER_VERSION, SUMMARY_VERSION, ledgerCsv, summariseDir } from "./summarise-capture.mjs";

export const SECRETS = ["CARDS_R2_ENDPOINT", "CARDS_R2_ACCESS_KEY_ID", "CARDS_R2_SECRET_ACCESS_KEY", "CAPTURE_R2_ACCESS_KEY_ID", "CAPTURE_R2_SECRET_ACCESS_KEY"];
/** The first complete hour of the capture: before about 14:20Z on 4 Dec it did not take every band. */
export const FIRST_HOUR = Date.parse("2026-12-04T15:00:00Z");
/** Days built in one run, at most: each is a day's capture, about 1.5 GB in. */
export const MAX_DAYS = 3;
/** Days looked at by default, ending yesterday, so a missed run is made up. */
const WINDOW_DAYS = 7;
/** A day is built once its capture's last hour is closed (10 minutes) and stored. */
const SETTLE_MS = 15 * 60_000;
const DAY_MS = 86_400_000;
const CONCURRENT = 16;
const PREFIX = `summaries/v${SUMMARY_VERSION}`;
const DONE = (day) => `${PREFIX}/${day}/done.json`;
const LEDGER = (day) => `${PREFIX}/${day}/ledger.csv.gz`;

/** An error whose message this file wrote, and so may be printed. */
const said = (msg) => Object.assign(new Error(msg), { said: true });
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s ?? "") && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const dayPlus = (day, k) => new Date(Date.parse(`${day}T00:00:00Z`) + k * DAY_MS).toISOString().slice(0, 10);
const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;

/**
 * The daily run. Returns the exit code. `stores` replaces the two buckets and the printer
 * (tests): `{ capture: { get, list }, bucket: { get, put, del, list }, log }`.
 */
export async function daily(env = process.env, now = Date.now(), stores = {}) {
  const log = stores.log ?? ((msg) => console.log(`summaries: ${msg}`));
  const missing = SECRETS.filter((s) => !env[s]);
  if (missing.length) {
    log(`no bucket key (${missing.join(", ")} not set): nothing done`);
    return 0;
  }
  let step = "start";
  const work = mkdtempSync(join(env.SUMMARIES_WORK || tmpdir(), "osn-summaries-"));
  try {
    const last = env.SUMMARIES_DAY || new Date(now - DAY_MS).toISOString().slice(0, 10);
    const from = env.SUMMARIES_FROM || dayPlus(last, -(WINDOW_DAYS - 1));
    if (!isDay(last) || !isDay(from) || from > last) throw said("SUMMARIES_DAY and SUMMARIES_FROM must be UTC days, YYYY-MM-DD, the first not after the last");
    const capture = stores.capture ?? captureStore(env), bucket = stores.bucket ?? cardsStore(env);
    const firstDay = new Date(FIRST_HOUR).toISOString().slice(0, 10);

    step = "done markers";
    const todo = [];
    for (let d = from > firstDay ? from : firstDay; d <= last; d = dayPlus(d, 1)) {
      if (now < Date.parse(`${d}T00:00:00Z`) + DAY_MS + SETTLE_MS) log(`${d}: not closed yet, left for a later run`);
      else if (env.SUMMARIES_FORCE === "1" || !hasLedger(await retry(() => bucket.get(DONE(d))))) todo.push(d);
    }
    let built = 0, tried = 0;
    for (const d of todo) {
      if (built >= MAX_DAYS) break;
      tried++;
      step = d;
      if (await build(d, { capture, bucket, log, work })) built++;
    }
    const rest = todo.length - tried;
    log(`${built} day${built === 1 ? "" : "s"} built${rest ? `; ${rest} day${rest === 1 ? "" : "s"} left for the next run` : ""}`);
    return 0;
  } catch (e) {
    log(`FAILED at ${step}: ${e?.said ? e.message : `${e?.name ?? "error"} (its message is not printed: it could quote what was read)`}`);
    return 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Builds one day and returns true, or returns false when it has no capture. */
async function build(day, { capture, bucket, log, work }) {
  const t0 = performance.now();
  const start = Date.parse(`${day}T00:00:00Z`), end = start + DAY_MS;
  // The capture keys tools/summarise-capture.mjs reads for a day: from 5 minutes before it to 10 minutes after.
  const keys = [];
  for (const x of [dayPlus(day, -1), day, dayPlus(day, 1)]) {
    for (const key of (await retry(() => capture.list(`capture/${x}/`))).keys) {
      const at = Number(key.slice(key.lastIndexOf("/") + 1, -3));
      if (/\/\d+\.gz$/.test(key) && at >= start - 5 * 60_000 && at < end + 10 * 60_000) keys.push(key);
    }
  }
  if (!keys.some((k) => k.startsWith(`capture/${day}/`))) {
    log(`${day}: no capture in the bucket, left out`);
    return false;
  }
  const dir = `${work}/capture-${day}`;
  mkdirSync(dir, { recursive: true });
  let bytesIn = 0;
  await each(keys, CONCURRENT, async (key) => {
    const data = await retry(() => capture.get(key));
    if (!data) return;
    writeFileSync(`${dir}/${key.slice(key.lastIndexOf("/") + 1)}`, data);
    bytesIn += data.length;
  });
  const made = summariseDir(day, dir);
  rmSync(dir, { recursive: true, force: true });
  const hours = made.hours.filter((h) => Date.parse(`${day}T${h.hour}:00:00Z`) >= FIRST_HOUR);
  const files = new Map(hours.map((h) => [`${PREFIX}/${day}/${h.hour}.csv.gz`, h.gz]));
  const ledgerRows = hours.flatMap((h) => h.ledger);
  const ledger = gzipSync(ledgerCsv(ledgerRows));
  files.set(LEDGER(day), ledger);

  // The marker first, so a run stopped part way leaves the day incomplete; then every hour,
  // then whatever else is under the day goes; each hour read back; the marker last.
  await retry(() => bucket.del(DONE(day)));
  await each([...files], CONCURRENT, ([key, gz]) => retry(() => bucket.put(key, gz)));
  const stale = (await retry(() => bucket.list(`${PREFIX}/${day}/`))).keys.filter((k) => !files.has(k) && k !== DONE(day));
  await each(stale, CONCURRENT, (key) => retry(() => bucket.del(key)));
  await each([...files], CONCURRENT, async ([key, gz]) => {
    const back = await retry(() => bucket.get(key));
    if (!back || !gz.equals(back)) throw said(`${key} read back is not what was written: ${day} left incomplete`);
  });
  const sum = (k) => hours.reduce((a, h) => a + h[k], 0);
  const ledgerOf = { v: LEDGER_VERSION, rows: ledgerRows.length, open: ledgerRows.filter((r) => r.open).length, sha256: createHash("sha256").update(ledger).digest("hex") };
  const done = JSON.stringify({ v: 1, day, hours: hours.map((h) => h.hour), rows: sum("rows"), reports: sum("reports"), ledger: ledgerOf, built: new Date().toISOString() });
  await retry(() => bucket.put(DONE(day), done));
  const back = await retry(() => bucket.get(DONE(day)));
  if (!back || back.toString() !== done) throw said(`${DONE(day)} read back is not what was written`);
  log(`${day}: ${made.files} capture files, ${mb(bytesIn)} in; ${hours.length} hours, ${sum("rows")} rows, ${sum("reports")} reports (${sum("inCells")} in published cells), ${mb(sum("gzBytes"))} out; ledger ${ledgerOf.rows} rows (${ledgerOf.open} open), ${mb(ledger.length)}; ${stale.length} stale removed; ${Math.round((performance.now() - t0) / 1000)} s`);
  return true;
}

/** A done marker made since the ledger was added; one from before it leaves the day incomplete. */
function hasLedger(marker) {
  if (!marker) return false;
  try {
    return JSON.parse(marker.toString()).ledger?.v === LEDGER_VERSION;
  } catch {
    return false;
  }
}

/** The cards' bucket, read and write: the summaries are written under summaries/ only. */
const cardsStore = (env) => r2Store({ endpoint: env.CARDS_R2_ENDPOINT, bucket: "osn-cards", accessKeyId: env.CARDS_R2_ACCESS_KEY_ID, secretAccessKey: env.CARDS_R2_SECRET_ACCESS_KEY });
/** The capture bucket, read only: no put or del to call, and a key that could not. */
function captureStore(env) {
  const { get, list } = r2Store({ endpoint: env.CARDS_R2_ENDPOINT, bucket: "osn-capture", accessKeyId: env.CAPTURE_R2_ACCESS_KEY_ID, secretAccessKey: env.CAPTURE_R2_SECRET_ACCESS_KEY });
  return { get, list };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = await daily();
