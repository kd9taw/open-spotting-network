// M3, the live case over and over: for each window of time, fit on everything before it
// and predict it, taking the window before as the guide to the path. Compared with the
// cell-pair median given the same past.
//   node tools/calibrate-ahead.mjs [band=20m] [window minutes=30] [cell=mid|field|square]
import { readFileSync, readdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { cellMedian, fit } from "../src/calibrate.ts";

const [band = "20m", windowMin = "30", cellKind = "mid"] = process.argv.slice(2);
const cell = {
  field: (g) => g.slice(0, 2),
  mid: (g) => g.slice(0, 2) + (g[2] < "5" ? 0 : 1) + (g[3] < "5" ? 0 : 1),
  square: (g) => g.slice(0, 4),
}[cellKind];
const reports = [];
for (const f of readdirSync("data/capture").sort()) {
  for (const line of gunzipSync(readFileSync(`data/capture/${f}`)).toString().split("\n")) {
    const s = JSON.parse(line);
    if (s.band !== band || s.mode !== "FT8") continue;
    if (!/^[A-R]{2}\d{2}/i.test(s.senderGrid) || !/^[A-R]{2}\d{2}/i.test(s.receiverGrid)) continue;
    reports.push({
      sender: s.senderCall, receiver: s.receiverCall,
      senderCell: cell(s.senderGrid.toUpperCase()), receiverCell: cell(s.receiverGrid.toUpperCase()),
      window: Math.floor(s.rxTime / (Number(windowMin) * 60)), snr: s.snrDb,
    });
  }
}
const byWindow = new Map();
for (const r of reports) (byWindow.get(r.window) ?? byWindow.set(r.window, []).get(r.window)).push(r);
// Leave out the first and last windows, which are part-filled, and need two full ones behind.
const windows = [...byWindow.keys()].sort((a, b) => a - b).slice(1, -1);
const rms = (held, predict) => Math.sqrt(held.reduce((a, r) => a + (predict(r) - r.snr) ** 2, 0) / held.length);
const cuts = [];
let sums = [0, 0, 0];
for (const w of windows.slice(2)) {
  const train = reports.filter((r) => r.window < w && r.window >= windows[0]);
  const held = byWindow.get(w);
  const asOf = (predict) => (r) => predict({ ...r, window: w - 1 });
  const m = rms(held, asOf(cellMedian(train))), f = rms(held, asOf(fit(train).predict));
  cuts.push(100 * (1 - (f / m) ** 2));
  sums = [sums[0] + m, sums[1] + f, sums[2] + held.length];
}
if (cuts.length === 0) { console.log(`${band}: not enough windows yet`); process.exit(0); }
cuts.sort((a, b) => a - b);
console.log(`${band.padEnd(4)} ${String(cuts.length).padStart(2)} windows of ${windowMin} min, ${sums[2]} reports predicted: median ${(sums[0] / cuts.length).toFixed(1)} dB, fit ${(sums[1] / cuts.length).toFixed(1)} dB; squared error cut by ${cuts[cuts.length >> 1].toFixed(0)}% (worst ${cuts[0].toFixed(0)}%, best ${cuts.at(-1).toFixed(0)}%)`);
