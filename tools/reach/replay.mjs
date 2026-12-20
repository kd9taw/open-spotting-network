// Replays capture rows through the server's own code (src/bands.ts, src/reach.ts) and writes,
// for each quarter end in [from, to]: the hour window (w/), the newest quarter's sides (s/) and
// the counts by field (c/), from which src/reach.ts's reachDoc makes the inputs the cron would
// have stored. Also writes the counted spots as columns (spots/), for the rows' targets and
// situations only: time, band, sender and receiver as src/bands.ts's 32-bit station hash, the
// sender's square and the receiver's field. No callsign is written; the output stays private.
//   node tools/reach/replay.mjs <repo> <capture dir> <out dir> <fromMs> <toMs>
// The three quarters before `from` are tallied too, so the first window is whole.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { gunzipSync } from "node:zlib";

register(
  "data:text/javascript," +
    encodeURIComponent(`export async function resolve(s, c, next) {
      if (/^\\.\\.?\\//.test(s) && !/\\.[a-z]+$/.test(s)) return next(s + ".ts", c);
      return next(s, c);
    }`),
);
const [tree, dir, out, fromS, toS] = process.argv.slice(2);
const B = await import(`${tree}/src/bands.ts`);
const R = await import(`${tree}/src/reach.ts`);
const from = Number(fromS), to = Number(toS), Q = B.QUARTER_MS;
for (const d of ["w", "s", "c", "spots"]) mkdirSync(`${out}/${d}`, { recursive: true });

const files = readdirSync(dir)
  .filter((f) => /^\d+\.gz$/.test(f))
  .map((f) => Number(f.slice(0, -3)))
  .filter((at) => at >= from - 4 * Q && at < to)
  .sort((a, b) => a - b);

// The counted spots, as addRow counts them (FT8 on NOW_BANDS, both locators, both calls), of
// the rows of the quarters [from - Q, to) only, so that ranges written side by side join up.
const LOCATOR = /^[A-R]{2}[0-9]{2}/i;
const BAND = new Map(B.NOW_BANDS.map((b, i) => [b, i]));
let cap = 1 << 20, n = 0;
let col = { at: new Uint32Array(cap), band: new Uint8Array(cap), sid: new Uint32Array(cap), rid: new Uint32Array(cap), sq: new Uint16Array(cap), rf: new Uint16Array(cap) };
const ids = new Map();
const id = (call) => {
  let v = ids.get(call);
  if (v === undefined) ids.set(call, (v = B.stationId(call)));
  return v;
};
const square = (g) => B.fieldIndex(g.toUpperCase()) * 100 + Number(g[2]) * 10 + Number(g[3]);
function keep(at, s) {
  if (s.mode !== "FT8") return;
  const band = BAND.get(s.band);
  if (band === undefined || !LOCATOR.test(s.senderGrid ?? "") || !LOCATOR.test(s.receiverGrid ?? "")) return;
  if (typeof s.senderCall !== "string" || typeof s.receiverCall !== "string") return;
  if (n === cap) {
    cap *= 2;
    for (const k of Object.keys(col)) {
      const a = new col[k].constructor(cap);
      a.set(col[k]);
      col[k] = a;
    }
  }
  col.at[n] = Math.floor(at / 1000); col.band[n] = band; col.sid[n] = id(s.senderCall); col.rid[n] = id(s.receiverCall);
  col.sq[n] = square(s.senderGrid); col.rf[n] = B.fieldIndex(s.receiverGrid.toUpperCase());
  n++;
}

const quarters = new Map();
/** The finished ones, in the stored form the server's code reads. */
const packed = new Map();
const finished = new Set();
let spots = 0;
const t0 = Date.now();
for (const at of files) {
  const end = (Math.floor(at / Q) + 1) * Q;
  let q = quarters.get(end);
  if (!q) {
    q = B.newQuarter(end);
    quarters.set(end, q);
    for (const done of [...quarters.keys()].filter((e) => e < end)) finish(done);
  }
  const parsed = [];
  for (const l of gunzipSync(readFileSync(`${dir}/${at}.gz`)).toString("utf8").split("\n")) if (l) try { parsed.push(JSON.parse(l)); } catch {}
  spots += parsed.length;
  B.addRow(q, at, parsed, parsed.length);
  if (at >= from - Q) for (const s of parsed) keep(at, s);
}
for (const e of [...quarters.keys()]) finish(e);
for (const k of Object.keys(col)) writeFileSync(`${out}/spots/${from}.${k}`, col[k].subarray(0, n));
console.log(`files ${files.length} spots ${spots} counted ${n} in ${((Date.now() - t0) / 1000).toFixed(0)} s`);

function finish(end) {
  if (finished.has(end)) return;
  finished.add(end);
  packed.set(end, B.quarterToJson(quarters.get(end)));
  quarters.delete(end);
  if (end >= from && end <= to) {
    const four = [0, 1, 2, 3].map((k) => packed.get(end - k * Q));
    writeFileSync(`${out}/w/${end}.json`, JSON.stringify(B.windowToJson(B.windowOf(end, four))));
    const newest = packed.get(end);
    writeFileSync(`${out}/s/${end}.json`, JSON.stringify(newest ? [...B.quarterSides(newest)].map(([c, [s]]) => [c, s]).flat() : []));
    writeFileSync(`${out}/c/${end}.json`, JSON.stringify(R.fieldCounts(four.filter(Boolean), end)));
  }
  for (const e of [...packed.keys()]) if (e <= end - 3 * Q) packed.delete(e);
}
