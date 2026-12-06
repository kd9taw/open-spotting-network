// Phase A's end: the step from h (the server's chance that the station would decode the
// operator) to "contact made", fitted on the hidden-score calls, for the owner to freeze.
//   node tools/fit-contact.mjs outcomes.json scores.json
//   node tools/fit-contact.mjs --demo
// outcomes.json and scores.json are what GET /v0/outcomes and GET /v0/scores return, every
// page joined into one list. The last line printed is the frozen curve, as JSON.
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

// src/contact.ts imports values from other src files without an extension, as the Worker
// build expects. Plain Node does not resolve those, so this adds ".ts" when one is missing.
registerHooks({
  resolve(spec, ctx, next) {
    try {
      return next(spec, ctx);
    } catch (e) {
      if (e?.code === "ERR_MODULE_NOT_FOUND" && spec.startsWith(".")) return next(`${spec}.ts`, ctx);
      throw e;
    }
  },
});
const { fitContact } = await import("../src/contact.ts");

const args = process.argv.slice(2);
const TRUE = { own: [-0.8, 1.0], area: [-1.4, 1.0] };
let outcomes, notes;
if (args.includes("--demo")) {
  ({ outcomes, notes } = demo());
  console.log(`DEMO: made-up calls, not the trial. The true curve: own [${TRUE.own}], area [${TRUE.area}].\n`);
} else {
  if (args.length !== 2) {
    console.error("usage: node tools/fit-contact.mjs outcomes.json scores.json | --demo");
    process.exit(2);
  }
  [outcomes, notes] = args.map((f) => JSON.parse(readFileSync(f, "utf8")));
}
const r = fitContact(outcomes, notes);

const pct = (x) => (Number.isFinite(x) ? `${(100 * x).toFixed(1)}%` : "n/a");
const num = (x) => (Number.isFinite(x) ? x.toFixed(3) : "n/a");
const curve = ([a, b]) => `contact = logistic(${num(a)} + ${num(b)} * logit(h))`;
const at = ([a, b], h) => pct(1 / (1 + Math.exp(-(a + b * Math.log(h / (1 - h))))));
const verdict =
  !(r.slope.lo > 0 || r.slope.hi < 0)
    ? "The slope's interval includes zero: being heard does not predict contacts in this data. Phase B should not start on this curve."
    : r.slope.hi < 0
      ? "The slope is below zero: in this data, being heard predicts FEWER contacts. Something is wrong; Phase B should not start."
      : "The slope is above zero with 95% confidence: being heard predicts contacts.";

console.log(`${r.calls} calls from ${r.users} users (${r.areaCalls} scored on area reports only); ${pct(r.okRate)} made a contact.

The curve to freeze:
  own reports   ${curve(r.own)}
  area only     ${curve(r.area)}
  for h of 10%, 50%, 90%: own ${[0.1, 0.5, 0.9].map((h) => at(r.own, h)).join(", ")}; area ${[0.1, 0.5, 0.9].map((h) => at(r.area, h)).join(", ")}
  one curve for both: ${curve(r.pooled)}

How sure: the slope b is ${num(r.own[1])}, 95% interval ${num(r.slope.lo)} to ${num(r.slope.hi)} (resampling users).
  ${verdict}

Brier score, on the calls it was fitted to (lower is better): the curve ${num(r.brier.fit)}, one curve for both ${num(r.brier.pooled)}, the plain contact rate ${num(r.brier.rate)}.

With the operator's dB (decision 117), on the ${r.snr.calls} calls whose score request carried one:
  own reports   contact = logistic(${num(r.snr.own[0])} + ${num(r.snr.own[1])} * logit(h) + ${num(r.snr.own[2])} * dB / 10)
  area only     contact = logistic(${num(r.snr.area[0])} + ${num(r.snr.area[1])} * logit(h) + ${num(r.snr.area[2])} * dB / 10)
  Brier score on those calls: with the dB ${num(r.snr.brier.fit)}, the curve above without it ${num(r.snr.brier.withoutDb)}.

Said against happened:
${r.table.map((b) => `  ${pct(b.from).padStart(6)} to ${pct(b.from + 0.1).padStart(6)}  ${String(b.calls).padStart(5)} calls, said ${pct(b.said).padStart(6)}, happened ${pct(b.happened).padStart(6)}`).join("\n")}

Calls set aside:
  ${r.dropped.conflicting} disagreeing with another record of the same call (decision 43)
  ${r.dropped.notCounted} not counted (one transmission, or answering the user's own CQ)
  ${r.dropped.noNote} with no server copy of the score within 180 s before the call
  ${r.dropped.noH} where the server's copy had no h
  ${r.dropped.noBasis} where the server's copy had h but no basis
  ${r.dropped.capped} beyond a user's first 100

Frozen curve:`);
// The dB curve goes in only when some request carried a dB; calls without one keep own and area.
console.log(JSON.stringify({ v: 1, own: r.own, area: r.area, ...(r.snr.calls > 0 && { snr: { own: r.snr.own, area: r.snr.area } }), fittedAt: Math.floor(Date.now() / 1000), calls: r.calls }));

/** 40 users calling with every score hidden; contact follows TRUE in logit(h). A few copies are missing or have no h. */
function demo() {
  let x = 7;
  const rnd = () => {
    x = (x + 0x6d2b79f5) | 0;
    let t = Math.imul(x ^ (x >>> 15), 1 | x);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const sigmoid = (z) => 1 / (1 + Math.exp(-z));
  const t0 = 1_780_000_000;
  const outcomes = [], notes = [];
  let id = 0;
  for (let u = 0; u < 40; u++) {
    const call = `K${u}ABC`;
    for (let i = 0; i < 30 + Math.floor(rnd() * 60); i++) {
      const z = gauss() * 1.5;
      const h = sigmoid(z);
      const basis = rnd() < 0.3 ? "area" : "own";
      const [a, b] = TRUE[basis];
      const ok = rnd() < sigmoid(a + b * z);
      const t = t0 + i * 900;
      const record = {
        v: 1, kind: "call", call, app: "demo", t, band: "20m", mode: "FT8", me: "EN52", dx: `JA${i}XYZ`,
        snr: -10, snrAge: 10, ntx: 3, init: "me", p: null, shown: false, ok, logged: ok,
      };
      outcomes.push({ id: ++id, at: t * 1000, from: `m${u}`, record });
      if (rnd() < 0.03) continue;
      const noH = rnd() < 0.02;
      notes.push({ id, at: (t - 20) * 1000, note: { call, band: "20m", mode: "FT8", scores: [{ call: record.dx, p: null, show: false, h: noH ? null : h, basis: noH ? null : basis }] } });
    }
  }
  return { outcomes, notes };
}
