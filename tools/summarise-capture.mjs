// Decision 124's long-term summary, built from a folder of capture files with src/summary.ts.
// Writes one gzipped CSV per UTC hour, <out>/v<version>/<day>/<HH>.csv.gz, the layout of the
// bucket's summaries/v<version>/, and prints aggregates only: no callsign or locator is printed.
//   node tools/summarise-capture.mjs <YYYY-MM-DD> [capture dir=data/capture] [out dir=data/summary]
// Capture files are named by the millisecond they were stored. An hour is closed GRACE after
// it ends, as the bridge would close it; reports stored later are counted as late.
// tools/summaries-daily.mjs, the daily run, imports summariseDir.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";

// src/ imports without extensions, as the Worker's bundler allows. Let Node find the .ts files.
register(
  "data:text/javascript," +
    encodeURIComponent(`export async function resolve(s, c, next) {
      if (/^\\.\\.?\\//.test(s) && !/\\.[a-z]+$/.test(s)) return next(s + ".ts", c);
      return next(s, c);
    }`),
);
const { DATASET_LEDGER_VERSION, HourSummary, LEDGER_VERSION, SUMMARY_VERSION, ledgerCsv, summaryCsv } = await import("../src/summary.ts");
export { DATASET_LEDGER_VERSION, LEDGER_VERSION, SUMMARY_VERSION, ledgerCsv };
const GRACE_MS = 10 * 60_000;

/**
 * The day's summary from the capture files in `dir`: its hours in order, each with its
 * gzipped CSV (`gz`), its ledger rows (`ledger`, decision 208, by the rule of version `ledgerV`) and counts, and the day's
 * aggregates. Only hours with reports are made.
 */
export function summariseDir(day, dir, ledgerV = LEDGER_VERSION) {
  const start = Date.parse(`${day}T00:00:00Z`), end = start + 86_400_000;

  const files = readdirSync(dir)
    .filter((f) => /^\d+\.gz$/.test(f))
    .map((f) => ({ f, at: Number(f.slice(0, -3)) }))
    .filter(({ at }) => at >= start - 5 * 60_000 && at < end + GRACE_MS)
    .sort((a, b) => a.at - b.at);

  const open = new Map(); // hour start, Unix seconds -> HourSummary
  const lagMs = []; // stored minus heard, a sample
  let late = 0, offDay = 0, peakHeap = 0;
  const hours = [];
  const close = (h) => {
    const s = open.get(h);
    open.delete(h);
    const rows = s.rows();
    const csv = summaryCsv(rows);
    const iso = new Date(h * 1000).toISOString();
    const gz = gzipSync(csv);
    const world = rows.filter((r) => r.from === "*");
    const cells = rows.filter((r) => r.from !== "*");
    const total = s.reports;
    hours.push({
      hour: iso.slice(11, 13), rows: rows.length, cells: cells.length, worldRows: world.length,
      reports: total, inCells: cells.reduce((a, r) => a + r.reports, 0),
      csvBytes: Buffer.byteLength(csv), gzBytes: gz.length, gz, ledger: s.ledger(ledgerV),
    });
  };

  for (const { f, at } of files) {
    for (const h of [...open.keys()]) if (at >= (h + 3600) * 1000 + GRACE_MS) close(h);
    const spots = gunzipSync(readFileSync(`${dir}/${f}`)).toString().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const byHour = new Map();
    for (const s of spots) {
      if (s.rxTime * 1000 < start || s.rxTime * 1000 >= end) {
        offDay++;
        continue;
      }
      const h = Math.floor(s.rxTime / 3600) * 3600;
      if ((h + 3600) * 1000 + GRACE_MS <= at) {
        late++;
        continue;
      }
      if (lagMs.length < 2_000_000) lagMs.push(at - s.rxTime * 1000);
      (byHour.get(h) ?? byHour.set(h, []).get(h)).push(s);
    }
    for (const [h, part] of byHour) {
      if (!open.has(h)) open.set(h, new HourSummary(h));
      open.get(h).add(part);
    }
    peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
  }
  for (const h of [...open.keys()].sort()) close(h);
  return { files: files.length, hours, late, offDay, lagMs, peakHeap };
}

// Run from the command line only: tools/summaries-daily.mjs imports summariseDir.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [day, dir = "data/capture", outDir = "data/summary"] = process.argv.slice(2);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day ?? "")) throw new Error("usage: node tools/summarise-capture.mjs <YYYY-MM-DD> [capture dir] [out dir]");
  const { files, hours: made, late, offDay, lagMs, peakHeap } = summariseDir(day, dir);
  mkdirSync(`${outDir}/v${SUMMARY_VERSION}/${day}`, { recursive: true });
  for (const h of made) writeFileSync(`${outDir}/v${SUMMARY_VERSION}/${day}/${h.hour}.csv.gz`, h.gz);
  const hours = made.map(({ gz, ledger, ...h }) => h);
  const sum = (k) => hours.reduce((a, h) => a + h[k], 0);
  lagMs.sort((a, b) => a - b);
  const q = (p) => Math.round(lagMs[Math.min(lagMs.length - 1, Math.floor(p * lagMs.length))] / 1000);
  console.log(JSON.stringify({
    day, files, hours: hours.length,
    reports: sum("reports"), reportsInPublishedCells: sum("inCells"),
    rows: sum("rows"), cellRows: sum("cells"), worldRows: sum("worldRows"),
    csvBytes: sum("csvBytes"), gzBytesPerHourFiles: sum("gzBytes"),
    lateReports: late, reportsOffDay: offDay,
    storedMinusHeardSeconds: { p50: q(0.5), p99: q(0.99), p999: q(0.999), max: q(1) },
    peakHeapMB: Math.round(peakHeap / 1e6),
    perHour: hours,
  }, null, 1));
}
