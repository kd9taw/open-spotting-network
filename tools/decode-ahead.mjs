// M3, the step from strength to a chance: will this receiver decode this sender in the
// next window, given that both are active on the band? Every prediction uses only what
// was known before the window. The feed reports decodes only, so the "no" cases are
// built here: pairs of an active sender and an active receiver with no report between
// them. Pairs are sampled, since there are millions.
//   node tools/decode-ahead.mjs [band=20m] [window minutes=30] [pairs per window=200000]
// Compared, by Brier score (lower is better):
//   rate      the share of all pairs that decoded in the window before
//   path      the share of pairs between those two cells that decoded in the window before
//   strength  a curve on the model's predicted SNR alone
//   both      a curve on predicted SNR and the path's share together
//   stations  the same as both, plus each station's own record in the window before: the
//             share of active receivers that decoded this sender, and the share of
//             active senders this receiver decoded
//   records   stations without the predicted SNR: only what one window of reports shows
//   +pair     the same as stations, plus whether this very pair decoded in the window before
import { readFileSync, readdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fit } from "../src/calibrate.ts";
import { chance, fitLogistic } from "../src/workability.ts";

const [band = "20m", windowMin = "30", perWindow = "200000"] = process.argv.slice(2);
const cell = (g) => g.slice(0, 2) + (g[2] < "5" ? 0 : 1) + (g[3] < "5" ? 0 : 1);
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

// What each window holds: who was active, which pairs decoded, and how open each path was.
const PRIOR = 20;
function describe(rows) {
  const senders = new Map(), receivers = new Map(), pairs = new Set();
  for (const r of rows) {
    senders.set(r.sender, r.senderCell);
    receivers.set(r.receiver, r.receiverCell);
    pairs.add(`${r.sender}|${r.receiver}`);
  }
  const count = (m) => { const c = new Map(); for (const v of m.values()) c.set(v, (c.get(v) ?? 0) + 1); return c; };
  const nS = count(senders), nR = count(receivers), heard = new Map();
  for (const p of pairs) {
    const [s, r] = p.split("|"), k = `${senders.get(s)}>${receivers.get(r)}`;
    heard.set(k, (heard.get(k) ?? 0) + 1);
  }
  const reach = new Map(), haul = new Map();
  for (const p of pairs) {
    const [s, r] = p.split("|");
    reach.set(s, (reach.get(s) ?? 0) + 1);
    haul.set(r, (haul.get(r) ?? 0) + 1);
  }
  const rate = pairs.size / (senders.size * receivers.size);
  // Pulled towards the overall rate, as if every path also had PRIOR pairs behaving averagely.
  const path = (a, b) => ((heard.get(`${a}>${b}`) ?? 0) + PRIOR * rate) / ((nS.get(a) ?? 0) * (nR.get(b) ?? 0) + PRIOR);
  // A station's own record, pulled towards the overall rate the same way. A station not
  // active in this window has no record and gets the overall rate.
  const heardBy = (sender) => ((reach.get(sender) ?? 0) + PRIOR * rate) / ((reach.has(sender) ? receivers.size : 0) + PRIOR);
  const hears = (receiver) => ((haul.get(receiver) ?? 0) + PRIOR * rate) / ((haul.has(receiver) ? senders.size : 0) + PRIOR);
  return { senders: [...senders], receivers: [...receivers], pairs, rate, path, heardBy, hears };
}
const byWindow = new Map();
for (const r of reports) (byWindow.get(r.window) ?? byWindow.set(r.window, []).get(r.window)).push(r);
const windows = [...byWindow.keys()].sort((a, b) => a - b).slice(1, -1);
const seen = new Map(windows.map((w) => [w, describe(byWindow.get(w))]));

let seed = 12345;
const rand = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
const logit = (p) => Math.log(p / (1 - p));

const models = ["rate", "path", "strength", "both", "stations", "records", "+pair"];
const total = Object.fromEntries(models.map((m) => [m, 0]));
const bins = Array.from({ length: 10 }, () => [0, 0, 0]);
let curves, counted = 0, yes = 0, lastCurve;
for (const w of windows.slice(2)) {
  const now = seen.get(w), before = seen.get(w - 1);
  if (!before) continue;
  const model = fit(reports.filter((r) => r.window < w && r.window >= windows[0]));
  const rows = [], outcomes = [];
  for (let i = 0; i < Number(perWindow); i++) {
    const [sender, senderCell] = now.senders[Math.floor(rand() * now.senders.length)];
    const [receiver, receiverCell] = now.receivers[Math.floor(rand() * now.receivers.length)];
    if (sender === receiver) continue;
    const snr = model.predict({ sender, receiver, senderCell, receiverCell, window: w - 1 });
    const open = before.path(senderCell, receiverCell);
    rows.push([snr / 10, logit(open), logit(before.heardBy(sender)), logit(before.hears(receiver)), before.pairs.has(`${sender}|${receiver}`) ? 1 : 0, open]);
    outcomes.push(now.pairs.has(`${sender}|${receiver}`) ? 1 : 0);
  }
  if (curves) {
    rows.forEach((x, k) => {
      const y = outcomes[k];
      const p = {
        rate: before.rate, path: x[5],
        strength: chance(curves.strength, [x[0]]), both: chance(curves.both, x.slice(0, 2)),
        stations: chance(curves.stations, x.slice(0, 4)), records: chance(curves.records, x.slice(1, 4)), "+pair": chance(curves.pair, x.slice(0, 5)),
      };
      for (const m of models) total[m] += (p[m] - y) ** 2;
      const b = bins[Math.min(9, Math.floor(p.stations * 10))];
      b[0]++; b[1] += p.stations; b[2] += y;
      counted++; yes += y;
    });
  }
  // The curves for the next window are drawn from this one.
  curves = {
    strength: fitLogistic(rows.map((x) => [x[0]]), outcomes),
    both: fitLogistic(rows.map((x) => x.slice(0, 2)), outcomes),
    stations: fitLogistic(rows.map((x) => x.slice(0, 4)), outcomes),
    records: fitLogistic(rows.map((x) => x.slice(1, 4)), outcomes),
    pair: fitLogistic(rows.map((x) => x.slice(0, 5)), outcomes),
  };
  lastCurve = curves.stations;
}
if (!counted) { console.log(`${band}: not enough windows yet`); process.exit(0); }
console.log(`${band}: ${counted} sampled pairs over ${windows.length - 3} windows of ${windowMin} min; ${(100 * yes / counted).toFixed(2)}% decoded`);
const base = total.rate / counted;
for (const m of models) console.log(`  ${m.padEnd(9)} Brier ${(total[m] / counted).toFixed(5)}   ${(100 * (1 - total[m] / counted / base)).toFixed(1).padStart(5)}% better than rate`);
console.log(`  "stations" against what happened (said -> happened, pairs):`);
bins.forEach((b, i) => { if (b[0]) console.log(`    ${i * 10}-${i * 10 + 10}%: said ${(100 * b[1] / b[0]).toFixed(1)}%, happened ${(100 * b[2] / b[0]).toFixed(1)}%, ${b[0]}`); });
console.log(`  last "stations" curve: ${lastCurve.map((v) => v.toFixed(2)).join(", ")} (constant; per 10 dB of predicted SNR; then per unit of log-odds of the path, of the sender's record, of the receiver's record)`);
