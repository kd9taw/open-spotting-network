// The Worker's own request code over one judged day: for each judged sender of check.py's rows,
// src/reach.ts's reachReply on the inputs the cron would have stored, with the shipped model
// files, against check.py's LightGBM chances rounded as the reply rounds them. Prints PASS
// when every chance agrees (a difference is allowed only on a rounding edge, within 1e-9).
//   node --experimental-transform-types tools/reach/request-check.mjs <repo> <replay dir> <rows dir> <YYYY-MM-DD>
import { readFileSync } from "node:fs";
import { docAt, server } from "./inputs.mjs";

const [tree, rep, rows, day] = process.argv.slice(2);
const S = await server(tree), { B, R } = S;
const models = R.reachModels(JSON.parse(readFileSync(`${tree}/src/reach-model.json`, "utf8")), JSON.parse(readFileSync(`${tree}/src/reach-offset-model.json`, "utf8")));
const NF = R.OFFSET_FEATURES.length;
const f32 = (p) => { const b = readFileSync(p); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); };
const X = f32(`${rows}/X.f32`);
const mb = readFileSync(`${rows}/meta.i32`), M = new Int32Array(mb.buffer, mb.byteOffset, mb.byteLength / 4);
const jb = readFileSync(`${rows}/judged.f64`), J = new Float64Array(jb.buffer, jb.byteOffset, jb.byteLength / 8);
const from = Date.parse(`${day}T00:00:00Z`), to = from + B.DAY_MS;
const docs = new Map();
let compared = 0, exact = 0, edge = 0, wrong = 0, groups = 0;
let last = "", replies = null;
for (let j = 0; j < J.length; j += 3) {
  const i = J[j], m = (k) => M[i * 8 + k];
  const T = m(0) * B.QUARTER_MS;
  if (T < from || T >= to) continue;
  const band = B.NOW_BANDS[m(1)], g = m(7), square = B.fieldCode(Math.floor(g / 100)) + String(g % 100).padStart(2, "0");
  const offset = m(6) === 1 ? X[i * NF + NF - 2] : "none";
  const id = `${T} ${m(1)} ${m(2)} ${m(3)}`;
  if (id !== last) {
    if (!docs.has(T)) docs.clear(), docs.set(T, docAt(S, rep, T));
    const doc = docs.get(T);
    const by = (r) => new Map(r.fields.map((f) => [f.field, f.chance]));
    replies = [by(R.reachReply(doc, models, square, band, null)), by(R.reachReply(doc, models, square, band, offset))];
    last = id;
    groups++;
  }
  const field = B.fieldCode(m(4));
  for (const [k, p] of [[0, J[j + 1]], [1, J[j + 2]]]) {
    const want = Math.round(p * 100) / 100, got = replies[k].get(field);
    compared++;
    if (got === want) exact++;
    else if (Math.abs(p * 100 - Math.floor(p * 100) - 0.5) < 1e-7 && Math.abs(got - want) <= 0.0100001) edge++;
    else wrong++;
  }
}
console.log(`${day}: senders asked ${groups}, chances compared ${compared}, equal ${exact}, on a rounding edge ${edge}, different ${wrong}`);
console.log(compared > 0 && wrong === 0 ? "PASS" : "FAIL");
process.exit(compared > 0 && wrong === 0 ? 0 : 1);
