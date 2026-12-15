// Builds the trees' rows from the replayed hours with src/dxcc.ts's own known-cell rule and
// buildTable: one row per hour E and known cell (heard in the field in the 168 hours ending
// at E) whose inputs the server would compute (every hour they read held and a measure), with
// the target: heard in the hour after E. Every field is written; check.py splits them.
//   node --max-old-space-size=16000 features.mjs <worktree> <cache dir> <cutMs>
// Writes X.f32 (rows x inputs), meta.i32 (E as an hour index, key, heard next hour 0/1,
// area-rare 0/1: heard from the field on any band in under 24 of the last 168 hours),
// names.json and fields.json (receiver-band-hours by field before the cut).
import { closeSync, existsSync, openSync, readFileSync, readdirSync, writeFileSync, writeSync } from "node:fs";
import { register } from "node:module";

register(
  "data:text/javascript," +
    encodeURIComponent(`export async function resolve(s, c, next) {
      if (/^\\.\\.?\\//.test(s) && !/\\.[a-z]+$/.test(s)) return next(s + ".ts", c);
      return next(s, c);
    }`),
);
const [tree, cache, cutS] = process.argv.slice(2);
const D = await import(`${tree}/src/dxcc.ts`);
const B = await import(`${tree}/src/bands.ts`);
const CUT = Number(cutS), H = B.HOUR_MS;

const ends = readdirSync(`${cache}/h`).map((f) => Number(f.slice(0, -5))).sort((a, b) => a - b);
const lru = new Map();
async function read(e) {
  if (lru.has(e)) {
    const h = lru.get(e);
    lru.delete(e);
    lru.set(e, h);
    return h;
  }
  const f = `${cache}/h/${e}.json`;
  const h = existsSync(f) ? D.hourFromJson(JSON.parse(readFileSync(f, "utf8"))) : undefined;
  lru.set(e, h);
  if (lru.size > 72) lru.delete(lru.keys().next().value);
  return h;
}

writeFileSync(`${cache}/names.json`, JSON.stringify(D.INPUTS));
const NF = D.INPUTS.length;
const fx = openSync(`${cache}/X.f32`, "w"), fm = openSync(`${cache}/meta.i32`, "w");
const known = new Map();
// Area-rare: hours with the entity heard from the field (any band) in the 168 ending at E.
const faHours = new Map();
let window = 0;
const recv = new Float64Array(324);
let rows = 0, skipped = 0;
const t0 = Date.now();
for (const end of ends) {
  const h = await read(end);
  if (h.measured) {
    D.updateKnown(known, h);
    for (const k of h.fa.keys()) faHours.set(k, (faHours.get(k) ?? 0) + 1);
    window++;
    if (end <= CUT) for (const [k, c] of h.r) recv[Math.floor(k / 16)] += c;
  }
  const old = await read(end - D.KNOWN_HOURS * H);
  if (old?.measured) {
    for (const k of old.fa.keys()) faHours.set(k, faHours.get(k) - 1);
    window--;
  }
  const target = await read(end + H);
  const keys = D.knownKeys(known, end);
  if (!target?.measured) { skipped++; continue; }
  const t = await D.buildTable(keys, read, end, { fields: null });
  if (!t.rows.length) { skipped++; continue; }
  const X = new Float32Array(t.X), M = new Int32Array(t.rows.length * 4);
  t.rows.forEach((i, w) => {
    const k = t.keys[i], { field, entity } = D.keyParts(k);
    M[w * 4] = end / H;
    M[w * 4 + 1] = k;
    M[w * 4 + 2] = (target.n.get(k) ?? 0) > 0 ? 1 : 0;
    M[w * 4 + 3] = (faHours.get(field * 1024 + entity) ?? 0) < window / 7 ? 1 : 0;
  });
  writeSync(fx, new Uint8Array(X.buffer));
  writeSync(fm, new Uint8Array(M.buffer));
  rows += t.rows.length;
}
closeSync(fx);
closeSync(fm);
writeFileSync(`${cache}/fields.json`, JSON.stringify([...recv].map((v, f) => [B.fieldCode(f), v]).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1])));
console.log(`hours ${ends.length} rows ${rows} hours without rows ${skipped} in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
