// The RBN summaries for the report card's RBN station check (src/card-build.ts rbnStationCheck):
// Reverse Beacon Network daily files in, one day's per-station figures out. Run on the owner's
// machine, never in a workflow: RBN's daily files are for private testing until RBN replies
// (decision 176), and the summaries reach the cards' bucket only by hand.
//
//   node tools/rbn-summaries.mjs <out dir> <YYYYMMDD.zip>...
//     Each file is one of RBN's daily zips (columns callsign, de_pfx, de_cont, freq, band, dx,
//     dx_pfx, dx_cont, mode, db, date, speed, tx_mode). Kept: CW spots (tx_mode) on the card's
//     bands, of the file's own day. Skipped and counted: short rows, other modes, NCDXF beacons
//     (they step their power), other bands, other days. Writes, for each day,
//       <out>/rbn/stations/<YYYY-MM>/<YYYY-MM-DD>.receivers.tsv.gz   by skimmer (the receiver)
//       <out>/rbn/stations/<YYYY-MM>/<YYYY-MM-DD>.senders.tsv.gz     by spotted station (the sender)
//     one row per station (its base call: a skimmer's "-1" dropped), band, its own RBN prefix
//     and the other end's: the spots, the distinct stations at the other end, the median dB.
//     These hold callsigns: they stay private, as the cards' bucket does.
//
// It prints counts only: never a callsign.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync, inflateRawSync } from "node:zlib";

// src/ imports without extensions, as the Worker's bundler allows. Let Node find the .ts files.
register(
  "data:text/javascript," +
    encodeURIComponent(`export async function resolve(s, c, next) {
      if (/^\\.\\.?\\//.test(s) && !/\\.[a-z]+$/.test(s)) return next(s + ".ts", c);
      return next(s, c);
    }`),
);
const { station } = await import("../src/stats.ts");
const { BANDS } = await import("../src/station-model.ts");

/** The two files' columns. A row read is { day, band, call, pfx, otherPfx, n, others, dbMed }, whichever side. */
const HEAD = {
  receivers: ["day", "band", "rx_call", "rx_pfx", "tx_pfx", "n", "senders", "db_med"],
  senders: ["day", "band", "tx_call", "tx_pfx", "rx_pfx", "n", "receivers", "db_med"],
};
const FIELDS = ["day", "band", "call", "pfx", "otherPfx", "n", "others", "dbMed"];
const NUMBER = new Set(["n", "others", "dbMed"]);

/** One side's rows as its file's text, header first. */
export function rbnTsv(side, rows) {
  return [HEAD[side].join("\t"), ...rows.map((r) => FIELDS.map((f) => r[f]).join("\t"))].join("\n") + "\n";
}
/** One side's file text as rows; columns found by name. */
export function readRbnTsv(side, text) {
  const [head, ...lines] = text.split("\n");
  const col = Object.fromEntries(head.split("\t").map((c, i) => [c, i]));
  const at = HEAD[side].map((c) => col[c]);
  if (at.some((i) => i === undefined)) throw new Error(`not an RBN ${side} summary: its header lacks a column`);
  return lines.filter(Boolean).map((line) => {
    const f = line.split("\t");
    return Object.fromEntries(FIELDS.map((k, i) => [k, NUMBER.has(k) ? Number(f[at[i]]) : (f[at[i]] ?? "")]));
  });
}

/** The first .csv in a zip, as text: read through the central directory, stored or deflated. */
export function zipCsv(buf) {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error("not a zip file");
  let p = buf.readUInt32LE(end + 16);
  for (let k = buf.readUInt16LE(end + 10); k > 0; k--) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("a damaged zip file");
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), nameLen = buf.readUInt16LE(p + 28);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen), local = buf.readUInt32LE(p + 42);
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    if (!name.toLowerCase().endsWith(".csv")) continue;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28), data = buf.subarray(start, start + size);
    if (method === 0) return data.toString("utf8");
    if (method === 8) return inflateRawSync(data).toString("utf8");
    throw new Error(`a zip compression this reader does not know (${method})`);
  }
  throw new Error("no .csv in the zip file");
}

const median = (v) => {
  const s = [...v].sort((a, b) => a - b), h = s.length >> 1;
  return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
};
/** A day's RBN file as its two summaries, and what was kept and skipped. */
export function summarise(csv, day) {
  const counts = { rows: 0, short: 0, notCw: 0, ncdxf: 0, otherBand: 0, otherDay: 0, bad: 0, kept: 0 };
  const sides = { receivers: new Map(), senders: new Map() };
  const add = (map, band, call, pfx, otherPfx, other, db) => {
    const key = `${band}\t${call}\t${pfx}\t${otherPfx}`;
    const e = map.get(key) ?? { band, call, pfx, otherPfx, db: [], others: new Set() };
    e.db.push(db);
    e.others.add(other);
    map.set(key, e);
  };
  const lines = csv.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const f = lines[i].split(",");
    if (f.length < 13) {
      counts.short++;
      continue;
    }
    counts.rows++;
    const [skimmer, dePfx, , , band, dx, dxPfx, , mode, db, date, , txMode] = f;
    if (txMode !== "CW") counts.notCw++;
    else if (mode === "NCDXF B") counts.ncdxf++;
    else if (!BANDS.includes(band)) counts.otherBand++;
    else if (date.slice(0, 10) !== day) counts.otherDay++;
    else if (!/^-?\d+$/.test(db) || !skimmer || !dx) counts.bad++;
    else {
      const rx = station(skimmer), tx = station(dx), dB = Number(db);
      add(sides.receivers, band, rx, dePfx, dxPfx, tx, dB);
      add(sides.senders, band, tx, dxPfx, dePfx, rx, dB);
      counts.kept++;
    }
  }
  const rows = (map) =>
    [...map.values()]
      .sort((a, b) => BANDS.indexOf(a.band) - BANDS.indexOf(b.band) || (a.call < b.call ? -1 : a.call > b.call ? 1 : 0) || a.pfx.localeCompare(b.pfx) || a.otherPfx.localeCompare(b.otherPfx))
      .map((e) => ({ day, band: e.band, call: e.call, pfx: e.pfx, otherPfx: e.otherPfx, n: e.db.length, others: e.others.size, dbMed: median(e.db) }));
  return { counts, receivers: rows(sides.receivers), senders: rows(sides.senders) };
}

/** Each file's day: from its name, YYYYMMDD.zip, as RBN names them. */
function dayOf(path) {
  const m = /^(\d{4})(\d{2})(\d{2})\.zip$/i.exec(basename(path));
  if (!m) throw new Error("each file must be named for its day, YYYYMMDD.zip, as RBN names them");
  return `${m[1]}-${m[2]}-${m[3]}`;
}
/** Writes each file's two summaries under <out>/rbn/stations/; returns each day's counts. */
export function makeSummaries(out, files) {
  const days = files.map(dayOf);
  const done = {};
  files.forEach((path, k) => {
    const day = days[k], s = summarise(zipCsv(readFileSync(path)), day);
    const dir = `${out}/rbn/stations/${day.slice(0, 7)}`;
    mkdirSync(dir, { recursive: true });
    for (const side of ["receivers", "senders"]) writeFileSync(`${dir}/${day}.${side}.tsv.gz`, gzipSync(rbnTsv(side, s[side])));
    done[day] = { ...s.counts, receivers: s.receivers.length, senders: s.senders.length };
  });
  return done;
}

// Run from the command line only: tools/build-cards.mjs imports the format above.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [out, ...files] = process.argv.slice(2);
  if (!out || !files.length) throw new Error("usage: node tools/rbn-summaries.mjs <out dir> <YYYYMMDD.zip>...");
  console.log(JSON.stringify(makeSummaries(out, files)));
}
