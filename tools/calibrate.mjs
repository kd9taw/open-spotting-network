// M3, offline: does the calibration predict held-out SNR better than the cell-pair median?
//   node tools/calibrate.mjs [band=20m] [cell=mid|field|square] [window minutes=30]
// Reads data/capture/ (see tools/fetch-capture.mjs). Two ways of holding out:
//   reports: a random fifth of reports. Other reports of the same two stations stay in.
//   pairs:   every report of a fifth of sender-receiver pairs. This is the case that
//            matters for workability, where the user and the target have no reports.
//   next:    the last window of the data. Both methods must predict it from what came
//            before, taking the window before it as their guide to the path. This is
//            the live case.
import { readFileSync, readdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { cellMedian, fit } from "../src/calibrate.ts";

const [band = "20m", cellKind = "mid", windowMin = "30"] = process.argv.slice(2);
const cell = {
  field: (g) => g.slice(0, 2),
  // A field cut four ways: 10 degrees of longitude by 5 of latitude.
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
      window: Math.floor(s.rxTime / (Number(windowMin) * 60)), snr: s.snrDb, t: s.rxTime,
    });
  }
}
const hours = (Math.max(...reports.map((r) => r.t).slice(-1), reports.at(-1).t) - reports[0].t) / 3600;
console.log(`${band} FT8, ${cellKind} cells, ${windowMin}-minute windows: ${reports.length} reports over ${hours.toFixed(1)} h`);

const hash = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; };
const lastWindow = reports.at(-1).window - 1; // the final window may be part-filled; hold out the one before
const live = reports.filter((r) => r.window <= lastWindow);
const splits = {
  reports: (r, k) => hash(`${r.sender}|${r.receiver}|${r.t}|${k}`) % 5 === 0,
  pairs: (r) => hash(`${r.sender}|${r.receiver}`) % 5 === 0,
};
const score = (held, predict) => {
  let sq = 0, abs = 0;
  for (const r of held) { const e = predict(r) - r.snr; sq += e * e; abs += Math.abs(e); }
  return { rmse: Math.sqrt(sq / held.length), mae: abs / held.length };
};
splits.next = (r) => r.window === lastWindow;
for (const [name, isHeld] of Object.entries(splits)) {
  const train = [], held = [];
  (name === "next" ? live : reports).forEach((r, k) => (isHeld(r, k) ? held : train).push(r));
  const median = cellMedian(train);
  const rows = { "cell-pair median": median, "fit, same loss both ways": fit(train).predict, "fit, each direction apart": fit(train, { directed: true }).predict };
  if (name === "next") for (const [label, predict] of Object.entries(rows)) rows[label] = (r) => predict({ ...r, window: lastWindow - 1 });
  const base = score(held, rows["cell-pair median"]);
  console.log(`\nheld out by ${name}: ${held.length} of ${reports.length}`);
  for (const [label, predict] of Object.entries(rows)) {
    const s = score(held, predict);
    console.log(`  ${label.padEnd(26)} RMS ${s.rmse.toFixed(2)} dB  mean abs ${s.mae.toFixed(2)} dB  ${label.startsWith("fit") ? `${(100 * (1 - (s.rmse / base.rmse) ** 2)).toFixed(0)}% less squared error` : ""}`);
  }
}
