// Gate 0, offline: the verdict on the trial's records, then the numbers behind it.
//   node tools/gate0.mjs outcomes.json scores.json [--confirmed keys.json] [--since <unix s>]
//   node tools/gate0.mjs --demo
// outcomes.json and scores.json are what GET /v0/outcomes and GET /v0/scores return, every
// page joined into one list. keys.json lists the attempts the public feed confirms, as
// attemptKey gives them. --since is the moment the score was frozen.
import { readFileSync } from "node:fs";
import { analyse, attemptKey } from "../src/gate0.ts";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args.splice(i, 2)[1];
};
const read = (f) => JSON.parse(readFileSync(f, "utf8"));

let outcomes, notes, confirmed;
let since = flag("--since");
const keys = flag("--confirmed");
if (args.includes("--demo")) {
  ({ outcomes, notes, confirmed } = demo());
  console.log("DEMO: made-up records, not the trial.\n");
} else {
  if (args.length !== 2) {
    console.error("usage: node tools/gate0.mjs outcomes.json scores.json [--confirmed keys.json] [--since <unix s>] | --demo");
    process.exit(2);
  }
  [outcomes, notes] = args.map(read);
  if (keys) confirmed = new Set(read(keys));
}
const r = analyse(outcomes, notes, { confirmed, since: since === undefined ? undefined : Number(since) });

const pct = (x) => (Number.isFinite(x) ? `${(100 * x).toFixed(1)}%` : "n/a");
const num = (x) => (Number.isFinite(x) ? x.toFixed(4) : "n/a");
const arm = (name, a) =>
  `${name.padEnd(22)} ${String(a.attempts).padStart(5)} attempts, ${String(a.users).padStart(3)} users, ${pct(a.okRate).padStart(6)} succeed;` +
  ` Brier score ${num(a.scoreBrier)} vs ${a.baseline} ${num(a.baselineBrier)}, better by ${pct(a.skill)}, lower bound ${num(a.lower)}`;

const said = { pass: "PASS", fail: "FAIL", "too few": "NOT ENOUGH DATA (undecided)" };
// Decision 112: only calls from programs on the new init rule decide; the other readings are information.
console.log(`VERDICT: ${said[r.verdict]}`);
console.log(`  call records by init rule: ${r.rules.first} old, ${r.rules.latest5} new, ${r.rules.unknown} unknown`);
console.log("  for information only, with old- and unknown-rule calls:");
for (const [name, x] of [["as sent", r.readings.asSent], ["uncertain cq counted", r.readings.uncertainCounted]]) {
  console.log(`  ${arm(name, x.gate)}: ${said[x.verdict]}`);
  for (const why of x.reasons) console.log(`    - ${why}`);
}
console.log(`
The test (new-rule calls only, success as recorded):
  ${arm("gate", r.gate)}
  baselines: base rate ${num(r.gate.baseRateBrier)}, decode strength ${num(r.gate.snrBrier)}
  leave-one-out: ${r.leaveOneOut.pass ? "passes" : "fails"} with every single user removed${r.leaveOneOut.worst ? `; worst is without ${r.leaveOneOut.worst.user} (better by ${pct(r.leaveOneOut.worst.skill)}, lower bound ${num(r.leaveOneOut.worst.lower)})` : ""}
  the model gave a score for ${pct(r.coverage)} of counted attempts

Reported beside it:
  ${arm("success = logged only", r.gateLogged)}
  ${arm("hidden scores only", r.hidden)}
  ${arm("shown scores only", r.shown)}
  ${arm("scored on own reports", r.own)}
  ${arm("scored on area only", r.area)}
  ${arm("request carried a dB", r.withDb)}
  ${arm("request carried no dB", r.withoutDb)}
  ${r.confirmed ? arm("feed-confirmed only", r.confirmed) : "feed check: no list of confirmed attempts given"}

By band:
${r.bands.map((b) => `  ${b.band.padEnd(6)} ${String(b.attempts).padStart(5)} attempts, ${pct(b.okRate).padStart(6)} succeed, Brier score ${num(b.scoreBrier)} vs baseline ${num(b.baselineBrier)}`).join("\n") || "  none"}

Records set aside:
  ${r.conflicting} disagreeing with another record of the same call (decision 43)
  ${r.notCounted} not counted (one transmission, answering the user's own CQ, or from a program not on the new init rule)
  ${r.noNote} with no server copy of the score within 180 s before the call
  ${r.noScore} where the server's copy had no score
  ${r.capped} beyond a user's first 100
  ${r.markerCapped} beyond a marker's 100 in a day (counted toward the size, not judged; decision 118)
  ${r.disagree} whose own score or shown flag differs from the server's copy (kept, using the server's)

Callsigns sent from more than 3 places in one day (kept, listed to look at):
${r.manyPlaces.map((m) => `  ${m.call} on ${m.day}: ${m.places} places`).join("\n") || "  none"}

Test B, band changes: ${r.testB.events} events from ${r.testB.users} users, ${pct(r.testB.okRate)} logged a contact, ${pct(r.testB.decodedRate)} decoded${r.testB.thin ? " (too thin to judge: fewer than 300 events or 15 users)" : ""}
${Object.entries(r.testB.rules).map(([rule, x]) => `  ${rule.padEnd(12)} ${x.events} events, ${pct(x.okRate)} contact, ${pct(x.decodedRate)} decoded`).join("\n")}`);

/** A made-up trial: 30 users, a score that knows more than the operator's ears, half of it shown, a quarter resting on area reports, a few band changes. */
function demo() {
  let x = 7;
  // mulberry32: a plain LCG in doubles loses its low bits past 2^53 and repeats.
  const rnd = () => {
    x = (x + 0x6d2b79f5) | 0;
    let t = Math.imul(x ^ (x >>> 15), 1 | x);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const sigmoid = (z) => 1 / (1 + Math.exp(-z));
  const t0 = 1_780_000_000;
  const bands = ["20m", "40m", "17m"];
  const outcomes = [], notes = [], confirmed = new Set();
  let id = 0;
  for (let u = 0; u < 30; u++) {
    const call = `K${u}ABC`;
    for (let i = 0; i < 80 + Math.floor(rnd() * 160); i++) {
      const z = gauss() * 1.5;
      const ok = rnd() < sigmoid(z);
      const t = t0 + i * 900;
      const p = sigmoid(z + gauss() * 0.5);
      const show = rnd() < 0.5;
      const record = {
        v: 1, kind: "call", call, app: "osn-companion/0.2.3", t, band: bands[i % 3], mode: "FT8", me: "EN52", dx: `JA${i}XYZ`,
        snr: Math.max(-30, Math.min(20, Math.round(-12 + 3 * (z + gauss() * 1.5)))), snrAge: 10,
        ntx: rnd() < 0.1 ? 1 : 2 + Math.floor(rnd() * 6), init: rnd() < 0.1 ? "cq" : "me",
        // A few records claim a different score than the server gave.
        p: rnd() < 0.02 ? 0.99 : p, shown: show, ok, logged: ok && rnd() < 0.9,
      };
      id++;
      // One callsign is sent from five places a day.
      outcomes.push({ id, at: t * 1000, from: u === 1 ? `m${u}-${i % 5}` : `m${u}`, record });
      // Now and then the client asked for no copy, so the server has none.
      if (rnd() > 0.03) notes.push({ id, at: (t - 20) * 1000, note: { call, band: record.band, mode: "FT8", scores: [{ call: record.dx, p, show, basis: i % 4 ? "own" : "area" }] } });
      if (rnd() < 0.85) confirmed.add(attemptKey(record));
      // Now and then a second, different record of the same call.
      if (rnd() < 0.01) outcomes.push({ id: ++id, at: t * 1000, from: `m${u}`, record: { ...record, ok: !ok, logged: false } });
    }
    for (let i = 0; i < 8; i++) {
      const decoded = rnd() < 0.6;
      const ok = decoded && rnd() < 0.5;
      const t = t0 + 300_000 + i * 1800;
      const record = {
        v: 1, kind: "qsy", call, app: "osn-companion/0.2.3", t, band: bands[i % 3], mode: "FT8", me: "EN52", dx: `VK${i}XYZ`,
        surface: "needed", rule: rnd() < 0.5 ? "near" : "continent", p: null, shown: null, ok, logged: ok, decoded,
      };
      outcomes.push({ id: ++id, at: t * 1000, from: `m${u}`, record });
    }
  }
  return { outcomes, notes, confirmed };
}
