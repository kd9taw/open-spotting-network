// Fits a score version's contact step offline (decisions 117 and 118), on the owner's
// machine, from an export of call records joined to their kept-copy entries:
//
//   contact = logistic(a + b * logit(h) + c * dB / 10)   where the request carried the dB
//   contact = logistic(a + b * logit(h))                 where it did not
//
// each with its own constant a for basis "area" (the same b and c), as src/intake.ts's
// scoreReply applies them. Prints the version's numbers as POST /v0/versions takes them
// (`params`: {cut, contact, hearsYou, baseline}, src/versions.ts checkParams) in canonical JSON
// (the rules of src/fingerprints.ts) and their SHA-256, the hash the server checks the
// announcement against (paramsHash); or refuses under decision 118's guards. The version's
// number is the announcement's, not part of the numbers or their hash; the fit cut is part
// of both (`cut`, D5, the owner's call of 2026-12-07).
//
//   node tools/fit-version.mjs export.jsonl --cut 2027-01-08T00:00:00Z
//        [--versions 0] [--curves curves.json] [--out params.json] [--force-test]
//   node tools/fit-version.mjs --join outcomes.json scores.json > export.jsonl
//
// THE EXPORT: JSON Lines, one call record a line, as Outcomes stores it, with the kept-copy
// entry it is scored by:
//   {"id": 812, "at": <ms the server stored it>, "from": "<that day's marker>",
//    "record": <the CallOutcome, as GET /v0/outcomes gives it>,
//    "copy": null | {"at": <ms the copy was made>, "version"?: <n>,
//                    "call", "p", "show", "h", "basis", "x"?, "snr"?}}
// `copy` is the called station's entry from the kept copy decisions 31 and 32 match the call
// to (the latest at or before the call, within 180 s, that scored the station; gate0.ts's
// scoreFor), with the copy's time. `version` is the entry's own, a whole number (absent on
// copies kept before versions: version 0). The lines are taken in `id` order whatever the
// file's, so the output does not depend on how the export was paged.
// `copy.snr` is the dB the request carried; `record.snr` the record's. `--join` builds the
// export from what GET /v0/outcomes and GET /v0/scores return, every page joined into one list.
//
// WHAT IS FITTED (decision 118): call records stored before the fit cut (`at` < cut), whose
// copy names one of `--versions` (default version 0 alone), with h and basis; test callsign
// and records that disagree with another of the same call (decision 43) left out; two or
// more transmissions and an `init` that is certain (decision 112: not "cq", from a program
// on the new rule; D4, the owner's call of 2026-12-07), the population Gate 0 grades. Then
// each operator's earliest 100 calls by base callsign, then at most 100 a day from one
// marker (src/gate0.ts's cap and markerCap, the rule the grader and the server apply). The
// dB form is fitted on the calls whose request carried the dB, capped on their own. The
// fit on every `init` as sent (not "cq") is printed beside, for information only.
//
// THE GUARDS (decision 118's bad-fit rule), on each form: at least 300 calls from 15
// operators; the slope b's 2.5th percentile, operators redrawn, above zero; and no one
// operator or marker, left out, moves the chance at h of 10%, 50% or 90% (basis own; the dB
// form at the median dB of its calls) by more than 5 points; and each form's main fit must
// have converged. A failure of the form without the dB: no version, exit 1. A failure of
// the dB form alone: the version uses the form without the dB (decision 118), `contact`
// {own, area} with no `snr` key, and the reasons are printed. `--force-test` prints a
// version anyway, marked "test": true (which the server refuses), for trying the pipeline only.
//
// A FORM (decision 153, from version 1) is not fitted here: `--form` is refused. Its model is
// the frozen test's scikit-learn fit, which no fit in JavaScript gives to the last bit;
// tools/form-version.mjs prints its numbers from the fit's dump and checks them row by row.
// The calls it is fitted on are this tool's `eligible`, capped, and its past-only baseline
// is snrBaseline's on them, rounded to 4 places. Decision 118's guards for a form (the slope
// at the median dB, one operator or marker left out at a low, the median and a high dB,
// decision 224 (b)) are not built.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { canonicalJson, sha256 } from "../src/fingerprints.ts";
import { asSent, attemptKey, base, cap, certain, markerCap, markerDay, noteIndex, scoreFor } from "../src/gate0.ts";
import { CURVES } from "../src/score-curves.ts";
import { fitLogistic } from "../src/workability.ts";

export const MIN_CALLS = 300;
export const MIN_OPERATORS = 15;
const MOVE = 0.05;
const RESAMPLES = 200;
const SEED = 20261204;
/** scoreReply's clamp on h before the logit: fitted the way it is applied. */
const H_MIN = 1e-6;
/** Which `init` a fitted call must have: decision 112's certain one; as sent for information only. */
const INIT = { certain, "as sent": asSent };

const logit = (h) => {
  const c = Math.min(1 - H_MIN, Math.max(H_MIN, h));
  return Math.log(c / (1 - c));
};
const round4 = (x) => Math.round(x * 1e4) / 1e4;
const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
const sigmoid = (z) => 1 / (1 + Math.exp(-z));

/**
 * The p the server gives, written as src/intake.ts's scoreReply works it out, so the two
 * agree to the last bit (the golden test holds them to it).
 */
export function predictP(contact, h0, basis, db) {
  const withDb = db !== null && contact.snr;
  const [a, b, c] = withDb ? contact.snr[basis] : contact[basis];
  const h = Math.min(1 - 1e-6, Math.max(1e-6, h0));
  return 1 / (1 + Math.exp(-(a + b * Math.log(h / (1 - h)) + (withDb ? c * db / 10 : 0))));
}

export const versionHash = (doc) => sha256(canonicalJson(doc));

/** The export, from GET /v0/outcomes and GET /v0/scores: every call record with its matched copy entry. */
export function joinExport(outcomes, notes) {
  const index = noteIndex(notes);
  const atOf = new Map(notes.flatMap((n) => n.note.scores.map((s) => [s, n])));
  return outcomes.filter((o) => o.record.kind === "call").map((o) => {
    const s = scoreFor(index, o.record);
    const n = s && atOf.get(s);
    return { id: o.id, at: o.at, from: o.from, record: o.record, copy: s ? { at: n.at, ...s } : null };
  });
}

/** The calls decision 118 lets a fit use, and what was set aside. */
export function eligible(lines, { cut, versions = [0], init = "certain" }) {
  const counts = INIT[init];
  const dropped = { afterCut: 0, testCall: 0, conflicting: 0, notCounted: 0, noCopy: 0, otherVersion: 0, noH: 0 };
  const held = lines.filter((l) => {
    if (l.record.kind !== "call") return false;
    if (base(l.record.call) === "Q0TEST") return (dropped.testCall++, false);
    if (!(l.at < cut)) return (dropped.afterCut++, false);
    return true;
  });
  const groups = new Map();
  for (const l of held) {
    const k = attemptKey(l.record);
    (groups.get(k) ?? groups.set(k, []).get(k)).push(l);
  }
  const calls = [];
  for (const g of groups.values()) {
    if (new Set(g.map((l) => canonicalJson(l.record))).size > 1) { dropped.conflicting += g.length; continue; }
    const l = g[0];
    const r = l.record;
    if (r.ntx < 2 || !counts(r)) { dropped.notCounted++; continue; }
    if (!l.copy) { dropped.noCopy++; continue; }
    if (!versions.includes(l.copy.version ?? 0)) { dropped.otherVersion++; continue; }
    if (typeof l.copy.h !== "number" || !l.copy.basis) { dropped.noH++; continue; }
    calls.push({
      user: base(r.call), t: r.t, marker: markerDay(l.from, r.t),
      x: logit(l.copy.h), area: +(l.copy.basis === "area"), ok: +r.ok,
      db: typeof l.copy.snr === "number" ? l.copy.snr / 10 : null, snr: r.snr,
    });
  }
  return { calls, dropped };
}

/** Each operator's earliest 100, then at most 100 a day from one marker (decision 118). */
const capped = (calls) => markerCap(cap(calls));

/** fitLogistic's ridge (src/workability.ts), for the convergence check. */
const RIDGE = 1e-3;
/** A main fit whose next Newton step would still move the weights this much has not converged. */
const STILL_MOVING = 1e-6;

/**
 * Weights, their standard errors (the inverse of the information at the fit), and whether
 * fitLogistic converged: it stops after 25 steps whether or not it has, so the size of the
 * Newton step it would take next is worked out here.
 */
function fit(rows, y) {
  const w = fitLogistic(rows, y);
  const d = w.length;
  const info = Array.from({ length: d }, () => new Array(d).fill(0));
  const grad = w.map((x) => -RIDGE * x);
  rows.forEach((r, k) => {
    const x = [1, ...r];
    let z = w[0];
    for (let i = 0; i < r.length; i++) z += w[i + 1] * r[i];
    const p = sigmoid(z), v = p * (1 - p);
    for (let i = 0; i < d; i++) {
      grad[i] += (y[k] - p) * x[i];
      for (let j = 0; j < d; j++) info[i][j] += v * x[i] * x[j];
    }
  });
  const step = invert(info.map((row, i) => row.map((x, j) => x + (i === j ? RIDGE : 0)))).map((row) => row.reduce((s, x, j) => s + x * grad[j], 0));
  const moving = step.reduce((s, x) => s + Math.abs(x), 0);
  const inv = invert(info);
  return { w, se: inv.map((row, i) => Math.sqrt(row[i])), converged: moving < STILL_MOVING };
}

function invert(m) {
  const n = m.length;
  const a = m.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => +(i === j))]);
  for (let c = 0; c < n; c++) {
    let best = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[best][c])) best = r;
    [a[c], a[best]] = [a[best], a[c]];
    const p = a[c][c];
    for (let k = 0; k < 2 * n; k++) a[c][k] /= p;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = a[r][c];
      for (let k = 0; k < 2 * n; k++) a[r][k] -= f * a[c][k];
    }
  }
  return a.map((row) => row.slice(n));
}

function mulberry32(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** One form fitted and guarded. `withDb`: the dB is the third input. */
function fitForm(calls, withDb, label) {
  const rowsOf = (cs) => cs.map((c) => (withDb ? [c.x, c.area, c.db] : [c.x, c.area]));
  const solve = (cs) => fit(rowsOf(cs), cs.map((c) => c.ok));
  const operators = new Set(calls.map((c) => c.user)).size;
  const refused = [];
  const what = withDb ? "calls whose request carried the dB" : "calls";
  if (calls.length < MIN_CALLS || operators < MIN_OPERATORS) refused.push(`${calls.length} ${what}, from ${operators} operators; at least ${MIN_CALLS} from ${MIN_OPERATORS} are needed`);
  if (calls.length === 0) return { refused, stats: { calls: 0, operators: 0 } };

  const { w, se, converged } = solve(calls);
  if (!converged) refused.push(`${label}: the fit did not converge`);
  const [a, b, d, c] = w;
  // The chance at h of 10%, 50%, 90%, basis own; the dB form at the median dB of its calls.
  const dbs = calls.map((x) => x.db).sort((p, q) => p - q);
  const atDb = withDb ? dbs[Math.floor(dbs.length / 2)] : 0;
  const at = (v) => [0.1, 0.5, 0.9].map((h) => sigmoid(v[0] + v[1] * logit(h) + (withDb ? v[3] * atDb : 0)));
  const said = at(w);

  const byUser = new Map();
  for (const x of calls) (byUser.get(x.user) ?? byUser.set(x.user, []).get(x.user)).push(x);
  const users = [...byUser.values()];
  const rnd = mulberry32(SEED);
  const slopes = Array.from({ length: RESAMPLES }, () => solve(users.flatMap(() => users[Math.floor(rnd() * users.length)])).w[1]).sort((p, q) => p - q);
  const slope = { lo: slopes[Math.floor(0.025 * RESAMPLES)], hi: slopes[Math.ceil(0.975 * RESAMPLES) - 1] };
  if (!(slope.lo > 0)) refused.push(`${label}: the slope's 2.5th percentile, operators redrawn, is ${slope.lo.toFixed(3)}, not above zero`);

  let worst = { left: null, move: 0 };
  for (const [kind, key] of [["operator", "user"], ["marker", "marker"]]) {
    // Named by number in order of first call, so that what is printed carries no callsign.
    for (const [k, v] of [...new Set(calls.map((x) => x[key]))].entries()) {
      const rest = calls.filter((x) => x[key] !== v);
      if (rest.length === 0) continue;
      const moved = at(solve(rest).w);
      const move = Math.max(...moved.map((p, i) => Math.abs(p - said[i])));
      if (move > worst.move) worst = { left: `${kind} ${k + 1}`, move };
    }
  }
  if (worst.move > MOVE) refused.push(`${label}: leaving out one ${worst.left.split(" ")[0]} moves the chance at h of 10%, 50% or 90% by ${(100 * worst.move).toFixed(1)} points; at most ${100 * MOVE} are allowed`);

  return {
    refused,
    stats: {
      calls: calls.length, operators, okRate: mean(calls.map((x) => x.ok)),
      own: withDb ? [a, b, c] : [a, b],
      area: withDb ? [a + d, b, c] : [a + d, b],
      se: { a: se[0], b: se[1], d: se[2], ...(withDb && { c: se[3] }) },
      slope, at: { h: [0.1, 0.5, 0.9], db: withDb ? atDb * 10 : null, p: said }, worstLeftOut: worst,
    },
  };
}

/**
 * Decision 15's dB rule as src/gate0.ts's snrRule fits it (Newton, ridge 1, on the record's
 * dB over 10), fixed here as the past-only baseline (decision 118). A record without a dB
 * gets the contact rate of such records, or the overall rate when there are none.
 */
export function snrBaseline(calls) {
  const y = calls.map((c) => c.ok);
  const all = mean(y);
  const nulls = calls.filter((c) => c.snr === null).map((c) => c.ok);
  const none = nulls.length ? mean(nulls) : all;
  const x = calls.flatMap((c) => (c.snr === null ? [] : [c.snr / 10]));
  const yx = calls.filter((c) => c.snr !== null).map((c) => c.ok);
  const RIDGE = 1;
  let a = 0, b = 0;
  if (x.length) {
    for (let it = 0; it < 100; it++) {
      let ga = -RIDGE * a, gb = -RIDGE * b, haa = RIDGE, hab = 0, hbb = RIDGE;
      x.forEach((xi, i) => {
        const p = sigmoid(a + b * xi);
        const w = p * (1 - p);
        ga += yx[i] - p;
        gb += (yx[i] - p) * xi;
        haa += w;
        hab += w * xi;
        hbb += w * xi * xi;
      });
      const det = haa * hbb - hab * hab;
      const da = (hbb * ga - hab * gb) / det, db = (haa * gb - hab * ga) / det;
      a += da;
      b += db;
      if (Math.abs(da) + Math.abs(db) < 1e-10) break;
    }
  } else {
    a = Math.log(all / (1 - all));
  }
  return { rate: all, snr: { a, b, none } };
}

/**
 * The fit cut as typed, in ms, or NaN: src/versions.ts strictIso's rule (that file does not
 * load under plain Node), so 2027-02-30 or T24:00 is refused here rather than moved on and
 * announced. tools/fit-version.test.ts holds the two together.
 */
export function cutOf(text) {
  if (typeof text !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(text)) return NaN;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) return NaN;
  const back = new Date(ms).toISOString();
  return back === text || back.replace(".000Z", "Z") === text ? ms : NaN;
}

/**
 * The fit, its guards and the version's numbers (`doc`, the `params` of POST /v0/versions).
 * `refused` stops the version: `doc` and `hash` are null, unless `forceTest`, which marks
 * the numbers "test": true. `dbNotUsed`: why the dB form was left out, the version then
 * using the form without it.
 */

export async function fitVersion(lines, { cut, versions = [0], curves = CURVES, forceTest = false, init = "certain" }) {
  if (!Number.isFinite(cut)) throw new Error("a fit cut is needed");
  if (!versions.every(Number.isInteger)) throw new Error("versions are whole numbers");
  if (!Object.hasOwn(INIT, init)) throw new Error(`init: "certain" or "as sent", not ${JSON.stringify(init)}`);
  const { calls, dropped } = eligible([...lines].sort((p, q) => p.id - q.id), { cut, versions, init });
  const all = capped(calls);
  const heard = capped(calls.filter((c) => c.db !== null));
  dropped.capped = calls.length - all.length;
  const plain = fitForm(all, false, "without the dB");
  const withDb = fitForm(heard, true, "with the dB");
  const refused = plain.refused;
  const dbNotUsed = withDb.refused;
  const stats = { withoutDb: plain.stats, withDb: withDb.stats, dropped };
  if ((refused.length && !forceTest) || !all.length) return { refused: refused.length ? refused : ["no calls to fit"], dbNotUsed, stats, doc: null, canonical: null, hash: null };

  const bl = snrBaseline(all);
  const doc = {
    contact: {
      own: plain.stats.own.map(round4), area: plain.stats.area.map(round4),
      // Left out, not null, when unused: the server's parseContact refuses `snr: null`.
      ...(!dbNotUsed.length && { snr: { own: withDb.stats.own.map(round4), area: withDb.stats.area.map(round4) } }),
    },
    hearsYou: curves,
    baseline: { rate: round4(bl.rate), snr: { a: round4(bl.snr.a), b: round4(bl.snr.b), none: round4(bl.snr.none) } },
    // Under the hash (D5): which calls the past-only baseline and the step were fitted on.
    cut: new Date(cut).toISOString().replace(".000Z", "Z"),
    ...(forceTest && { test: true }),
  };
  const canonical = canonicalJson(doc);
  return { refused, dbNotUsed, stats, doc, canonical, hash: await sha256(canonical) };
}

// An async function, not a top-level await: see the comment on grade-version.mjs's command line.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) (async () => {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i < 0 ? undefined : args.splice(i, 2)[1];
  };
  const flag = (name) => {
    const i = args.indexOf(name);
    return i >= 0 && args.splice(i, 1).length > 0;
  };
  if (flag("--join")) {
    const [o, s] = args.map((f) => JSON.parse(readFileSync(f, "utf8")));
    if (!o || !s) {
      console.error("usage: node tools/fit-version.mjs --join outcomes.json scores.json > export.jsonl");
      process.exit(2);
    }
    for (const l of joinExport(o, s)) console.log(JSON.stringify(l));
    process.exit(0);
  }
  const cutText = opt("--cut"), versions = (opt("--versions") ?? "0").split(",").map(Number), curvesFile = opt("--curves"), out = opt("--out");
  const forceTest = flag("--force-test");
  if (flag("--form")) {
    console.error("--form: this tool fits today's contact step only, not a form (decision 153).\nA form's numbers come from the frozen test's Python fit: tools/form-version.mjs prints them from its dump and checks them.");
    process.exit(2);
  }
  const cut = cutOf(cutText);
  if (cutText !== undefined && !Number.isFinite(cut)) {
    console.error(`--cut ${JSON.stringify(cutText)}: not a real time written as 2027-01-08T00:00:00Z (the server refuses any other, and would take a moved-on one)`);
    process.exit(2);
  }
  if (args.length !== 1 || !Number.isFinite(cut) || !versions.every(Number.isInteger)) {
    console.error("usage: node tools/fit-version.mjs export.jsonl --cut <ISO time> [--versions 0[,1...]] [--curves curves.json] [--out params.json] [--force-test]");
    process.exit(2);
  }
  const lines = readFileSync(args[0], "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const curves = curvesFile ? JSON.parse(readFileSync(curvesFile, "utf8")) : CURVES;
  const r = await fitVersion(lines, { cut, versions, curves, forceTest });
  // D4: every init as sent, beside the certain fit, for information only.
  const sent = await fitVersion(lines, { cut, versions, curves, forceTest: true, init: "as sent" });
  const n = (x) => (Number.isFinite(x) ? x.toFixed(4) : "n/a");
  for (const [name, s] of [["without the dB", r.stats.withoutDb], ["with the dB", r.stats.withDb], ["for information only, init as sent, without the dB", sent.stats.withoutDb], ["for information only, init as sent, with the dB", sent.stats.withDb]]) {
    if (!s.calls) { console.log(`${name}: no calls`); continue; }
    const terms = s.se.c === undefined ? ["a", "b", "d"] : ["a", "b", "d", "c"];
    const w = [s.own[0], s.own[1], s.area[0] - s.own[0], s.own[2]];
    console.log(`${name}: ${s.calls} calls from ${s.operators} operators, ${(100 * s.okRate).toFixed(1)}% contacts`);
    console.log(`  ${terms.map((t, i) => `${t} = ${n(w[i])} (se ${n(s.se[t])})`).join(", ")}   (d: area's constant minus own's)`);
    console.log(`  slope 95%: ${n(s.slope.lo)} to ${n(s.slope.hi)} (operators redrawn); chance at h 10/50/90%${s.at.db === null ? "" : ` and ${s.at.db} dB`}: ${s.at.p.map((p) => `${(100 * p).toFixed(1)}%`).join(", ")}; largest move with one left out: ${(100 * s.worstLeftOut.move).toFixed(1)} points (${s.worstLeftOut.left})`);
  }
  console.log(`set aside: ${Object.entries(r.stats.dropped).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  if (r.dbNotUsed.length) console.log(`\ndB term not used, the version takes the form without it:\n${r.dbNotUsed.map((x) => `  ${x}`).join("\n")}`);
  if (r.refused.length) console.log(`\nREFUSED:\n${r.refused.map((x) => `  ${x}`).join("\n")}`);
  if (!r.doc) process.exit(1);
  if (r.doc.test) console.log("\nTEST ONLY (--force-test): not a version to announce; the server refuses it.");
  if (out) writeFileSync(out, `${r.canonical}\n`);
  console.log(`\nparams: ${r.canonical}\nsha256 ${r.hash}`);
})();
