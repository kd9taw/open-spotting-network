// Builds the model's rows from the replayed windows with src/bands.ts's own `snapshot` and
// `features`: one row per decision quarter end and cell of the universe (cells open in a
// measured window ending at or before the cut).
//   node features.mjs <worktree> <cache dir> <cutMs>
// Writes X.f32 (rows x features), meta.i32 (quarter index since T0, cell, target open 0/1),
// names.json, universe.json.
import { closeSync, openSync, readFileSync, readdirSync, writeFileSync, writeSync } from "node:fs";
import { register } from "node:module";

register(
  "data:text/javascript," +
    encodeURIComponent(`export async function resolve(s, c, next) {
      if (/^\\.\\.?\\//.test(s) && !/\\.[a-z]+$/.test(s)) return next(s + ".ts", c);
      return next(s, c);
    }`),
);
const [tree, cache, cutS] = process.argv.slice(2);
const B = await import(`${tree}/src/bands.ts`);
const CUT = Number(cutS), Q = B.QUARTER_MS, H = B.HOUR_MS, T0 = 1796342400000;

const W = new Map(), S = new Map();
for (const f of readdirSync(`${cache}/w`)) {
  const w = B.windowFromJson(JSON.parse(readFileSync(`${cache}/w/${f}`, "utf8")));
  W.set(w.end, w);
  const a = JSON.parse(readFileSync(`${cache}/q/${f}`, "utf8"));
  const m = new Map();
  for (let i = 0; i < a.length; i += 3) m.set(a[i], [a[i + 1], a[i + 2]]);
  S.set(w.end, m);
}
const ends = [...W.keys()].sort((a, b) => a - b);
const first = ends[0], last = ends.at(-1);
console.log("windows", ends.length, "unmeasured", ends.filter((e) => !W.get(e).measured).length, new Date(first).toISOString(), new Date(last).toISOString());

const uni = new Set();
for (const e of ends) if (e <= CUT && W.get(e).measured) for (const [c, f] of W.get(e).cells) if (f.open) uni.add(c);
const cells = [...uni].sort((a, b) => a - b);
writeFileSync(`${cache}/universe.json`, JSON.stringify(cells));
writeFileSync(`${cache}/names.json`, JSON.stringify(B.FEATURES));
console.log("universe", cells.length);

const hist = { window: (e) => W.get(e), sides: (e) => S.get(e) };
const fx = openSync(`${cache}/X.f32`, "w"), fm = openSync(`${cache}/meta.i32`, "w");
const NF = B.FEATURES.length;
let rows = 0, skipped = 0, outside = 0;
for (let q = first + 24 * H; q + H <= last; q += Q) {
  const target = W.get(q + H);
  if (!target?.measured || !W.get(q)?.measured) { skipped++; continue; }
  const x = B.snapshot(hist, q);
  const X = new Float32Array(cells.length * NF), M = new Int32Array(cells.length * 3);
  cells.forEach((c, i) => {
    const f = B.features(x, c);
    for (let j = 0; j < NF; j++) X[i * NF + j] = f[j];
    M[i * 3] = (q - T0) / Q; M[i * 3 + 1] = c; M[i * 3 + 2] = target.cells.get(c)?.open ? 1 : 0;
  });
  if (q >= CUT) for (const [c, f] of target.cells) if (f.open && !uni.has(c)) outside++;
  writeSync(fx, new Uint8Array(X.buffer)); writeSync(fm, new Uint8Array(M.buffer));
  rows += cells.length;
}
closeSync(fx); closeSync(fm);
console.log("rows", rows, "decisions skipped (unmeasured)", skipped, "test open cell-windows outside universe", outside);
