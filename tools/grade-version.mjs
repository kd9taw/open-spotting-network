// Grades a version at its read (decision 118): the score's Brier against decision 15's two
// rules (the contact rate, and the rate given the record's dB), each picked the better on
// the graded calls and worked out two ways: today's (each operator's numbers fitted on every
// other operator's graded calls) and from the past only (the numbers fixed in the version's
// params at its fit cut, tools/fit-version.mjs). The edge must be 6% or more against each,
// with the one-sided 95% lower bound of the mean per-operator Brier gain above zero under
// both bootstraps, operators redrawn and whole UTC days redrawn (the stricter deciding); a
// score for 80% of calls; and, with any one operator's calls taken out, both lower bounds
// still above zero against each baseline (decision 29 as the owner separated it on
// 2026-12-07: the 6% bar is judged once, on every operator). Decision 13's size is tested
// on the count before the marker cap, as the server's read is, and the calls left after the
// cap are graded, however many (D2, the owner's call of 2026-12-07); both counts are
// printed. Seeded, so a rerun prints the same.
//
//   node tools/grade-version.mjs <read.json> <params.json> --outcomes outcomes.json
//        --scores scores.json --versions versions.json [--chain fingerprints/v0.jsonl]
//        [--graded graded.txt] [--seed 20261204] [--resamples 2000]
//
// THE READ'S WINDOW AND HASH come from versions.json, GET /v0/versions as saved: the read is
// refused unless it runs from the version's start to its read, the version is not
// withdrawn, and the params' SHA-256 is the announced hash.
//
// THE READ'S MIDNIGHT is the first whose count line in the chain meets decision 151's size (at
// least 14 full UTC days since the start, 3,000 counted calls from 150 operators), so that no
// one chooses when counting stops: tools/midnight-lines.mjs. Every such midnight is counted again
// from the export, as the server's checkReads counts, and the verdict stops only at a line that
// cannot be right (checkMidnights): a removal or an undo since a midnight changes what the export
// holds of it, but not its line. A line that hides both counts, fewer
// than 5 operators counted, is held to that alone: its calls cannot be checked.
// Each line is printed beside that count, with what of it rests on
// removed rows, and those committed late are listed; neither stops the verdict.
// Pull the export right after POST /v0/versions/read all the same, before any removal: a row removed
// in between, its line not yet in the read, makes the read refused.
//
// WHAT IS GRADED comes from the owner's private export, not from the read: a read holds
// every call record of the version, counted or not, and no published field tells them
// apart. outcomes.json and scores.json are what GET /v0/outcomes and GET /v0/scores return,
// every page joined into one list (as tools/gate0.mjs and fit-version's --join take them):
//   outcomes.json: [{"id", "at": <ms stored>, "from": "<that day's marker>", "record": <CallOutcome>}, ...]
//   scores.json:   [{"id", "at": <ms the copy was made>, "note": <ScoreNote, each entry naming its version>}, ...]
// The calls are those the server's read counts (src/outcomes.ts checkReads and countVersion):
// call records stored, and made, from the start (`from`; D1, the owner's call of 2026-12-07)
// and before the read's midnight (`to`), counted by src/gate0.ts's own countCalls with the
// version (decisions 16, 20, 43, 112, 116: each operator's earliest 100 scored calls,
// coverage over every call before that cap); then at most 100 a UTC day from one marker
// (decision 118; countCalls' `graded`, the rule the server's analysis and fit-version apply).
// Each graded copy's p must come out again, bit for bit, from its h, basis and dB under
// the params (predictP): any that does not stops the verdict. Under a version with a form in
// place of the contact step (decision 153), from the inputs kept beside the copy under the
// form, by the server's own rule (src/score-form.ts noScore and formP on src/score-inputs.ts
// inputsOf), which gives p to the form's `digits` places (6, decision 226 (a)): the copy's p
// must be those digits, and a copy with a p where the rule gives none stops it too, as does a
// copy of the version with no p where the rule gives one. The rule's no-p reasons include the
// history's when the form's `needsHistory` says so (decision 226 (c)); such a copy counts as
// unscored (decision 227 (a)). The
// baselines, the bar and the readings with one operator out are the same for either: they
// look at the graded calls' p and records, not at how p was worked out.
//
// THE READ is then checked against the export, row for row: every row of the version that
// a record of the export makes (src/outcomes.ts chainHours, in the hour the record was
// stored), and every graded call, must be in the read, and the read must hold no other row
// of the version; the read's operator numbers must stand one to one for base callsigns.
// Each row's `blind` is worked out again from the export (the record whole, its copy entry
// and its address marker) under the hour's blind salt, which the owner's read carries in
// `owner_only` (D3), so the export's private fields (init, app, ntx, the marker, the exact
// time...) are bound to the chain as well. The salts are never published: publish the copy
// tools/verify-read.mjs --publish writes.
// Operators are printed by those numbers only. `--graded` writes the SHA-256 of each graded
// row, so that anyone can redo the Brier from the published read.
//
// read.json is the owner's read as POST /v0/versions/read gives it (tools/verify-read.mjs's
// read file with `owner_only`); with --chain it is checked first, and a read that fails the
// check is not graded. Without --chain nothing printed is a verdict.
// params.json is what fit-version printed (and the version's announcement carries).
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { canonicalJson, hourName, publicPart } from "../src/fingerprints.ts";
import { CAP, attemptKey, base, countCalls, noteIndex, scoreFor } from "../src/gate0.ts";
import { predictP } from "./fit-version.mjs";
import { FLOOR, SIZE, midnightLines, changesSaid, countSaid, countsSaid } from "./midnight-lines.mjs";

export { SIZE };

export const BAR = 0.06;
const MIN_COVERAGE = 0.8;
const SEED = 20261204;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
const sigmoid = (z) => 1 / (1 + Math.exp(-z));
const pct = (x) => `${(100 * x).toFixed(1)}%`;

function mulberry32(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/**
 * Today's baselines on `rows` without one operator's calls, or two: the contact rate, and
 * src/gate0.ts's snrRule (Newton with ridge 1 on dB / 10; no dB gets the rate of such
 * calls). Each comes out to the last bit as fitting the calls left from cold would give it:
 * the rates are whole counts (y is 0 or 1) less the operators', exact; Newton's sums run
 * over the same calls in the same order, each term worked out once a step for each dB and
 * outcome rather than once for each call; and a pair's fit is kept, since leaving out X
 * then Y leaves the same calls as Y then X. fits(x) leaves out x, fits(x, y) both.
 */
function todayFits(rows) {
  const ix = new Map();
  for (const r of rows) if (!ix.has(r.op)) ix.set(r.op, ix.size);
  const N = ix.size;
  const count = new Float64Array(N), ones = new Float64Array(N), nulls = new Float64Array(N), nullOnes = new Float64Array(N);
  let total = 0, totalOnes = 0, totalNulls = 0, totalNullOnes = 0;
  // The calls with a dB, in order: whose they are and their kind (the dB and the outcome).
  const kinds = new Map(), X = [], Y = [], heardOp = [], heardKind = [];
  for (const r of rows) {
    const o = ix.get(r.op);
    count[o]++; ones[o] += r.y; total++; totalOnes += r.y;
    if (r.db === null) { nulls[o]++; nullOnes[o] += r.y; totalNulls++; totalNullOnes += r.y; continue; }
    // Object.is tells 0 from -0, which a Map key does not.
    const key = `${Object.is(r.db, -0) ? "-0" : r.db} ${r.y}`;
    if (!kinds.has(key)) { kinds.set(key, X.length); X.push(r.db / 10); Y.push(r.y); }
    heardOp.push(o); heardKind.push(kinds.get(key));
  }
  const K = X.length, H = heardOp.length;
  const ops = Int32Array.from(heardOp), kind = Int32Array.from(heardKind);
  const tGa = new Float64Array(K), tGb = new Float64Array(K), tW = new Float64Array(K), tWx = new Float64Array(K), tWxx = new Float64Array(K);
  const RIDGE = 1;
  /** snrRule's Newton on the calls with a dB, `o1` and `o2` left out (-1: none). */
  const newton = (o1, o2) => {
    let a = 0, b = 0;
    for (let it = 0; it < 100; it++) {
      for (let k = 0; k < K; k++) {
        const xi = X[k], p = sigmoid(a + b * xi), w = p * (1 - p);
        tGa[k] = Y[k] - p;
        tGb[k] = (Y[k] - p) * xi;
        tW[k] = w;
        tWx[k] = w * xi;
        tWxx[k] = w * xi * xi;
      }
      let ga = -RIDGE * a, gb = -RIDGE * b, haa = RIDGE, hab = 0, hbb = RIDGE;
      for (let j = 0; j < H; j++) {
        const o = ops[j];
        if (o === o1 || o === o2) continue;
        const k = kind[j];
        ga += tGa[k];
        gb += tGb[k];
        haa += tW[k];
        hab += tWx[k];
        hbb += tWxx[k];
      }
      const det = haa * hbb - hab * hab;
      const da = (hbb * ga - hab * gb) / det, db = (haa * gb - hab * ga) / det;
      a += da;
      b += db;
      if (Math.abs(da) + Math.abs(db) < 1e-10) break;
    }
    return [a, b];
  };
  // A pair's fit, by the pair (lo, hi) at hi * (hi - 1) / 2 + lo.
  let pairA, pairB, pairDone;
  const fit = (o1, o2) => {
    const at = (arr, t) => t - (o1 < 0 ? 0 : arr[o1]) - (o2 < 0 ? 0 : arr[o2]);
    const n = at(count, total), all = at(ones, totalOnes) / n;
    const nn = at(nulls, totalNulls), none = nn ? at(nullOnes, totalNullOnes) / nn : all;
    if (n - nn === 0) return { r0: all, rule: () => all };
    let ab;
    if (o2 < 0) ab = newton(o1, o2);
    else {
      if (!pairDone) [pairA, pairB, pairDone] = [new Float64Array((N * (N - 1)) / 2), new Float64Array((N * (N - 1)) / 2), new Uint8Array((N * (N - 1)) / 2)];
      const [lo, hi] = o1 < o2 ? [o1, o2] : [o2, o1], key = (hi * (hi - 1)) / 2 + lo;
      if (!pairDone[key]) [pairA[key], pairB[key], pairDone[key]] = [...newton(o1, o2), 1];
      ab = [pairA[key], pairB[key]];
    }
    const [a, b] = ab;
    return { r0: all, rule: (db) => (db === null ? none : sigmoid(a + (b * db) / 10)) };
  };
  return (x, y) => fit(ix.get(x), y === undefined ? -1 : ix.get(y));
}

/**
 * The server's rule for a form's p (src/score-form.ts formP and noScore, src/score-inputs.ts
 * inputsOf), built as tools/form-version.mjs builds it: plain Node does not run those files as
 * they are. Loaded only for a form, when asked, never as this module loads (the grading worker
 * loads it: see the command line's comment).
 */
let formRule;
export async function loadFormRule() {
  if (!formRule) {
    const { build } = await import("esbuild");
    const built = await build({
      stdin: { contents: `export { formP, noScore } from "./score-form";\nexport { inputsOf } from "./score-inputs";`, resolveDir: fileURLToPath(new URL("../src", import.meta.url)) },
      bundle: true, write: false, format: "esm", target: "es2022", logLevel: "silent",
    });
    formRule = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].contents).toString("base64")}`);
  }
  return formRule;
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const push = (m, k, v) => (m.get(k) ?? m.set(k, []).get(k)).push(v);
/** What the export and the read must agree on for a row: the hour it was stored in, its blind and its public part, the operator's number aside. */
const rowKey = (storedHour, blind, { op: _op, ...pub }) => `${storedHour} ${blind} ${canonicalJson(pub)}`;
/** src/fingerprints.ts's blind, synchronously: the record, its copy entry and its marker, under the hour's blind salt. */
const blindOf = (salt, record, copy, marker) => sha256(`${salt}\n${canonicalJson({ record, copy, marker })}`);

/**
 * The read against the version as GET /v0/versions lists it (`versions`): its hours run
 * from the start to the read, the params are the announced ones, and the read is at the
 * first midnight whose count line meets the size. Returns those lines (midnightLines).
 * `size` is decision 151's unless given: the tests give a smaller one.
 */
export function checkRead(read, versions, doc, size = SIZE) {
  if (!Number.isInteger(read.version) || read.version < 1) throw new Error(`the read's version ${JSON.stringify(read.version)} is not a whole number from 1`);
  const v = versions?.versions?.find((x) => x.version === read.version);
  if (!v) throw new Error(`version ${JSON.stringify(read.version)} is not in the versions list (GET /v0/versions, --versions)`);
  if (v.withdrawn !== null) throw new Error(`version ${v.version} was withdrawn at ${v.withdrawn}: it is not graded`);
  if (v.read === null) throw new Error(`version ${v.version} has no read${v.undecided ? ` (undecided at ${v.undecided})` : ""}: it is not graded`);
  const start = Date.parse(v.start), at = Date.parse(v.read);
  if (Date.parse(read.from) !== start || Date.parse(read.to) !== at) {
    throw new Error(`the read's hours run from ${read.from} to ${read.to}, but version ${v.version} starts ${v.start} and was read at ${v.read}`);
  }
  const hash = sha256(canonicalJson(doc));
  if (hash !== v.hash) throw new Error(`the params' sha256 ${hash} is not version ${v.version}'s announced hash ${v.hash}`);
  return midnightLines(read, size);
}

/**
 * Counts each midnight of `lines` again from the export, as src/outcomes.ts checkReads does, and
 * throws at a line that cannot be right however three kinds of calls are taken: those of
 * operators of whom a row was removed by the last line on it committed before the count line's
 * hour, in or out; the rows removed since, each as one more call from one more operator, or not;
 * and, in or out, those of operators whose first call was so new that a removal at the time and its
 * undo left no line. A row removed long before the midnight is let count too, since a chain that
 * stood still hides when it was removed: what a count rests on is given back, not judged. Of a
 * line that hides its counts only the operators, under FLOOR, are checked. `opOf` is
 * gradedCalls': the read's number of each operator. Returns the lines, each with its `recount`,
 * the lowest and the highest without the removed rows, and the export's own count (`own`).
 */
export function checkMidnights(read, lines, { outcomes, notes }, opOf) {
  const { version } = read, start = Date.parse(read.from);
  const opOfLeaf = new Map(read.graded.flatMap((e) => e.rows.map((row) => [sha256(`${version}\n${sha256(row)}`), JSON.parse(row).pub.op])));
  const changes = [...read.graded, ...read.after].flatMap((e) => e.lines.map((l) => ({ ...JSON.parse(l), by: Date.parse(e.hour) }))).filter((l) => opOfLeaf.has(l.removed ?? l.restored));
  const index = noteIndex(notes);
  const madeAt = new Map(notes.flatMap((n) => n.note.scores.map((s) => [s, n.at])));
  const sorted = outcomes.filter((o) => o.record.kind === "call" && o.at >= start && o.record.t * 1000 >= start).sort((p, q) => p.id - q.id);
  return lines.map((line) => {
    const m = Date.parse(line.midnight);
    // Each shown row by its last change before the line's hour: a removal made before the midnight
    // was in the chain by then, and its undo, which waits for the look, was not.
    const lastOf = new Map(changes.filter((l) => l.by < Date.parse(line.hour)).map((l) => [l.removed ?? l.restored, l]));
    const touched = new Set([...lastOf].filter(([, l]) => l.removed !== undefined).map(([leaf]) => opOfLeaf.get(leaf)));
    // The last hour hashed before the line was written: a removal's line about a row of an
    // earlier one was committed by then, and one about a row from it on may never have been.
    const fresh = Date.parse(line.hour) - HOUR_MS;
    const since = sorted.filter((o) => o.at < m && o.record.t * 1000 < m);
    const first = new Map(), seen = new Set(), twice = new Map();
    for (const o of since) {
      const copy = scoreFor(index, o), user = base(o.record.call), key = attemptKey(o.record);
      if (!copy || (copy.version ?? 0) === version) first.set(user, Math.min(first.get(user) ?? Infinity, o.at));
      // Two records of one call count for nothing (decision 43), but one does with the other out.
      if (seen.has(key)) push(twice, user, key);
      seen.add(key);
    }
    const either = (user) => touched.has(opOf.get(user)) || !(first.get(user) < fresh);
    // As new, a call sent late on a copy made before any of the operator's calls came in: a
    // removal between the two held the copy back and touched no call.
    const late = new Set(since.filter((o) => o.at >= fresh && madeAt.get(scoreFor(index, o)) < first.get(base(o.record.call))).map((o) => attemptKey(o.record)));
    const gone = read.graded.filter((e) => Date.parse(e.hour) < m).reduce((n, e) => n + e.gone.length, 0);
    // And a call held twice with two results, neither counted, if one record was sent again since:
    // removed first, it left its old row removed, and the other now counts alone.
    if (gone) for (const o of sorted) if (o.at >= m) late.add(attemptKey(o.record));
    const own = new Map(), low = new Map(), high = new Map([...twice].filter(([user]) => either(user)).map(([user, keys]) => [user, keys.length]));
    for (const { user, key } of countCalls(since, notes, start / 1000, undefined, version).attempts) {
      own.set(user, (own.get(user) ?? 0) + 1);
      high.set(user, (high.get(user) ?? 0) + 1);
      if (!either(user) && !late.has(key)) low.set(user, (low.get(user) ?? 0) + 1);
    }
    const calls = (per) => [...per.values()].reduce((n, k) => n + Math.min(CAP, k), 0);
    const [fewest, most] = line.operators === null ? [0, FLOOR - 1] : [line.operators, line.operators];
    if ((line.calls !== null && (line.calls < calls(low) || line.calls > calls(high) + gone)) || most < low.size || fewest > high.size + gone) {
      throw new Error(`the count line for the midnight ${line.midnight}, ${countSaid(line)}, cannot be right: by the export, ${calls(low)} to ${calls(high) + gone} calls from ${low.size} to ${high.size + gone} operators`);
    }
    return { ...line, recount: { low: { calls: calls(low), operators: low.size }, high: { calls: calls(high), operators: high.size }, own: { calls: calls(own), operators: own.size } } };
  });
}

/**
 * The calls graded at `read`, from the export through src/gate0.ts's counting, each tied to
 * its row of the read; throws when the read and the export disagree, or a p does not come
 * out again. Under a form, `rule` is loadFormRule's.
 */
export function gradedCalls(read, { doc, outcomes, notes, rule }) {
  const version = read.version;
  if (!Number.isInteger(version) || version < 1) throw new Error(`the read's version ${JSON.stringify(version)} is not a whole number from 1`);
  const from = Date.parse(read.from), to = Date.parse(read.to);
  if (!(from < to)) throw new Error(`the read's hours from ${read.from} to ${read.to} are empty`);
  const salts = read.owner_only?.blind_salts;
  if (typeof salts !== "object" || salts === null) throw new Error("the read has no blind salts (owner_only): grade the owner's read as POST /v0/versions/read gives it, not the published copy");
  const sorted = [...outcomes].sort((p, q) => p.id - q.id);
  // Stored from the start too, as the server counts (D1): a record stored before it was not
  // made after it by the server's clock, and its row lies in an hour the read does not open.
  const window = sorted.filter((o) => o.record.kind === "call" && o.at >= from && o.at < to && o.record.t * 1000 < to);
  const c = countCalls(window, notes, from / 1000, undefined, version);
  const stored = new Map(window.map((o) => [attemptKey(o.record), o]));
  const scoreOf = new Map(c.matched.map((m) => [attemptKey(m.record), m.score]));

  // Decision 118: at most 100 calls a UTC day from one marker, in time order (src/gate0.ts markerCap).
  const graded = c.graded;

  let again;
  if (doc.form) {
    if (!rule) throw new Error("a form's p is worked out again by the server's rule: give loadFormRule's");
    // The kept inputs are the copy's, beside its scores.
    const inputsOf = new Map(notes.flatMap((n) => n.note.scores.map((s) => [s, n.note.inputs])));
    again = (s) => {
      const kept = inputsOf.get(s);
      return !kept || rule.noScore(kept, doc.form.needsHistory) !== null || typeof s.h !== "number" ? null : rule.formP(doc.form, rule.inputsOf(s, kept));
    };
    // And the other side: a copy of the version left with no p where the form gives one would
    // let the server choose which calls are graded.
    const withheld = c.matched.filter(({ score: s }) => (s.version ?? 0) === version && s.p === null && again(s) !== null).length;
    if (withheld) throw new Error(`${withheld} copies of version ${version} have no p where the version's form gives one, from the copy's kept inputs: the verdict stops`);
  } else {
    again = (s) => predictP(doc.contact, s.h, s.basis, typeof s.snr === "number" ? s.snr : null);
  }
  const differ = graded.filter((a) => {
    const s = scoreOf.get(a.key);
    return again(s) !== s.p;
  }).length;
  if (differ) {
    const from = doc.form ? `, to the form's ${doc.form.digits} places, when worked out again from the copy's kept inputs under the version's form` : " when worked out again from the copy's h, basis and dB under the version's numbers";
    throw new Error(`${differ} graded calls' p does not come out the same${from}: the verdict stops`);
  }

  // The rows of the version the export makes, as src/outcomes.ts chainHours makes them. A
  // call no copy grades takes the version in force when it was made: the read's from its
  // start (no later version starts before this one's read, and a withdrawn one has none),
  // an earlier one before it.
  const index = noteIndex(notes);
  const gradedKeys = new Set(graded.map((a) => a.key));
  const expected = new Map();
  for (const o of sorted) {
    const r = o.record;
    if (r.kind !== "call") continue;
    const isGraded = gradedKeys.has(attemptKey(r)) && stored.get(attemptKey(r)) === o;
    if (!isGraded && !(o.at >= from && o.at < to)) continue;
    const copy = scoreFor(index, o);
    const v = copy ? (copy.version ?? 0) : r.t * 1000 >= from ? version : null;
    if (v !== version) continue;
    const hour = hourName(Math.floor(o.at / HOUR_MS) * HOUR_MS);
    if (typeof salts[hour] !== "string") throw new Error(`the read has no blind salt for hour ${hour}`);
    push(expected, rowKey(hour, blindOf(salts[hour], r, copy, o.from), publicPart(0, v, r, copy)), { user: base(r.call), key: isGraded ? attemptKey(r) : null });
  }
  const shown = new Map();
  for (const e of read.graded) for (const row of e.rows) {
    const { blind, pub } = JSON.parse(row);
    if (pub.version !== version) throw new Error(`hour ${e.hour}: a row of version ${JSON.stringify(pub.version)} among those of version ${version}`);
    push(shown, rowKey(e.hour, blind, pub), { op: pub.op, row });
  }
  let missing = 0, missingGraded = 0, extra = 0;
  for (const [k, xs] of expected) {
    const n = shown.get(k)?.length ?? 0;
    missing += Math.max(0, xs.length - n);
    missingGraded += Math.max(0, xs.filter((x) => x.key).length - n);
  }
  for (const [k, xs] of shown) extra += Math.max(0, xs.length - (expected.get(k)?.length ?? 0));
  const wrong = [];
  if (missing) wrong.push(`${missing} rows of version ${version} that the export makes are not in the read (${missingGraded} of them graded)`);
  if (extra) wrong.push(`the read holds ${extra} rows of version ${version} that no record of the export makes`);
  if (wrong.length) throw new Error(`the read and the export disagree: ${wrong.join("; ")}`);

  // The read's numbers stand one to one for operators. Rows alike but for the operator are
  // told apart by numbers learnt from the rows that are not.
  const opOf = new Map(), userOf = new Map();
  for (const [k, xs] of expected) {
    if (xs.length !== 1) continue;
    const { op } = shown.get(k)[0], { user } = xs[0];
    if ((opOf.get(user) ?? op) !== op || (userOf.get(op) ?? user) !== user) throw new Error(`the read does not number operators one to one (operator ${op})`);
    opOf.set(user, op);
    userOf.set(op, user);
  }
  const rowOf = new Map();
  for (const [k, xs] of expected) {
    const rows = [...shown.get(k)];
    for (const x of xs) {
      const i = rows.findIndex((r) => r.op === opOf.get(x.user));
      if (i < 0) throw new Error(`hour ${k.split(" ")[0]}: rows alike but for the operator cannot be told apart`);
      if (x.key) rowOf.set(x.key, rows[i].row);
      rows.splice(i, 1);
    }
  }

  const calls = graded.map((a) => {
    const o = stored.get(a.key), s = scoreOf.get(a.key);
    return {
      op: opOf.get(a.user), day: Math.floor((a.t * 1000) / DAY_MS), marker: o.from, p: a.p, y: +a.ok, db: a.snr,
      disagrees: o.record.p !== s.p || o.record.shown !== s.show, row: sha256(rowOf.get(a.key)),
    };
  });
  return { calls, attempts: c.attempts.length, noScore: c.noScore, counted: c.counted.length, opOf };
}

/** Brier per operator of the score and of a baseline's predictions, and the edge with both lower bounds. */
function judgeAgainst(rows, base, { seed, resamples }) {
  const ops = [...new Set(rows.map((r) => r.op))];
  const days = [...new Set(rows.map((r) => r.day))];
  const opIx = new Map(ops.map((o, i) => [o, i]));
  const dayIx = new Map(days.map((d, i) => [d, i]));
  // Sums per operator and day, so a redraw adds whole cells.
  const n = ops.map(() => new Float64Array(days.length));
  const s = ops.map(() => new Float64Array(days.length));
  const b = ops.map(() => new Float64Array(days.length));
  rows.forEach((r, i) => {
    const o = opIx.get(r.op), d = dayIx.get(r.day);
    n[o][d] += 1;
    s[o][d] += (r.p - r.y) ** 2;
    b[o][d] += (base[i] - r.y) ** 2;
  });
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const scoreOp = ops.map((_, o) => sum(s[o]) / sum(n[o]));
  const baseOp = ops.map((_, o) => sum(b[o]) / sum(n[o]));
  const gain = ops.map((_, o) => baseOp[o] - scoreOp[o]);
  const skill = 1 - mean(scoreOp) / mean(baseOp);

  const rnd = mulberry32(seed);
  const fifth = (xs) => xs.sort((p, q) => p - q)[Math.floor(0.05 * xs.length)];
  const byOperator = Array.from({ length: resamples }, () => {
    let t = 0;
    for (let k = 0; k < ops.length; k++) t += gain[Math.floor(rnd() * ops.length)];
    return t / ops.length;
  });
  // Operator by operator, its sums over the days drawn in the order drawn, as before.
  const drawn = new Int32Array(days.length);
  const byDay = Array.from({ length: resamples }, () => {
    for (let k = 0; k < days.length; k++) drawn[k] = Math.floor(rnd() * days.length);
    let t = 0, m = 0;
    for (let o = 0; o < ops.length; o++) {
      const no = n[o], so = s[o], bo = b[o];
      let nn = 0, ss = 0, bb = 0;
      for (let k = 0; k < drawn.length; k++) {
        const d = drawn[k];
        nn += no[d];
        ss += so[d];
        bb += bo[d];
      }
      if (nn > 0) { t += (bb - ss) / nn; m++; }
    }
    return m ? t / m : 0;
  });
  const lower = { operators: fifth(byOperator), days: fifth(byDay) };
  return { scoreBrier: mean(scoreOp), baselineBrier: mean(baseOp), skill, lower };
}

/** Decision 15's two rules with given predictions; the better of the two on these rows is used. */
function pick(rows, rate, snr, opts) {
  const perOp = (pred) => {
    const by = new Map();
    rows.forEach((r, i) => (by.get(r.op) ?? by.set(r.op, []).get(r.op)).push((pred[i] - r.y) ** 2));
    return mean([...by.values()].map(mean));
  };
  const useSnr = perOp(snr) < perOp(rate);
  return { rule: useSnr ? "decode strength" : "contact rate", ...judgeAgainst(rows, useSnr ? snr : rate, opts) };
}

/**
 * Today's way: each operator's predictions from every other operator's graded calls.
 * `fitted(op)` is the contact rate and snrRule of the rows without `op`'s calls.
 */
function today(rows, opts, fitted) {
  const rate = Array(rows.length), snr = Array(rows.length);
  const of = new Map();
  rows.forEach((r, i) => {
    const f = of.get(r.op) ?? of.set(r.op, fitted(r.op)).get(r.op);
    rate[i] = f.r0;
    snr[i] = f.rule(r.db);
  });
  return pick(rows, rate, snr, opts);
}

/** From the past only: the numbers the version's document fixed at its fit cut. */
function pastOnly(rows, baseline, opts) {
  const { a, b, none } = baseline.snr;
  return pick(rows, rows.map(() => baseline.rate), rows.map((r) => (r.db === null ? none : sigmoid(a + (b * r.db) / 10))), opts);
}

function judgeAll(rows, doc, opts, fitted) {
  const baselines = { today: today(rows, opts, fitted), pastOnly: pastOnly(rows, doc.baseline, opts) };
  const stricter = baselines.today.skill <= baselines.pastOnly.skill ? "today" : "pastOnly";
  const fails = Object.entries(baselines).flatMap(([way, b]) => {
    const name = way === "today" ? "today's baseline" : "the past-only baseline";
    const out = [];
    if (!(b.skill >= BAR)) out.push(`the score is ${pct(b.skill)} better than ${name} (${b.rule}); ${pct(BAR)} is needed`);
    if (!(Math.min(b.lower.operators, b.lower.days) > 0)) out.push(`against ${name} the 95% lower bound is not above zero (operators redrawn ${b.lower.operators.toExponential(2)}, days redrawn ${b.lower.days.toExponential(2)})`);
    return out;
  });
  // The smallest of the four lower bounds (two baselines, two bootstraps): decision 29 asks that it stay above zero.
  const lower = Math.min(...Object.values(baselines).flatMap((b) => [b.lower.operators, b.lower.days]));
  return { baselines, stricter, margin: baselines[stricter].skill, lower, fails };
}

/** The read with one operator's calls taken out: a function of the operator. */
export function leaveOut({ rows, doc, opts }) {
  const fits = todayFits(rows);
  return (op) => {
    const j = judgeAll(rows.filter((r) => r.op !== op), doc, opts, (y) => fits(op, y));
    return { op, lower: j.lower, margin: j.margin, pass: j.lower > 0 };
  };
}

const WORKER = new URL("./grade-worker.mjs", import.meta.url);

/**
 * leaveOut's reading of each of `ops`, in their order, worked out on `n` worker threads,
 * each given the next operator as it answers. A thread that throws or ends makes it throw.
 */
async function leaveOutOn(n, worker, data, ops) {
  const threads = [], readings = [];
  let next = 0, left = ops.length;
  try {
    await new Promise((resolve, reject) => {
      for (let k = 0; k < n; k++) {
        const thread = new Worker(worker, { workerData: data });
        threads.push(thread);
        let i;
        const give = () => {
          i = next++;
          if (i < ops.length) thread.postMessage(ops[i]);
        };
        thread.on("message", (r) => {
          if (i >= ops.length || r?.op !== ops[i]) return reject(new Error("a grading worker answered with another reading than it was asked for: no verdict"));
          readings[i] = r;
          if (--left === 0) resolve();
          give();
        });
        thread.on("error", (e) => reject(new Error(`a grading worker failed, no verdict: ${e?.message ?? e}`, { cause: e })));
        thread.on("messageerror", reject);
        thread.on("exit", (code) => reject(new Error(`a grading worker ended before the grading did (exit code ${code}): no verdict`)));
        give();
      }
    });
    return readings;
  } finally {
    await Promise.all(threads.map((t) => t.terminate()));
  }
}

/**
 * The verdict at a read. `doc` is the version's params (its contact step or form, and its
 * past-only baseline); `versions` GET /v0/versions; `outcomes` and `notes` the owner's export. A read
 * exists only once the size is met; checkRead and checkMidnights hold it to that, so a read
 * is never called undecided here (which by 118 would use no attempt). The size is the count
 * before the marker cap, and the calls left after it are graded however many (D2).
 * The readings with one operator out are worked out on `workers` threads (0: on this one;
 * unless given, one a core from 100 operators up); the result is the same on any number,
 * since each is worked out alone and they are compared in the operators' order. Async, and
 * not blocked waiting for them, so that a thread that dies is heard of.
 */
export async function gradeVersion(read, { doc, versions, outcomes, notes, seed = SEED, resamples = 2000, size = SIZE, workers, worker = WORKER }) {
  if (!doc?.baseline || !(doc?.contact || doc?.form)) throw new Error("the version's params, with its contact step or form and past-only baseline, are needed");
  if (doc.contact && doc.form) throw new Error("the version's params have a contact step and a form: a contact step or a form, not both");
  const lines = checkRead(read, versions, doc, size);
  const g = gradedCalls(read, { doc, outcomes, notes, rule: doc.form ? await loadFormRule() : undefined });
  const midnights = checkMidnights(read, lines, { outcomes, notes }, g.opOf);
  const rows = g.calls;
  const ops = new Set(rows.map((r) => r.op));
  const markers = new Map(), disagree = {};
  for (const r of rows) {
    push(markers, `${r.op} ${r.day}`, r.marker);
    if (r.disagrees) disagree[r.op] = (disagree[r.op] ?? 0) + 1;
  }
  const manyMarkers = [...markers].filter(([, m]) => new Set(m).size > 1).map(([k, m]) => {
    const [op, day] = k.split(" ").map(Number);
    return { op, day: hourName(day * DAY_MS).slice(0, 10), markers: new Set(m).size };
  });
  const coverage = g.attempts / (g.attempts + g.noScore);
  const head = {
    version: read.version, calls: rows.length, unscored: g.noScore, operators: ops.size, days: new Set(rows.map((r) => r.day)).size, coverage,
    counted: g.counted, capped: g.attempts - g.counted, markerCapped: g.counted - rows.length, manyMarkers, disagree, midnights, graded: rows.map((r) => r.row),
  };
  const opts = { seed, resamples };
  const fits = todayFits(rows);
  const whole = judgeAll(rows, doc, opts, (y) => fits(y));
  const reasons = [...whole.fails];
  if (!(coverage >= MIN_COVERAGE)) reasons.push(`a score for ${pct(coverage)} of calls; at least ${pct(MIN_COVERAGE)} is needed`);
  // Decision 29 (the owner, 2026-12-07): with any one operator's calls taken out, the gain
  // stays real, every lower bound above zero. The 6% bar is not judged again.
  const n = Math.min(ops.size, workers ?? (ops.size < 100 ? 0 : availableParallelism()));
  const data = { rows, doc, opts };
  const readings = n > 0 ? await leaveOutOn(n, worker, data, [...ops]) : [...ops].map(leaveOut(data));
  let worst = null, looPass = true;
  for (const r of readings) {
    looPass &&= r.pass;
    if (!worst || !(r.lower >= worst.lower)) worst = r;
  }
  if (!looPass) reasons.push(`it does not pass with operator ${worst.op} taken out`);
  return { ...head, verdict: reasons.length ? "fail" : "pass", reasons, baselines: whole.baselines, stricter: whole.stricter, margin: whole.margin, leaveOneOut: { pass: looPass, worst } };
}

// The command line runs in an async function, not as a top-level await, here and in
// fit-version.mjs: the grading worker loads both, and Node 22's V8 aborts the whole process
// ("Check failed: (location_) != nullptr" in AsyncModuleExecutionFulfilled) when a worker is
// ended while a module runs whose import has a top-level await, as when a worker that dies
// makes leaveOutOn end the others while they load.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) (async () => {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i < 0 ? undefined : args.splice(i, 2)[1];
  };
  const chainFile = opt("--chain"), outcomesFile = opt("--outcomes"), scoresFile = opt("--scores"), versionsFile = opt("--versions"), gradedFile = opt("--graded");
  const seed = Number(opt("--seed") ?? SEED), resamples = Number(opt("--resamples") ?? 2000);
  if (args.length !== 2 || !outcomesFile || !scoresFile || !versionsFile || !Number.isInteger(seed) || !(resamples > 0)) {
    console.error("usage: node tools/grade-version.mjs <read.json> <params.json> --outcomes outcomes.json --scores scores.json --versions versions.json [--chain fingerprints/v0.jsonl] [--graded graded.txt] [--seed n] [--resamples n]");
    process.exit(2);
  }
  const [read, doc, outcomes, notes, versions] = [...args, outcomesFile, scoresFile, versionsFile].map((f) => JSON.parse(readFileSync(f, "utf8")));
  try {
    if (chainFile) {
      const { verifyRead } = await import("./verify-read.mjs");
      const chain = readFileSync(chainFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
      await verifyRead(read, chain);
      console.log("the read matches the outside copy of the chain");
    } else {
      console.log("NOT CHECKED against the outside copy of the chain (no --chain): practice only");
    }
    const r = await gradeVersion(read, { doc, versions, outcomes, notes, seed, resamples });
    console.log(`version ${read.version}: the read's hours from ${read.from} to ${read.to} (the chain until ${read.until}, read at ${read.at}); params sha256 ${sha256(canonicalJson(doc))}, the announced hash`);
    if (gradedFile) writeFileSync(gradedFile, r.graded.map((h) => `${h}\n`).join(""));
    console.log(`version ${r.version}: ${r.counted} counted calls (the size is tested on these), ${r.calls} graded after the marker cap, from ${r.operators} operators over ${r.days} days; ${r.unscored} without a score (coverage ${pct(r.coverage)}); ${r.capped} past an operator's first 100; ${r.markerCapped} past a marker's 100 in a day`);
    for (const l of [...countsSaid(r.midnights), ...changesSaid(read)]) console.log(l);
    if (r.calls < SIZE.calls || r.operators < SIZE.operators) console.log(`  after the marker cap the graded calls are under ${SIZE.calls} from ${SIZE.operators}: graded all the same, the size being tested before the cap (D2)`);
    for (const m of r.manyMarkers) console.log(`  operator ${m.op} graded from ${m.markers} markers on ${m.day}`);
    const differ = Object.entries(r.disagree);
    if (differ.length) console.log(`  records whose p or shown differs from the copy, graded by the copy: ${differ.map(([op, n]) => `operator ${op} ${n}`).join(", ")}`);
    if (r.baselines) {
      for (const [way, b] of Object.entries(r.baselines)) {
        console.log(`  ${way === "today" ? "today's baseline   " : "past-only baseline "} ${b.rule}: Brier ${b.baselineBrier.toFixed(5)}, score ${b.scoreBrier.toFixed(5)}, edge ${pct(b.skill)}; lower bound of the gain, operators redrawn ${b.lower.operators.toExponential(3)}, days redrawn ${b.lower.days.toExponential(3)}`);
      }
      console.log(`  margin over the stricter (${r.stricter === "today" ? "today's" : "past-only"}): ${pct(r.margin)}; bar ${pct(BAR)}`);
      console.log(`  with one operator out, the smallest lower bound: ${r.leaveOneOut.worst.lower.toExponential(3)} (operator ${r.leaveOneOut.worst.op}, margin ${pct(r.leaveOneOut.worst.margin)}); it must stay above zero`);
    }
    const said = `${r.verdict}${r.reasons.length ? `\n${r.reasons.map((x) => `  ${x}`).join("\n")}` : ""}`;
    console.log(chainFile ? `VERDICT: ${said}` : `practice only: not a verdict (no --chain): ${said}`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
})();
