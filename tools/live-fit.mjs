// Fits the live score's curves on the capture and says how good they are. For every band:
// take pairs of a sender and a receiver that were both active in a window, and predict
// whether the receiver decoded the sender from the window before, using src/live-score.ts
// exactly as the server does. The curves are fitted on the earlier half of the windows,
// pooled over bands, and judged on the later half.
//   node tools/live-fit.mjs [window minutes=25] [pairs per window=100000]
// Prints, per band, how much better than the plain rate each curve is (Brier score), a
// said-versus-happened table, and the curves as JSON for src/score-curves.ts.
import { readFileSync, readdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { base } from "../src/gate0.ts";
import { cell, correction, curve, inputs, straight, summarise } from "../src/live-score.ts";
import { fitLogistic } from "../src/workability.ts";

const [windowMin = "25", perWindow = "100000"] = process.argv.slice(2);
const windowS = Number(windowMin) * 60;
const locator = /^[A-R]{2}\d{2}/i;
// The bands a score is offered on. Others have too few reports or behave differently.
const BANDS = new Set(["160m", "80m", "60m", "40m", "30m", "20m", "17m", "15m", "12m", "10m", "6m"]);

// band -> window -> reports
const bands = new Map();
for (const f of readdirSync("data/capture").sort()) {
  for (const line of gunzipSync(readFileSync(`data/capture/${f}`)).toString().split("\n")) {
    if (!line) continue;
    const s = JSON.parse(line);
    if (s.mode !== "FT8" || !BANDS.has(s.band) || !locator.test(s.senderGrid) || !locator.test(s.receiverGrid)) continue;
    const w = Math.floor(s.rxTime / windowS);
    const byWindow = bands.get(s.band) ?? bands.set(s.band, new Map()).get(s.band);
    (byWindow.get(w) ?? byWindow.set(w, []).get(w)).push({ sender: base(s.senderCall), receiver: base(s.receiverCall), senderCell: cell(s.senderGrid), receiverCell: cell(s.receiverGrid) });
  }
}

let seed = 12345;
const rand = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};

// One row per sampled pair: the three inputs, the plain rate, and whether it decoded.
const train = [], test = new Map();
for (const [band, byWindow] of bands) {
  // The first and last windows are partial.
  const windows = [...byWindow.keys()].sort((a, b) => a - b).slice(1, -1);
  if (windows.length < 6) continue;
  const half = windows[Math.floor(windows.length / 2)];
  let before = summarise(byWindow.get(windows[0]));
  for (const w of windows.slice(1)) {
    const now = summarise(byWindow.get(w));
    byWindow.delete(w);
    const senders = [...now.senders], receivers = [...now.receivers];
    const into = w < half ? train : test.get(band) ?? test.set(band, []).get(band);
    for (let i = 0; i < Number(perWindow); i++) {
      const [sender, senderCell] = senders[Math.floor(rand() * senders.length)];
      const [receiver, receiverCell] = receivers[Math.floor(rand() * receivers.length)];
      if (sender === receiver) continue;
      into.push({ x: inputs(before, sender, senderCell, receiver, receiverCell), rate: before.rate, y: now.pairs.has(`${sender}|${receiver}`) ? 1 : 0 });
    }
    before = now;
  }
}

const ys = train.map((r) => r.y);
// The weights, then the table that corrects them: the straight curves are too sure at the top.
const fitted = (n) => {
  const weights = fitLogistic(train.map((r) => r.x.slice(0, n)), ys);
  return { weights, table: correction(train.map((r) => straight(weights, r.x.slice(0, n))), ys) };
};
const own = fitted(3), area = fitted(2);
const models = {
  "own, straight": (r) => straight(own.weights, r.x),
  own: (r) => curve(own, r.x),
  area: (r) => curve(area, r.x),
};
console.log(`${train.length} pairs to fit on, windows of ${windowMin} min. Better than the plain rate, on later windows the fit never saw:`);
console.log(`  band    pairs  decoded  ${Object.keys(models).map((m) => m.padStart(15)).join("")}   straight curve fitted on this band alone`);
const bins = Object.fromEntries(Object.keys(models).map((m) => [m, Array.from({ length: 10 }, () => [0, 0, 0])]));
for (const [band, rows] of [...test].sort((a, b) => b[1].length - a[1].length)) {
  const base = rows.reduce((s, r) => s + (r.rate - r.y) ** 2, 0);
  const cols = Object.entries(models).map(([m, f]) => {
    let err = 0;
    for (const r of rows) {
      const p = f(r);
      err += (p - r.y) ** 2;
      const b = bins[m][Math.min(9, Math.floor(p * 10))];
      b[0]++; b[1] += p; b[2] += r.y;
    }
    return `${(100 * (1 - err / base)).toFixed(1)}%`.padStart(15);
  });
  // Would a band do better with a curve of its own? Fitted on its first half of test rows, judged on the rest.
  const cut = Math.floor(rows.length / 2), alone = fitLogistic(rows.slice(0, cut).map((r) => r.x), rows.slice(0, cut).map((r) => r.y));
  const rest = rows.slice(cut), restBase = rest.reduce((s, r) => s + (r.rate - r.y) ** 2, 0);
  const pooled = rest.reduce((s, r) => s + (straight(own.weights, r.x) - r.y) ** 2, 0), single = rest.reduce((s, r) => s + (straight(alone, r.x) - r.y) ** 2, 0);
  console.log(`  ${band.padEnd(5)} ${String(rows.length).padStart(7)}  ${(100 * rows.reduce((s, r) => s + r.y, 0) / rows.length).toFixed(1).padStart(6)}%  ${cols.join("")}   ${(100 * (1 - single / restBase)).toFixed(1)}% against ${(100 * (1 - pooled / restBase)).toFixed(1)}% pooled`);
}
for (const m of Object.keys(models)) {
  console.log(`\n"${m}", said -> happened (pairs):`);
  bins[m].forEach((b, i) => { if (b[0]) console.log(`  ${i * 10}-${i * 10 + 10}%: said ${(100 * b[1] / b[0]).toFixed(1)}%, happened ${(100 * b[2] / b[0]).toFixed(1)}%  (${b[0]})`); });
}
console.log("\n" + JSON.stringify({ windowMin: Number(windowMin), own, area }, (k, v) => (typeof v === "number" ? Number(v.toFixed(4)) : v)));
