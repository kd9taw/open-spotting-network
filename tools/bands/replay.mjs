// Replays capture rows through src/bands.ts (the server's own aggregator) and writes, for
// each quarter end in [from, to], the 60-minute window figures and the quarter's sides.
//   node replay.mjs <worktree> <capture dir> <out dir> <fromMs> <toMs>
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
const from = Number(fromS), to = Number(toS), Q = B.QUARTER_MS;
mkdirSync(`${out}/w`, { recursive: true });
mkdirSync(`${out}/q`, { recursive: true });

const files = readdirSync(dir)
  .filter((f) => /^\d+\.gz$/.test(f))
  .map((f) => Number(f.slice(0, -3)))
  .filter((at) => at >= from - 4 * Q && at < to)
  .sort((a, b) => a - b);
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
    // A quarter is done when the next starts: write what is due and drop the old.
    for (const done of [...quarters.keys()].filter((e) => e < end)) finish(done);
  }
  const lines = gunzipSync(readFileSync(`${dir}/${at}.gz`)).toString("utf8").split("\n");
  const parsed = [];
  for (const l of lines) if (l) try { parsed.push(JSON.parse(l)); } catch {}
  spots += parsed.length;
  B.addRow(q, at, parsed, parsed.length);
}
for (const e of [...quarters.keys()]) finish(e);
console.log(`files ${files.length} spots ${spots} in ${((Date.now() - t0) / 1000).toFixed(0)} s`);

function finish(end) {
  if (finished.has(end)) return;
  finished.add(end);
  packed.set(end, B.quarterToJson(quarters.get(end)));
  quarters.delete(end);
  if (end >= from && end <= to) {
    const w = B.windowOf(end, [0, 1, 2, 3].map((k) => packed.get(end - k * Q)));
    writeFileSync(`${out}/w/${end}.json`, JSON.stringify(B.windowToJson(w)));
    writeFileSync(`${out}/q/${end}.json`, JSON.stringify([...B.quarterSides(packed.get(end))].flat(2)));
  }
  for (const e of [...packed.keys()]) if (e <= end - 3 * Q) packed.delete(e);
}
