// The Gate 0 analysis (docs/gate-0-proposal.md; decisions 11 to 16, 20, 21, 28, 29, 31, 32,
// 34, 37, 40, 43, 112, 116, 117 and 118). Pure functions over what GET /v0/outcomes and GET /v0/scores return.
// The test on band changes (Test B) was dropped on 2026-12-15, with no result published, because
// the records carried no score.
// Only type imports from ./intake, so tools can load this file under plain Node.
import type { CallOutcome, Outcome, ScoreNote, StoredOutcome } from "./intake";

export interface StoredNote {
  id: number;
  /** Milliseconds. */
  at: number;
  note: ScoreNote;
}

/** How far back a score note may be from the call it scores. A client asks once a minute and a reply lives 120 s. */
export const WINDOW_S = 180;
/**
 * Decision 63 keeps each score copy eight days, for a call record sent up to seven days late.
 * Set to a shorter time, a copy no stored call record followed (as decision 63 matches them) is
 * deleted once this old instead (src/outcomes.ts dropUnfollowed), and a call received LATE_MS
 * after it was made, or later, has no copy. Null keeps the eight days: nothing more is deleted.
 * Two days since decision 235, for the OUTCOMES object's size: of 8,112 calls received 5 to 12
 * December 2026, none came later. A rule of the public test: not to change while a version runs.
 */
export const UNFOLLOWED_KEPT_MS: number | null = 2 * 86_400_000;
/**
 * A call received this long after it was made, or longer, counts as having no copy (the owner,
 * 2026-12-21). From then on the trim may have deleted a copy the call can use, the oldest being
 * WINDOW_S older than the call, and left an older one that an earlier call followed; before it,
 * none of them is old enough to go, and once the call is stored they stay.
 */
export const LATE_MS = (UNFOLLOWED_KEPT_MS ?? Infinity) - WINDOW_S * 1000;
export const CAP = 100;
/** Decision 13's size, as decision 151 changed it (2026-12-09): 3,000 counted calls from 150 operators. */
export const MIN_ATTEMPTS = 3000;
export const MIN_USERS = 150;
type Size = { attempts: number; users: number };
/** Decision 11 as decision 118 changed it: 6% better than the baseline, judged once, on every operator. */
const MIN_SKILL = 0.06;
/** The proposal: no pass if the model gave no score for more than 20% of attempts. */
const MIN_COVERAGE = 0.8;
const RESAMPLES = 2000;
const SEED = 20261204;
/** Decision 34: more distinct daily markers than this for one callsign on one day is listed. */
const MANY_PLACES = 3;
const DAY_MS = 86400_000;

/**
 * Decision 121: shaped as an amateur callsign can be (ITU Radio Regulations, Article 19):
 * ends in a letter, does not start with two digits, has a digit second, third or fourth, and
 * has no run of six digits.
 */
export const AMATEUR = /^(?![0-9]{2})(?!.*[0-9]{6})[A-Z0-9]{1,3}[0-9][A-Z0-9]*[A-Z]$/;
/**
 * The station itself: of the parts between slashes, the longest shaped as an amateur callsign,
 * the later on a tie, since in the ITU and CEPT form a prefix goes before the callsign
 * (Q2DX/Q1DX is Q1DX, Q1DX/QRPP is Q1DX, VE3/Q1DX is Q1DX). With no such part, the longest, the
 * first on a tie, as before 2026-12-07.
 */
export const base = (call: string) => {
  const parts = call.split("/");
  const shaped = parts.filter((p) => AMATEUR.test(p));
  return shaped.length ? shaped.reduce((a, b) => (b.length >= a.length ? b : a)) : parts.reduce((a, b) => (b.length > a.length ? b : a));
};
/**
 * Decision 118's marker cap counts by this: the address marker a record came with (decision
 * 34, stored as its sender) and the UTC day of the call. Shared with tools/fit-version.mjs
 * and tools/grade-version.mjs, so the three apply one rule.
 */
export const markerDay = (from: string, t: number) => `${from} ${Math.floor(t / 86400)}`;
/** Identifies one call: decision 43's "same callsign, station, band, mode and time". */
export const attemptKey = (r: Outcome) => `${r.call} ${r.dx} ${r.band} ${r.mode} ${r.t}`;

/** One entry of a server's score note: the score it gave one station. */
export type NoteScore = ScoreNote["scores"][number];

interface Attempt {
  user: string;
  band: string;
  t: number;
  snr: number | null;
  p: number;
  show: boolean;
  ok: boolean;
  logged: boolean;
  key: string;
  basis: NoteScore["basis"];
  /** Decision 117: the score request carried the operator's dB for this station. */
  withDb: boolean;
  /** markerDay: the record's address marker and the call's UTC day. */
  marker: string;
}

export interface Arm {
  attempts: number;
  users: number;
  okRate: number;
  /** Brier scores, each user weighing the same. */
  scoreBrier: number;
  baseRateBrier: number;
  snrBrier: number;
  baseline: "base rate" | "decode strength";
  baselineBrier: number;
  /** 1 - score / baseline. */
  skill: number;
  /** One-sided 95% bootstrap lower bound, over users, of the mean per-user Brier gain. */
  lower: number;
  /** Skill of at least 6% and a lower bound above zero. Sample size and leave-one-out are judged apart. */
  pass: boolean;
}

export interface Result {
  verdict: "pass" | "fail" | "too few";
  reasons: string[];
  conflicting: number;
  notCounted: number;
  noNote: number;
  noScore: number;
  disagree: number;
  coverage: number;
  capped: number;
  /** Counted calls past a marker's 100 in a day (decision 118): counted toward the size, not graded. */
  markerCapped: number;
  gate: Arm;
  gateLogged: Arm;
  /** The calls whose score the operator could not see, and those where they could. */
  hidden: Arm;
  shown: Arm;
  /** The calls whose score rested on the station's own reception reports, and those on its area's. */
  own: Arm;
  area: Arm;
  /**
   * Decision 117: the calls whose score request carried the operator's dB for the station,
   * and those whose did not. Both count toward the gate; these are reported beside it.
   * "With dB" is what the request carried, not what the score used: under a curve with no
   * dB term those calls were scored without it.
   */
  withDb: Arm;
  withoutDb: Arm;
  confirmed: Arm | null;
  leaveOneOut: { pass: boolean; worst: { user: string; skill: number; lower: number } | null };
  bands: { band: string; attempts: number; okRate: number; scoreBrier: number; baselineBrier: number }[];
  manyPlaces: { call: string; day: string; places: number }[];
  /** Decision 112: call records (after decision 43) by the `init` rule their program used. */
  rules: Record<InitRule, number>;
  /**
   * Decision 112: the fields above count only calls whose `init` is certain, from programs on
   * the new rule; they decide the gate. These readings also count the old- and unknown-rule
   * calls, for information only.
   */
  readings: {
    /** Every record's `init` as sent. */
    asSent: Reading;
    /** As sent, with old- and unknown-rule "cq" calls counted too, as if each were "tail" now. */
    uncertainCounted: Reading;
  };
}

export type Reading = Pick<Result, "verdict" | "reasons" | "gate" | "leaveOneOut" | "coverage" | "notCounted" | "capped">;

export type InitRule = "first" | "latest5" | "unknown";

/**
 * Decision 112: the "who called first" rule a record was made under, from its `app`
 * ("name/version"). "first" judged a station by the first time it addressed the operator,
 * "latest5" by the latest in the five minutes before the call (decision 110, osn-outcome
 * 0.2.0). Anything not in this table is "unknown" until added.
 */
export function initRule(app: unknown): InitRule {
  const m = typeof app === "string" ? /^([^/\s]+)\/(\d{1,4}(?:\.\d{1,4}){0,3})(?:-(beta|rc)\.?(\d{1,4}))?$/i.exec(app.trim()) : null;
  if (!m) return "unknown";
  const name = m[1]!.toLowerCase();
  const pre = m[3]?.toLowerCase() ?? null;
  const v = m[2]!.split(".").map(Number);
  const cmp = (w: number[]) => {
    for (let i = 0; i < Math.max(v.length, w.length); i++) if ((v[i] ?? 0) !== (w[i] ?? 0)) return (v[i] ?? 0) - (w[i] ?? 0);
    return 0;
  };
  if (name === "nexus") {
    // 1.26.0-beta7 is the first build on osn-outcome 0.2.0, and its release candidates come
    // after it. Earlier betas sent plain "1.26.0", so it stays old; no stable build sends it.
    const c = cmp([1, 26, 0]);
    if (c !== 0) return c < 0 ? "first" : "latest5";
    if (pre === "rc" || (pre === "beta" && Number(m[4]) >= 7)) return "latest5";
    return "first";
  }
  if (pre !== null) return "unknown";
  // "companion" is the Companion's name up to 0.2.2 (as in programOf, src/outcomes.ts).
  if (name === "osn-companion" || name === "companion") return cmp([0, 2, 3]) < 0 ? "first" : "latest5";
  return "unknown";
}

export const asSent = (r: CallOutcome) => r.init !== "cq";
/** Decision 112: the calls that decide Gate 0, those whose `init` label is certain. */
export const certain = (r: CallOutcome) => asSent(r) && initRule(r.app) === "latest5";

/** `size` is decision 13's unless given: the tests give a smaller one, to test the verdict's other rules on fewer operators. */
export function analyse(outcomes: StoredOutcome[], notes: StoredNote[], o: { confirmed?: Set<string>; since?: number; size?: Size } = {}): Result {
  const reading = (counts: (r: CallOutcome) => boolean): Reading => {
    const x = judgeReading(outcomes, notes, o, counts);
    return { verdict: x.verdict, reasons: x.reasons, gate: x.gate, leaveOneOut: x.leaveOneOut, coverage: x.coverage, notCounted: x.notCounted, capped: x.capped };
  };
  const readings = { asSent: reading(asSent), uncertainCounted: reading((r) => asSent(r) || initRule(r.app) !== "latest5") };
  const rules: Record<InitRule, number> = { first: 0, latest5: 0, unknown: 0 };
  for (const r of matchCalls(outcomes, [], o.since).kept) if (r.kind === "call") rules[initRule(r.app)]++;
  return { ...judgeReading(outcomes, notes, o, certain), rules, readings };
}

/** The whole analysis with `counts` deciding which calls with two or more transmissions count. */
function judgeReading(
  outcomes: StoredOutcome[], notes: StoredNote[], o: { confirmed?: Set<string>; since?: number; size?: Size }, counts: (r: CallOutcome) => boolean,
): Omit<Result, "rules" | "readings"> {
  // Decision 118 (the owner, 2026-12-07): the size is tested on `counted`, the count before
  // the marker cap, and the verdict judged on `graded`, the calls left after it.
  const { conflicting, notCounted, noNote, noScore, disagree, attempts, counted, graded } = countCalls(outcomes, notes, o.since, counts);
  const coverage = attempts.length / (attempts.length + noScore);

  const gate = judge(graded, (a) => a.ok);
  // The information figures, each on its own calls under both caps, as the verdict's are (decision 120).
  const bothCaps = (xs: Attempt[]) => markerCap(cap(xs));
  const confirmed = o.confirmed ? judge(bothCaps(attempts.filter((a) => o.confirmed!.has(a.key))), (a) => a.ok).arm : null;

  // Decision 29 (as the owner separated it on 2026-12-07): with any one operator removed the
  // gain must stay real, the lower bound above zero; the 6% bar is judged once, on everyone.
  let worst: Result["leaveOneOut"]["worst"] = null;
  let looPass = true;
  for (const user of new Set(graded.map((a) => a.user))) {
    const { arm } = judge(graded.filter((a) => a.user !== user), (a) => a.ok);
    looPass &&= arm.lower > 0;
    if (!worst || arm.lower < worst.lower) worst = { user, skill: arm.skill, lower: arm.lower };
  }
  if (!worst) looPass = false;

  const bands = [...group(graded.map((a, i) => ({ a, b: gate.baselinePred[i]! })), (x) => x.a.band)]
    .sort(([x], [y]) => (x < y ? -1 : 1))
    .map(([band, xs]) => ({
      band,
      attempts: xs.length,
      okRate: mean(xs.map((x) => +x.a.ok)),
      scoreBrier: mean(xs.map((x) => (x.a.p - +x.a.ok) ** 2)),
      baselineBrier: mean(xs.map((x) => (x.b - +x.a.ok) ** 2)),
    }));

  const reasons: string[] = [];
  const countedUsers = new Set(counted.map((a) => a.user)).size;
  const { attempts: minAttempts, users: minUsers } = o.size ?? { attempts: MIN_ATTEMPTS, users: MIN_USERS };
  const enough = counted.length >= minAttempts && countedUsers >= minUsers;
  if (!enough) reasons.push(`${counted.length} counted attempts from ${countedUsers} users; at least ${minAttempts} from ${minUsers} are needed`);
  if (!(coverage >= MIN_COVERAGE)) reasons.push(`the model gave a score for ${pct(coverage)} of attempts; at least ${pct(MIN_COVERAGE)} is needed`);
  if (!(gate.arm.skill >= MIN_SKILL)) reasons.push(`the score is ${pct(gate.arm.skill)} better than the baseline; at least ${pct(MIN_SKILL)} is needed`);
  if (!(gate.arm.lower > 0)) reasons.push("the score is not better than the baseline with 95% confidence");
  if (!looPass) reasons.push(worst ? `it does not pass with ${worst.user} removed` : "leave-one-out had no users");
  const verdict = !enough ? "too few" : reasons.length === 0 ? "pass" : "fail";

  return {
    verdict, reasons, conflicting, notCounted, noNote, noScore, disagree, coverage,
    capped: attempts.length - counted.length,
    markerCapped: counted.length - graded.length,
    gate: gate.arm,
    gateLogged: judge(graded, (a) => a.logged).arm,
    hidden: judge(bothCaps(attempts.filter((a) => !a.show)), (a) => a.ok).arm,
    shown: judge(bothCaps(attempts.filter((a) => a.show)), (a) => a.ok).arm,
    own: judge(bothCaps(attempts.filter((a) => a.basis === "own")), (a) => a.ok).arm,
    area: judge(bothCaps(attempts.filter((a) => a.basis === "area")), (a) => a.ok).arm,
    withDb: judge(bothCaps(attempts.filter((a) => a.withDb)), (a) => a.ok).arm,
    withoutDb: judge(bothCaps(attempts.filter((a) => !a.withDb)), (a) => a.ok).arm,
    confirmed,
    leaveOneOut: { pass: looPass, worst },
    bands,
    manyPlaces: manyPlaces(outcomes),
  };
}

/**
 * The attempts the gate is sized on (`counted`) and judged on (`graded`), as `analyse`
 * takes them (by default the deciding ones, decision 112); also used by GET /v0/stats, so
 * the progress shown publicly cannot disagree with the size the verdict is read at. With
 * `version`, only calls whose matched copy names that score version (decision 118; a copy
 * without one is version 0), so the cap of 100 restarts with each version. `counted` is
 * each operator's earliest 100, the count the size (decision 13) and the read are tested
 * on; `graded` is what is left of it after the marker cap, the calls a verdict is judged on
 * (decision 118, the owner's call of 2026-12-07).
 */
export function countCalls(outcomes: StoredOutcome[], notes: StoredNote[], since?: number, counts = certain, version?: number) {
  const m = matchCalls(outcomes, notes, since, counts);
  // matchCalls keeps the record objects it was given, so each finds its stored marker.
  const fromOf = new Map(outcomes.map((s) => [s.record, s.from]));
  let noScore = 0, disagree = 0;
  const attempts: Attempt[] = [];
  for (const { record: r, score: s } of m.matched) {
    if (version !== undefined && (s.version ?? 0) !== version) continue;
    if (r.p !== s.p || r.shown !== s.show) disagree++;
    if (s.p === null) { noScore++; continue; }
    // Decision 116: a user is a base callsign, so K1ABC and K1ABC/P are one operator.
    attempts.push({ user: base(r.call), band: r.band, t: r.t, snr: r.snr, p: s.p, show: s.show, ok: r.ok, logged: r.logged, key: attemptKey(r), basis: s.basis, withDb: typeof s.snr === "number", marker: markerDay(fromOf.get(r) ?? "", r.t) });
  }
  // Decision 44: hidden and shown scores are tested together.
  const counted = cap(attempts);
  return { ...m, noScore, disagree, attempts, counted, graded: markerCap(counted) };
}

/**
 * The calls Gate 0 counts, each with the server's copy of its score: test callsign and
 * records before `since` left out, disagreeing records dropped (decision 43), uncounted
 * calls set aside, and the note matched (decisions 31 and 32). `kept` is every record left
 * after decision 43, calls and band changes. `counts` is the `init` test (decision 112's
 * readings change it). Shared with src/contact.ts.
 */
export function matchCalls(outcomes: StoredOutcome[], notes: StoredNote[], since?: number, counts = asSent) {
  // Q0TEST is the callsign docs/deploy-checklist.md files its check record under. Q is
  // never issued as a prefix. Every form of it is left out (decision 116).
  const records = outcomes.map((s) => s.record).filter((r) => base(r.call) !== "Q0TEST" && (since === undefined || r.t >= since));

  // Decision 43. The server already refuses a record the same in every field, so any
  // second record with the same key disagrees.
  const groups = new Map<string, Outcome[]>();
  for (const r of records) push(groups, `${r.kind} ${attemptKey(r)}`, r);
  let conflicting = 0;
  const kept: Outcome[] = [];
  for (const g of groups.values()) {
    if (new Set(g.map((r) => JSON.stringify(r, Object.keys(r).sort()))).size > 1) conflicting += g.length;
    else kept.push(g[0]!);
  }

  const index = noteIndex(notes);
  const atOf = new Map(outcomes.map((s) => [s.record, s.at]));

  let notCounted = 0, noNote = 0;
  const matched: { record: CallOutcome; score: NoteScore }[] = [];
  for (const r of kept) {
    if (r.kind !== "call") continue;
    if (r.ntx < 2 || !counts(r)) { notCounted++; continue; }
    const score = scoreFor(index, { at: atOf.get(r)!, record: r });
    if (!score) { noNote++; continue; }
    matched.push({ record: r, score });
  }
  return { kept, matched, conflicting, notCounted, noNote };
}

/** The notes by callsign, band and mode, latest first, for `scoreFor`. */
export function noteIndex(notes: StoredNote[]) {
  const index = new Map<string, StoredNote[]>();
  for (const n of notes) push(index, `${n.note.call} ${n.note.band} ${n.note.mode}`, n);
  for (const list of index.values()) list.sort((a, b) => b.at - a.at);
  return index;
}

/**
 * Decisions 31 and 32: the latest note at or before the call, within the window, that scored
 * this station; none for a call received (`at`, ms) LATE_MS after it was made, or later.
 */
export function scoreFor(index: Map<string, StoredNote[]>, { at, record: r }: { at: number; record: CallOutcome }) {
  if (at - r.t * 1000 >= LATE_MS) return null;
  const dx = base(r.dx);
  for (const n of index.get(`${r.call} ${r.band} ${r.mode}`) ?? []) {
    if (n.at > r.t * 1000) continue;
    if (n.at < (r.t - WINDOW_S) * 1000) break;
    const s = n.note.scores.find((x) => base(x.call) === dx);
    if (s) return s;
  }
  return null;
}

/** Each user's earliest attempts by time, at most CAP of them. */
export function cap<T extends { user: string; t: number }>(list: T[]): T[] {
  const seen = new Map<string, number>();
  return [...list].sort((a, b) => a.t - b.t).filter((a) => {
    const n = seen.get(a.user) ?? 0;
    seen.set(a.user, n + 1);
    return n < CAP;
  });
}

/**
 * Decision 118: at most CAP calls from one address marker in one UTC day are graded, whatever
 * callsigns they carry, the earliest by time. Applied after `cap`, to its output.
 */
export function markerCap<T extends { marker: string; t: number }>(list: T[]): T[] {
  const seen = new Map<string, number>();
  return [...list].sort((a, b) => a.t - b.t).filter((a) => {
    const n = seen.get(a.marker) ?? 0;
    seen.set(a.marker, n + 1);
    return n < CAP;
  });
}

function judge(list: Attempt[], success: (a: Attempt) => boolean): { arm: Arm; baselinePred: number[] } {
  const y = list.map((a) => +success(a));
  const rate = mean(y);
  const byUser = group(list.map((a, i) => ({ a, i })), (x) => x.a.user);
  const users = [...byUser.keys()];
  const snrPred = Array<number>(list.length);
  for (const user of users) {
    const train = list.flatMap((a, i) => (a.user === user ? [] : [i]));
    const predict = snrRule(train.map((i) => list[i]!.snr), train.map((i) => y[i]!));
    for (const { a, i } of byUser.get(user)!) snrPred[i] = predict(a.snr);
  }
  // Per-user mean squared error, so that each user weighs the same.
  const perUser = (pred: (i: number) => number) =>
    users.map((u) => mean(byUser.get(u)!.map(({ i }) => (pred(i) - y[i]!) ** 2)));
  const score = perUser((i) => list[i]!.p);
  const rateB = perUser(() => rate);
  const snrB = perUser((i) => snrPred[i]!);
  const useSnr = mean(snrB) < mean(rateB);
  const baseB = useSnr ? snrB : rateB;
  const gain = users.map((_, k) => baseB[k]! - score[k]!);
  const skill = 1 - mean(score) / mean(baseB);
  const lower = bootstrapLower(gain);
  return {
    arm: {
      attempts: list.length, users: users.length, okRate: rate,
      scoreBrier: mean(score), baseRateBrier: mean(rateB), snrBrier: mean(snrB),
      baseline: useSnr ? "decode strength" : "base rate", baselineBrier: mean(baseB),
      skill, lower, pass: skill >= MIN_SKILL && lower > 0,
    },
    baselinePred: useSnr ? snrPred : list.map(() => rate),
  };
}

/**
 * The operator's rule of thumb, "the louder I hear them, the likelier the contact": a
 * logistic curve in the user's own decode SNR. A call with no decode strength gets the
 * success rate of such calls.
 */
function snrRule(snr: (number | null)[], y: number[]): (snr: number | null) => number {
  const all = mean(y);
  const nulls = y.filter((_, i) => snr[i] === null);
  const nullRate = nulls.length ? mean(nulls) : all;
  const x = snr.flatMap((s) => (s === null ? [] : [s / 10]));
  const yx = y.filter((_, i) => snr[i] !== null);
  if (x.length === 0) return (s) => (s === null ? nullRate : all);
  // Newton's method with a light ridge, so that perfectly separated data still gives finite terms.
  const RIDGE = 1;
  let a = 0, b = 0;
  for (let it = 0; it < 100; it++) {
    let ga = -RIDGE * a, gb = -RIDGE * b, haa = RIDGE, hab = 0, hbb = RIDGE;
    x.forEach((xi, i) => {
      const p = sigmoid(a + b * xi);
      const w = p * (1 - p);
      ga += yx[i]! - p;
      gb += (yx[i]! - p) * xi;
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
  return (s) => (s === null ? nullRate : sigmoid(a + (b * s) / 10));
}

/** The 5th percentile of the mean over users, resampling users with replacement. Fixed seed, so a rerun agrees. */
function bootstrapLower(gain: number[]): number {
  if (gain.length === 0) return NaN;
  let state = SEED;
  // mulberry32
  const rnd = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const means = Array.from({ length: RESAMPLES }, () => {
    let sum = 0;
    for (let k = 0; k < gain.length; k++) sum += gain[Math.floor(rnd() * gain.length)]!;
    return sum / gain.length;
  }).sort((p, q) => p - q);
  return means[Math.floor(0.05 * RESAMPLES)]!;
}

/** Decision 34: a callsign whose records came from many places on one day. Listed, not dropped. */
function manyPlaces(outcomes: StoredOutcome[]): Result["manyPlaces"] {
  const places = new Map<string, Set<string>>();
  for (const s of outcomes) {
    if (!s.from) continue;
    const day = new Date(Math.floor(s.at / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
    const key = `${s.record.call} ${day}`;
    (places.get(key) ?? places.set(key, new Set()).get(key)!).add(s.from);
  }
  return [...places]
    .filter(([, set]) => set.size > MANY_PLACES)
    .map(([key, set]) => ({ call: key.split(" ")[0]!, day: key.split(" ")[1]!, places: set.size }));
}

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));
const mean = (xs: number[]) => xs.reduce((a, x) => a + x, 0) / xs.length;
const pct = (x: number) => `${(100 * x).toFixed(1)}%`;
function push<K, V>(m: Map<K, V[]>, k: K, v: V) {
  (m.get(k) ?? m.set(k, []).get(k)!).push(v);
}
function group<T>(xs: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) push(m, key(x), x);
  return m;
}
