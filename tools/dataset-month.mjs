// One month of the open dataset (decision 246), from local copies only: no network, no key.
//
//   node tools/dataset-month.mjs <YYYY-MM> <out dir> [--capture data/capture] [--bucket data/bucket]
//     [--spacewx data/spacewx] [--days data/dataset-days] [--jobs 3]
//     [--version N --changes <file>]   a corrected version: the file says what changed, where and why
//     [--through YYYY-MM-DD]           a rehearsal on part of a month; tools/dataset-publish.mjs refuses it
//
// <out dir> becomes the version's folder: six tables, README.md, CHANGES.md, LICENSE.txt,
// manifest.json and SHA256SUMS. The same inputs give the same bytes. <out dir>.repo holds the
// checksum list again, as datasets/<YYYY-MM>/v<n>/SHA256SUMS, the path at which it is committed to
// this repository (decision 248); the commit is a step of its own. A rehearsal has none.
//
// Each day is made once and kept under --days, in the layout the daily Summaries job gives a day
// in the bucket (tools/summaries-daily.mjs): <day>/<HH>.csv.gz, ledger.csv.gz, done.json written
// last, plus coverage.json, the times and report counts of the day's capture rows. A day already
// there is checked and read, so a stopped run goes on where it was: only a day without done.json is
// built from the capture, which takes minutes. The job's own days are refused: their ledger has no
// paths within one area (decision 264).
//
// Every row of every table must match its table's grammar (GRAMMAR), which no callsign and no
// locator finer than a field can. Prints counts only.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { createGzip, gunzipSync, gzipSync } from "node:zlib";
import { checkIssued } from "./check-issued.mjs";
import { DATASET_LEDGER_VERSION, SUMMARY_VERSION, ledgerCsv, summariseDir } from "./summarise-capture.mjs";

// After summarise-capture.mjs, which lets Node find src/'s .ts files.
const { MAX_GAP_MS, NOW_BANDS, QUARTER_MS, cellParts, fieldCode, isMeasure } = await import("../src/bands.ts");
const { BANDS, bandOrder } = await import("../src/stats.ts");
const { LEDGER_COLUMNS, SUMMARY_COLUMNS } = await import("../src/summary.ts");

/** The dataset's first day: the capture's first whole one. */
export const FIRST_DAY = "2026-12-05";
const BASE = "https://data.openspotting.org/";
const HOUR_MS = 3_600_000, DAY_MS = 86_400_000;
/** The capture must reach this far past the last day: an hour is closed 10 minutes after its end. */
const GRACE_MS = 10 * 60_000;
/** Space weather snapshots are read to this long after the last day, so a late value is in and a rebuild reads the same. */
const SPACEWX_AFTER_MS = 12 * HOUR_MS;
/** A kept day's reports, by the time heard, may differ this much from its capture's, by the time received. */
const REPORTS_TOLERANCE = 0.02;

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const iso = (ms) => new Date(ms).toISOString().replace(".000Z", "Z");
const dayStart = (day) => Date.parse(`${day}T00:00:00Z`);
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const inWords = (ms, year = true) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "long", ...(year && { year: "numeric" }), timeZone: "UTC" });
const linesOf = (gz) => gunzipSync(gz).toString().split("\n").slice(1).filter(Boolean);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ---- The tables: columns, and what a row may be. ----

const BAND = `(?:${BANDS.join("|")}|other)`, FIELD = "[A-R]{2}", MODE = "FT[84]", N = "\\d+", SNR = "(?:-?\\d+)?", SHARE = "[01]\\.\\d{3}", TIME = "\\d{4}-\\d\\d-\\d\\dT\\d\\d:00:00Z";
const COLUMNS = {
  hourly: SUMMARY_COLUMNS.join(","),
  ledger: LEDGER_COLUMNS.join(","),
  reliability: "v,month,band,mode,from,to,utc_hour,measured_days,open_days,low90,high90",
  forecast_bands: "v,issued,band,from,to,measured,open_now,next,usual_days,measured_days,then_open",
  coverage: "hour,capture_rows,longest_hole_s,quietest_300s,reports_received,full",
  spacewx: "time,quantity,value,unit,note",
};
const GRAMMAR = {
  hourly: `1,${N},${BAND},${MODE},(?:\\*,\\*|${FIELD},${FIELD}),${N},${N},${N},${N},${N},${SNR},${SNR},${SNR}`,
  ledger: `${DATASET_LEDGER_VERSION},${N},${BAND},${MODE},${FIELD},${FIELD},[01]`,
  reliability: `1,\\d{4}-\\d\\d,${BAND},${MODE},${FIELD},${FIELD},${N},${N},${N},${SHARE},${SHARE}`,
  forecast_bands: `1,${N},${BAND},${FIELD},${FIELD},[01],[01]?,(?:[01](?:\\.\\d+)?)?,${N},${N},[01]?`,
  coverage: `${N},${N},${N},${N},${N},[01]`,
  spacewx: `${TIME},(?:kp,\\d\\.\\d+,"Kp, 3 hours from time",NOAA SWPC estimated planetary K index|xray_long_peak,\\d\\.\\d{3}e[+-]\\d\\d,"W/m2, hour from time","GOES 0\\.1-0\\.8 nm, peak of \\d+ one-minute values")`,
};
for (const table of Object.keys(GRAMMAR)) GRAMMAR[table] = new RegExp(`^${GRAMMAR[table]}$`);
/** Each table's rule version; coverage and space weather rows carry none, so the manifest does. */
const RULE = { hourly: SUMMARY_VERSION, ledger: DATASET_LEDGER_VERSION, reliability: 1, forecast_bands: 1, coverage: 1, spacewx: 1 };

/** Throws unless `line` is a row its table may hold. The row is not printed: it could hold a callsign. */
export function checkRow(table, line) {
  if (!GRAMMAR[table].test(line)) throw new Error(`${table}: a row holds a value the table may not hold; nothing is made`);
}

/** Each table's licence, for its entry in the manifest and the index: spacewx is NOAA's own, which OSN cannot license. */
const LICENCE = { hourly: "CC BY 4.0", ledger: "CC BY 4.0", reliability: "CC BY 4.0", forecast_bands: "CC BY 4.0", coverage: "CC BY 4.0", spacewx: "public domain (NOAA)" };

/** One table's file, written a batch at a time; `close` answers its line of the manifest. */
function tableFile(dir, table, period, gz) {
  const name = `${table}_${period}.csv${gz ? ".gz" : ""}`;
  const file = createWriteStream(join(dir, name), { fd: openSync(join(dir, name), "w") }); // opened now, so a stopped build can clear its folder
  const into = gz ? createGzip() : file;
  if (gz) into.pipe(file);
  into.write(`${COLUMNS[table]}\n`);
  let rows = 0;
  return {
    async add(lines) {
      if (!lines.length) return;
      for (const l of lines) checkRow(table, l);
      rows += lines.length;
      if (!into.write(lines.join("\n") + "\n")) await once(into, "drain");
    },
    /** `from`: the table's own start, ms; null for a table with no row. */
    async close(from) {
      into.end();
      await once(file, "close");
      const data = readFileSync(join(dir, name));
      return { name, table, licence: LICENCE[table], rule: RULE[table], from: from === null ? null : iso(from), rows, bytes: data.length, sha256: sha256(data) };
    },
  };
}

// ---- Coverage. ----

/**
 * Whether our copy of the feed held the whole clock hour from `start`, by the forecasts' own rule
 * (isMeasure, decision 234), from the hour's capture rows [stored ms, reports], in order; with the
 * longest hole (s) and the fewest reports of any 300 s it was judged by.
 */
export function coverageHour(start, rows) {
  const end = start + HOUR_MS;
  let last = start, hole = 0;
  for (const at of [...rows.map(([t]) => t), end]) {
    hole = Math.max(hole, at - last);
    last = Math.max(last, at);
  }
  let quietest = Infinity, first = 0, sum = 0;
  for (let j = 0; j <= rows.length; j++) {
    const t = j < rows.length ? rows[j][0] : end + 1;
    while (first < j && rows[first][0] < t - MAX_GAP_MS) sum -= rows[first++][1];
    if (t - MAX_GAP_MS > start) quietest = Math.min(quietest, sum);
    if (j < rows.length) sum += rows[j][1];
  }
  const quarters = [0, 1, 2, 3].map((k) => ({ end: end - k * QUARTER_MS, rows: k ? [] : rows.map(([t]) => t), spots: k ? [] : rows.map(([, n]) => n) }));
  return { rows: rows.length, hole: Math.floor(hole / 1000), quietest, reports: rows.reduce((a, [, n]) => a + n, 0), full: isMeasure(end, quarters) };
}

const captureTimes = (dir) => readdirSync(dir).filter((f) => /^\d+\.gz$/.test(f)).map((f) => Number(f.slice(0, -3))).sort((a, b) => a - b);

/** The day's capture rows: [stored ms, reports]. The bridge ends a file without a newline, so lines are counted, not newlines. */
function captureRows(day, dir) {
  const start = dayStart(day);
  return captureTimes(dir).filter((at) => at >= start && at < start + DAY_MS).map((at) => {
    return [at, gunzipSync(readFileSync(join(dir, `${at}.gz`))).toString().split("\n").filter(Boolean).length];
  });
}

// ---- A day, made once and kept. ----

/** Makes what `days` lacks of one day, from the capture. done.json is written last. */
export function buildDay(day, capture, days) {
  const dir = join(days, day);
  mkdirSync(dir, { recursive: true });
  const write = (name, data) => {
    writeFileSync(join(dir, `${name}.new`), data);
    renameSync(join(dir, `${name}.new`), join(dir, name));
  };
  if (!existsSync(join(dir, "coverage.json"))) write("coverage.json", JSON.stringify(captureRows(day, capture)));
  if (existsSync(join(dir, "done.json"))) return;
  for (const f of readdirSync(dir)) if (/^\d\d\.csv\.gz$/.test(f)) rmSync(join(dir, f)); // of a stopped run
  const { hours } = summariseDir(day, capture, DATASET_LEDGER_VERSION);
  for (const h of hours) write(`${h.hour}.csv.gz`, h.gz);
  const rows = hours.flatMap((h) => h.ledger), ledger = gzipSync(ledgerCsv(rows));
  write("ledger.csv.gz", ledger);
  const sum = (k) => hours.reduce((a, h) => a + h[k], 0);
  write("done.json", JSON.stringify({
    v: 1, day, hours: hours.map((h) => h.hour), rows: sum("rows"), reports: sum("reports"),
    ledger: { v: DATASET_LEDGER_VERSION, rows: rows.length, open: rows.filter((r) => r.open).length, sha256: sha256(ledger) },
  }));
}

/** A kept day, checked against its done.json and its capture's coverage: throws rather than give part of a day. */
export function readDay(dir, day) {
  const bad = (why) => new Error(`${day}: the kept day's ${why}; remove its folder to build it again`);
  const done = JSON.parse(readFileSync(join(dir, "done.json"), "utf8"));
  const captured = JSON.parse(readFileSync(join(dir, "coverage.json"), "utf8"));
  const ledgerGz = readFileSync(join(dir, "ledger.csv.gz"));
  if (done.day !== day || done.ledger?.v !== DATASET_LEDGER_VERSION || sha256(ledgerGz) !== done.ledger.sha256) throw bad("ledger is not the one its marker names");
  const hours = readdirSync(dir).filter((f) => /^\d\d\.csv\.gz$/.test(f)).map((f) => f.slice(0, 2)).sort();
  if (hours.join() !== [...done.hours].sort().join()) throw bad("hours are not those its marker names");
  const hourly = hours.flatMap((h) => linesOf(readFileSync(join(dir, `${h}.csv.gz`))));
  if (hourly.length !== done.rows) throw bad("rows are not as many as its marker says");
  const start = dayStart(day);
  const coverage = Array.from({ length: 24 }, (_, h) => {
    const from = start + h * HOUR_MS;
    return { hour: from / 1000, ...coverageHour(from, captured.filter(([at]) => at >= from && at < from + HOUR_MS)) };
  });
  const absent = coverage.filter((c, h) => c.full && !hours.includes(String(h).padStart(2, "0")));
  if (absent.length) throw bad("hours lack one the capture holds whole");
  const received = captured.reduce((a, [, n]) => a + n, 0);
  if (Math.abs(done.reports - received) > REPORTS_TOLERANCE * received) throw bad("reports are not those of its capture");
  return { hours, hourly, ledger: linesOf(ledgerGz), coverage, reports: done.reports };
}

// ---- Reliability. ----

/** The 90% Wilson range of `open` of `n`. */
export function wilson90(open, n) {
  const z2 = 1.6448536269514722 ** 2, p = open / n;
  const mid = p + z2 / (2 * n), half = Math.sqrt(z2 * ((p * (1 - p)) / n + z2 / (4 * n * n)));
  return [Math.max(0, (mid - half) / (1 + z2 / n)), Math.min(1, (mid + half) / (1 + z2 / n))];
}

/** Days open of days measured, by band, mode, pair and hour of day, counted from ledger rows. */
export function reliability(month) {
  const table = new Map(); // "band,mode,from,to" -> 24 measured, then 24 open
  return {
    /** `full`: the hours (Unix seconds) whose capture was whole; the others count for nothing. */
    add(ledger, full) {
      for (const line of ledger) {
        const [, hour, band, mode, from, to, open] = line.split(",");
        if (!full.has(Number(hour))) continue;
        const key = `${band},${mode},${from},${to}`, h = (Number(hour) / 3600) % 24;
        let days = table.get(key);
        if (!days) table.set(key, (days = new Uint8Array(48)));
        days[h]++;
        if (open === "1") days[24 + h]++;
      }
    },
    lines() {
      const keys = [...table.keys()].map((k) => [bandOrder(k.slice(0, k.indexOf(","))), k]).sort((a, b) => a[0] - b[0] || cmp(a[1], b[1]));
      const out = [];
      for (const [, key] of keys) {
        const days = table.get(key);
        for (let h = 0; h < 24; h++) {
          if (days[h]) out.push(`1,${month},${key},${h},${days[h]},${days[24 + h]},${wilson90(days[24 + h], days[h]).map((x) => x.toFixed(3)).join(",")}`);
        }
      }
      return out;
    },
  };
}

// ---- Forecasts as issued. ----

/**
 * One kept forecast's rows, each with what the forecast issued 60 minutes later said of those 60
 * minutes: empty when that one is missing or was not a measure. `score`, when given, adds up the
 * squared errors of the forecast, of "the same as now" and of "as on earlier days".
 */
export function forecastLines(doc, later, score) {
  const then = later?.measured ? new Map(later.cells.map((c) => [c[0], c[1]])) : undefined;
  return doc.cells.map(([cell, open, next, usual, days]) => {
    const { band, from, to } = cellParts(cell);
    const was = then ? (then.get(cell) ? 1 : 0) : "";
    if (score && then && next !== null && open !== null && days > 0) {
      score.n++;
      score.open += was;
      score.next += (next - was) ** 2;
      score.now += (Number(open) - was) ** 2;
      score.usual += (usual / days - was) ** 2;
    }
    return `${doc.v},${doc.asOf},${NOW_BANDS[band]},${fieldCode(from)},${fieldCode(to)},${Number(doc.measured)},${open === null ? "" : Number(open)},${next ?? ""},${usual},${days},${was}`;
  });
}

// ---- Space weather. ----

/** Kp and the hourly X-ray peak in [from, to), from snapshots in the order taken: a later one replaces an earlier value. */
export function spaceWeather(snapshots, from, to) {
  const kp = new Map(), minutes = new Map();
  for (const { kind, rows } of snapshots) {
    const into = kind === "kp" ? kp : kind === "xray6h" ? minutes : undefined;
    if (!into) continue;
    for (const r of rows) {
      const t = Date.parse(`${String(r.time_tag).replace(/Z$/, "")}Z`);
      const value = kind === "kp" ? r.Kp : r.energy === "0.1-0.8nm" ? r.flux : null;
      if (t >= from && t < to && Number.isFinite(value)) into.set(t, value);
    }
  }
  const hours = new Map();
  for (const [t, flux] of minutes) {
    const h = t - (t % HOUR_MS), had = hours.get(h) ?? { n: 0, peak: 0 };
    hours.set(h, { n: had.n + 1, peak: Math.max(had.peak, flux) });
  }
  const sorted = (m) => [...m].sort(([a], [b]) => a - b);
  const sci = (x) => x.toExponential(3).replace(/e([+-])(\d)$/, "e$10$2");
  return {
    kp: sorted(kp), xray: sorted(hours),
    lines: [
      ...sorted(kp).map(([t, v]) => `${iso(t)},kp,${Number.isInteger(v) ? v.toFixed(1) : v},"Kp, 3 hours from time",NOAA SWPC estimated planetary K index`),
      ...sorted(hours).map(([t, { n, peak }]) => `${iso(t)},xray_long_peak,${sci(peak)},"W/m2, hour from time","GOES 0.1-0.8 nm, peak of ${n} one-minute values"`),
    ],
  };
}

/** The hourly snapshots taken from `from` up to `to`, oldest first; throws if they stop before that. */
function readSnapshots(dir, from, to) {
  const all = readdirSync(dir).filter((d) => /^\d{4}-\d\d-\d\d$/.test(d)).sort().flatMap((day) =>
    readdirSync(join(dir, day)).filter((f) => /^\d{4}-(kp|xray6h)\.json\.gz$/.test(f)).sort().map((f) => ({ path: join(dir, day, f), kind: f.slice(5, -8), at: dayStart(day) + Number(f.slice(0, 2)) * HOUR_MS + Number(f.slice(2, 4)) * 60_000 })));
  if (!all.some((s) => s.at >= to - HOUR_MS)) throw new Error(`the space weather snapshots do not reach ${iso(to)} yet`);
  let unread = 0;
  const snapshots = all.filter((s) => s.at >= from && s.at < to).flatMap(({ path, kind }) => {
    try {
      return [{ kind, rows: JSON.parse(gunzipSync(readFileSync(path)).toString()) }];
    } catch {
      unread++; // a download cut short; the next hour's holds the same readings
      return [];
    }
  });
  return { snapshots, unread };
}

// ---- The month. ----

/**
 * Makes the month's version folder at `out`. `jobs`: processes building days, 0 for this one.
 * `through` ends it early, as a rehearsal. `first` and `chained` (whether the kept forecasts must
 * pass tools/check-issued.mjs) are for the tests.
 */
export async function buildMonth(month, out, { capture, bucket, spacewx, days: store, jobs = 3, version = 1, changes, through, first = FIRST_DAY, chained = true, log = console.log }) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("the month is YYYY-MM");
  if (existsSync(out)) throw new Error(`${out} exists: a version's folder is never built over`);
  if (version > 1 && !changes) throw new Error("a later version needs --changes, saying what changed, in which files and why");
  const monthStart = dayStart(`${month}-01`), monthEnd = Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 1);
  const from = Math.max(monthStart, dayStart(first)), end = through ? dayStart(through) + DAY_MS : monthEnd;
  if (!(from < end && end <= monthEnd)) throw new Error("no such days in this month");
  const label = from > monthStart ? `from ${inWords(from, false)}` : "";
  const days = Array.from({ length: (end - from) / DAY_MS }, (_, i) => dayOf(from + i * DAY_MS));

  // 1. Every input must reach past the last day before anything is made.
  if (!((captureTimes(capture).at(-1) ?? 0) >= end + GRACE_MS)) throw new Error(`the capture does not reach past ${iso(end)} yet`);
  const issued = new Map(); // Unix seconds -> path
  const bands = join(bucket, "issued/v1/bands");
  for (const day of readdirSync(bands)) for (const f of readdirSync(join(bands, day))) issued.set(Number(f.slice(0, -8)), join(bands, day, f));
  if (![...issued.keys()].some((t) => t * 1000 >= end + HOUR_MS)) throw new Error(`the kept forecasts do not reach past ${iso(end)} yet`);
  const issues = [...issued.keys()].filter((t) => t * 1000 >= from && t * 1000 < end).sort((a, b) => a - b);
  if (chained) {
    const checked = new Map(checkIssued(bucket).map((r) => [r.day, r.ok]));
    const failed = [...new Set(issues.map((t) => dayOf(t * 1000)))].filter((d) => !checked.get(d));
    if (failed.length) throw new Error(`the kept forecasts of ${failed.join(", ")} do not match their daily fingerprint, or have none`);
  }
  const swx = readSnapshots(spacewx, from, end + SPACEWX_AFTER_MS);

  // 2. The days, made or found.
  const wanted = days.filter((d) => !existsSync(join(store, d, "done.json")) || !existsSync(join(store, d, "coverage.json")));
  log(`${days.length} days, ${days.length - wanted.length} kept already`);
  const make = async (day) => {
    const t0 = performance.now();
    if (jobs) await promisify(execFile)(process.execPath, [import.meta.filename, "--day", day, "--capture", capture, "--days", store]);
    else buildDay(day, capture, store);
    log(`${day}: made in ${Math.round((performance.now() - t0) / 1000)} s`);
  };
  await Promise.all(Array.from({ length: jobs || 1 }, async () => {
    for (let day; (day = wanted.shift()); ) await make(day);
  }));

  // 3. The tables, a day at a time.
  const work = `${out}.partial`;
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  try {
    const file = (table, gz) => tableFile(work, table, month, gz);
    const hourly = file("hourly", true), ledger = file("ledger", true), coverage = file("coverage", false);
    const counted = reliability(month), notFull = [];
    let reports = 0, inCells = 0, best;
    for (const day of days) {
      const d = readDay(join(store, day), day);
      await hourly.add(d.hourly);
      await ledger.add(d.ledger);
      await coverage.add(d.coverage.map((c) => `${c.hour},${c.rows},${c.hole},${c.quietest},${c.reports},${Number(c.full)}`));
      counted.add(d.ledger, new Set(d.coverage.filter((c) => c.full).map((c) => c.hour)));
      notFull.push(...d.coverage.filter((c) => !c.full).map((c) => c.hour * 1000));
      reports += d.reports;
      for (const line of d.hourly) {
        const r = line.split(",");
        if (r[4] !== "*") inCells += Number(r[6]);
        if (r[2] === "20m" && r[3] === "FT8" && r[4] === "JO" && r[5] === "FN" && !(best && Number(best[6]) >= Number(r[6]))) best = r;
      }
    }
    const reliable = file("reliability", true), table = counted.lines();
    await reliable.add(table);

    const forecast = file("forecast_bands", true), score = { n: 0, open: 0, next: 0, now: 0, usual: 0, opened: 0, unlisted: 0 };
    const docs = new Map(); // the last hour's, each read once
    const doc = (t) => {
      if (!docs.has(t)) docs.set(t, issued.has(t) ? JSON.parse(gunzipSync(readFileSync(issued.get(t))).toString()) : undefined);
      return docs.get(t);
    };
    for (const t of issues) {
      const now = doc(t), later = doc(t + 3600);
      await forecast.add(forecastLines(now, later, score));
      if (later?.measured) {
        const listed = new Set(now.cells.map((c) => c[0])), opened = later.cells.filter((c) => c[1]);
        score.opened += opened.length;
        score.unlisted += opened.filter((c) => !listed.has(c[0])).length;
      }
      for (const k of docs.keys()) if (k <= t) docs.delete(k);
    }
    const space = spaceWeather(swx.snapshots, from, end), weather = file("spacewx", false);
    await weather.add(space.lines);
    if (swx.unread) log(`${swx.unread} space weather snapshots could not be read and were passed over`);

    // 4. What goes with them.
    const files = [];
    const readings = [...space.kp, ...space.xray].map(([t]) => t);
    const starts = [from, from, from, issues.length ? issues[0] * 1000 : null, from, readings.length ? Math.min(...readings) : null];
    for (const [i, t] of [hourly, ledger, reliable, forecast, coverage, weather].entries()) files.push(await t.close(starts[i]));
    const base = `${BASE}${month}/v${version}/`;
    const manifest = { month, label, from: iso(from), to: iso(end), version, base, ...(through && { rehearsal: true }), files };
    const put = (name, text) => writeFileSync(join(work, name), text);
    put("manifest.json", JSON.stringify(manifest, null, 2) + "\n");
    put("LICENSE.txt", readFileSync(new URL("dataset/LICENSE.txt", import.meta.url)));
    put("CHANGES.md", `# Changes, ${month}\n\n## Version ${version}\n\n${version > 1 ? changes.trim() : "The first version."}\n`);
    put("README.md", readme({ month, label, from, end, version, base, files, reports, inCells, notFull, issues, space, score, best, table, days: days.length, rehearsal: !!through }));
    const names = readdirSync(work).sort();
    put("SHA256SUMS", names.map((f) => `${sha256(readFileSync(join(work, f)))}  ${f}\n`).join(""));
    renameSync(work, out);
    if (!through) {
      const listed = join(`${out}.repo`, "datasets", month, `v${version}`);
      mkdirSync(listed, { recursive: true });
      copyFileSync(join(out, "SHA256SUMS"), join(listed, "SHA256SUMS"));
      log(`to commit to the public repository: ${join(listed, "SHA256SUMS")}`);
    }
    for (const f of files) log(`${f.name}: ${f.rows} rows, ${(f.bytes / 1e6).toFixed(1)} MB`);
    log(`hours not full: ${notFull.map((t) => iso(t).slice(0, 13) + "Z").join(", ") || "none"}`);
    return manifest;
  } catch (e) {
    rmSync(work, { recursive: true, force: true });
    throw e;
  }
}

/** README.md: the template with the month's own figures, gaps and worked answers. */
function readme({ month, label, from, end, version, base, files, reports, inCells, notFull, issues, space, score, best, table, days, rehearsal }) {
  const n = (x) => Math.round(x).toLocaleString("en-GB"), pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : "none");
  const at = (ms) => `${inWords(ms)}, ${iso(ms).slice(11, 16)} UTC`;
  const hh = (h) => `${String(h).padStart(2, "0")}Z`;
  const gaps = [];
  if (label) gaps.push(`**The month starts late.** The first day here is ${inWords(from)}.`);
  const byDay = Map.groupBy(notFull, (t) => dayOf(t));
  gaps.push(byDay.size
    ? `**Hours our copy of the feed was not whole**, marked in \`coverage\`: ${[...byDay].map(([, ts]) => `${inWords(ts[0], false)}, ${ts.map((t) => hh(new Date(t).getUTCHours())).join(" ")}`).join("; ")}.`
    : "**Our copy of the feed** was whole in every hour.");
  if (issues.length) {
    const expected = (end / 1000 - issues[0]) / 900;
    gaps.push(`**Forecasts** are here from ${at(issues[0] * 1000)}: ${n(issues.length)} of the ${n(expected)} quarter hours since; none was kept for the others.`);
  } else gaps.push("**Forecasts:** none was kept this month.");
  const first = (rows, what, each) => (rows.length ? `${what} from ${at(rows[0][0])}, ${n(rows.length)} of ${n((end - rows[0][0]) / each)} since` : `${what}: none`);
  gaps.push(`**Space weather:** ${first(space.kp, "Kp", 3 * HOUR_MS)}; ${first(space.xray, "X-ray hours", HOUR_MS)}.`);
  if (space.kp.length) {
    const top = space.kp.reduce((a, b) => (b[1] > a[1] ? b : a));
    gaps.push(`**One month is not a climate.** The highest Kp here was ${top[1]}, on ${at(top[0])}.`);
  }

  const path = table.map((l) => l.split(",")).filter((r) => r[2] === "20m" && r[3] === "FT8" && r[4] === "JO" && r[5] === "FN");
  const mostly = path.filter((r) => 2 * Number(r[8]) >= Number(r[7]));
  const q1 = path.length
    ? `It was measured in ${path.length} of the 24 hours of the day. Open on at least half of the days measured: ${mostly.map((r) => `${hh(r[6])} (${r[8]} of ${r[7]})`).join(", ") || "no hour"}.`
    : "The pair was not measured this month.";
  const q2 = best
    ? `Its busiest hour was \`hour\` = ${best[1]} (${at(best[1] * 1000)}): ${n(best[6])} reports from ${n(best[7])} senders at ${n(best[8])} receivers, ${n(best[9])} pairs of which ${n(best[10])} were also heard the other way; the middle report was ${best[12]} dB, the weakest tenth at or below ${best[11]} dB and the strongest tenth at or above ${best[13]} dB.`
    : "The pair has no row this month.";
  const brier = (k) => (score[k] / score.n).toFixed(3);
  const q3 = score.n
    ? `Over ${n(score.n)} forecasts, of which ${pct(score.open, score.n)} came true: ${brier("next")} for the forecast, ${brier("now")} for "the same as now" (\`open_now\`) and ${brier("usual")} for "as on earlier days" (\`usual_days\` / \`measured_days\`).`
    : "No forecast this month can be scored.";
  const fill = {
    TITLE: `${month}${label && ` (${label})`}, version ${version}${rehearsal ? " (REHEARSAL, not for publication)" : ""}`,
    PERIOD: `${iso(from)} to ${iso(end)}, ${days} days`, MONTH: month, VERSION: version, BASE: base, SHARE: pct(inCells, reports), GAPS: gaps.map((g) => `- ${g}`).join("\n"),
    FORECASTS_FROM: issues.length ? `The first forecast here was issued on ${at(issues[0] * 1000)}.` : "None was kept this month.",
    UNLISTED: score.opened ? `This month ${pct(score.unlisted, score.opened)} of the pairs open in a later hour had no row in the forecast issued before it.` : "", Q1: q1, Q2: q2, Q3: q3,
    ...Object.fromEntries(files.flatMap((f) => [[`ROWS_${f.table}`, n(f.rows)], [`FROM_${f.table}`, f.from?.slice(0, 16).replace("T", " ") ?? "-"]])),
  };
  return readFileSync(new URL("dataset/README.template.md", import.meta.url), "utf8").replace(/\{\{(\w+)\}\}/g, (_, k) => {
    if (!(k in fill)) throw new Error(`README.template.md asks for ${k}, which is not known`);
    return fill[k];
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { values: o, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      capture: { type: "string", default: "data/capture" }, bucket: { type: "string", default: "data/bucket" }, spacewx: { type: "string", default: "data/spacewx" },
      days: { type: "string", default: "data/dataset-days" }, jobs: { type: "string", default: "3" }, version: { type: "string", default: "1" },
      changes: { type: "string" }, through: { type: "string" }, day: { type: "string" },
    },
  });
  if (o.day) buildDay(o.day, o.capture, o.days); // one of the processes buildMonth starts
  else {
    const [month, out] = positionals;
    if (!out) throw new Error("usage: node tools/dataset-month.mjs <YYYY-MM> <out dir> (options at the top of the file)");
    await buildMonth(month, out, { ...o, jobs: Number(o.jobs), version: Number(o.version), changes: o.changes && readFileSync(o.changes, "utf8") });
  }
}
