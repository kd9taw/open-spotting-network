// Replays capture rows through src/dxcc.ts (the server's own tally) and writes each hour's
// counts as the cron stores them, for the hours ending in (from, to]. A row counts in the
// quarter it was stored in, as the cron reads it. No removals list is applied: this is the
// fitting data, not a served figure.
//   node replay.mjs <worktree> <capture dir> <out dir> <fromMs> <toMs>
// Writes <out>/h/<end>.json (counts only, no station).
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
const D = await import(`${tree}/src/dxcc.ts`);
const B = await import(`${tree}/src/bands.ts`);
const from = Number(fromS), to = Number(toS), Q = B.QUARTER_MS, H = B.HOUR_MS;
mkdirSync(`${out}/h`, { recursive: true });
const none = new Set();

const files = readdirSync(dir)
  .filter((f) => /^\d+\.gz$/.test(f))
  .map((f) => Number(f.slice(0, -3)))
  .filter((at) => at >= from && at < to)
  .sort((a, b) => a - b);
let spots = 0;
const t0 = Date.now();
for (let end = from + H; end <= to; end += H) {
  const maker = D.hourMaker(end, none);
  for (let qEnd = end - 3 * Q; qEnd <= end; qEnd += Q) {
    const q = D.newDxQuarter(qEnd);
    for (const at of files) {
      if (at < qEnd - Q || at >= qEnd) continue;
      const parsed = [];
      for (const l of gunzipSync(readFileSync(`${dir}/${at}.gz`)).toString("utf8").split("\n")) if (l) try { parsed.push(JSON.parse(l)); } catch {}
      spots += parsed.length;
      D.addDxRow(q, at, parsed, none, parsed.length);
    }
    maker.add(D.dxQuarterToJson(q));
  }
  writeFileSync(`${out}/h/${end}.json`, JSON.stringify(D.hourToJson(maker.done())));
}
console.log(`hours ${(to - from) / H} files ${files.length} spots ${spots} in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
