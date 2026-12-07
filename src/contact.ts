// The step from "would the station hear me" to "contact made", learnt in Phase A while
// every score is hidden: each counted call is matched to the server's copy of its reply,
// exactly as Gate 0 matches them, and contact = logistic(a + b * logit(h)) is fitted on
// the server's h. A second fit gives basis "area" its own constant; that is the curve
// frozen for Phase B. Decision 117: on the calls whose score request carried the operator's
// dB for the station, a third fit adds it, contact = logistic(a + b * logit(h) + c * dB / 10);
// that is the curve frozen for those calls. tools/fit-contact.mjs prints both.
import { cap, matchCalls, type StoredNote } from "./gate0";
import type { StoredOutcome } from "./intake";
import { chance, fitLogistic } from "./workability";

/**
 * h is kept within [H_MIN, 1 - H_MIN] before the logit, so a 0 or a 1 stays finite: the
 * clamp scoreReply applies and tools/fit-version.mjs fits at (D7, 2026-12-07; 1e-3 before).
 */
const H_MIN = 1e-6;
const RESAMPLES = 200;
const SEED = 20261204;

export interface ContactFit {
  calls: number;
  users: number;
  /** Of `calls`, those whose h rested on the station's area only. */
  areaCalls: number;
  dropped: { conflicting: number; notCounted: number; noNote: number; noH: number; noBasis: number; capped: number };
  okRate: number;
  /** [a, b]: one curve for every call. */
  pooled: [number, number];
  /** [a, b] for each basis: the same slope, a separate constant for "area". The frozen curve. */
  own: [number, number];
  area: [number, number];
  /** Mean squared error per call, in the data the curves were fitted on. */
  brier: { fit: number; pooled: number; rate: number };
  /** The 2.5th and 97.5th percentiles of b, refitting on users resampled with replacement. */
  slope: { lo: number; hi: number };
  /** Calls by the frozen curve's chance in 10% bands: the mean chance said, the share with a contact. */
  table: { from: number; calls: number; said: number; happened: number }[];
  /**
   * Decision 117: the fit on the calls whose request carried a dB (the request's, not the
   * record's): [a, b, c] for each basis, the same b and c, a separate constant for "area".
   * `brier.withoutDb` is the curve without the dB on the same calls.
   */
  snr: { calls: number; own: [number, number, number]; area: [number, number, number]; brier: { fit: number; withoutDb: number } };
}

interface Call {
  user: string;
  t: number;
  x: number;
  area: number;
  ok: number;
  /** The dB the request sent for the station, over 10; null when it sent none. */
  db: number | null;
}

export function fitContact(outcomes: StoredOutcome[], notes: StoredNote[]): ContactFit {
  const m = matchCalls(outcomes, notes);
  let noH = 0, noBasis = 0;
  const all: Call[] = [];
  for (const { record: r, score: s } of m.matched) {
    if (typeof s.h !== "number") { noH++; continue; }
    if (!s.basis) { noBasis++; continue; }
    const h = Math.min(1 - H_MIN, Math.max(H_MIN, s.h));
    all.push({ user: r.call, t: r.t, x: Math.log(h / (1 - h)), area: +(s.basis === "area"), ok: +r.ok, db: typeof s.snr === "number" ? s.snr / 10 : null });
  }
  const calls = cap(all);

  const fit = (cs: Call[]) => fitLogistic(cs.map((c) => [c.x, c.area]), cs.map((c) => c.ok));
  const [a, b, d] = fit(calls) as [number, number, number];
  const [pa, pb] = fitLogistic(calls.map((c) => [c.x]), calls.map((c) => c.ok)) as [number, number];
  const said = calls.map((c) => chance([a, b, d], [c.x, c.area]));
  const okRate = mean(calls.map((c) => c.ok));

  // Capped on its own: the dB starts when a program updates, so an operator's earliest calls may carry none.
  const heard = cap(all.filter((c) => c.db !== null));
  const [sa, sb, sd, sc] = (heard.length ? fitLogistic(heard.map((c) => [c.x, c.area, c.db!]), heard.map((c) => c.ok)) : [NaN, NaN, NaN, NaN]) as [number, number, number, number];

  const byUser = new Map<string, Call[]>();
  for (const c of calls) (byUser.get(c.user) ?? byUser.set(c.user, []).get(c.user)!).push(c);
  const users = [...byUser.values()];
  const rnd = mulberry32(SEED);
  const slopes = Array.from({ length: users.length ? RESAMPLES : 0 }, () =>
    fit(users.flatMap(() => users[Math.floor(rnd() * users.length)]!))[1]!,
  ).sort((p, q) => p - q);

  return {
    calls: calls.length,
    users: users.length,
    areaCalls: calls.filter((c) => c.area).length,
    dropped: { conflicting: m.conflicting, notCounted: m.notCounted, noNote: m.noNote, noH, noBasis, capped: all.length - calls.length },
    okRate,
    pooled: [pa, pb],
    own: [a, b],
    area: [a + d, b],
    brier: {
      fit: mean(calls.map((c, i) => (said[i]! - c.ok) ** 2)),
      pooled: mean(calls.map((c) => (chance([pa, pb], [c.x]) - c.ok) ** 2)),
      rate: mean(calls.map((c) => (okRate - c.ok) ** 2)),
    },
    slope: { lo: slopes[Math.floor(0.025 * RESAMPLES)] ?? NaN, hi: slopes[Math.ceil(0.975 * RESAMPLES) - 1] ?? NaN },
    snr: {
      calls: heard.length,
      own: [sa, sb, sc],
      area: [sa + sd, sb, sc],
      brier: {
        fit: mean(heard.map((c) => (chance([sa, sb, sd, sc], [c.x, c.area, c.db!]) - c.ok) ** 2)),
        withoutDb: mean(heard.map((c) => (chance([a, b, d], [c.x, c.area]) - c.ok) ** 2)),
      },
    },
    table: Array.from({ length: 10 }, (_, k) => {
      const i = calls.flatMap((_, j) => (Math.min(9, Math.floor(said[j]! * 10)) === k ? [j] : []));
      return { from: k / 10, calls: i.length, said: mean(i.map((j) => said[j]!)), happened: mean(i.map((j) => calls[j]!.ok)) };
    }),
  };
}

function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
