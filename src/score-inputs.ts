// Score version 1's spot inputs (inputs 5 to 11 of the frozen test, validation SPEC.md, and
// the dx's place they need), as pure rules over the spots the store picked out. The store
// (src/band-store.ts) finds the spots; replaying the capture goes through the same store and
// these same rules, so what is measured offline is what the server computes. Then the called
// station's history (inputs 12 to 14) from call records, and the form all fourteen are kept in
// beside a copy's scores (decision 154).
import { attemptKey, base, type NoteScore } from "./gate0";
import type { CallOutcome } from "./intake";
import { logit } from "./live-score";

/** The bands the study read; a request on any other has all these inputs missing. */
export const INPUT_BANDS: ReadonlySet<string> = new Set(["160m", "80m", "60m", "40m", "30m", "20m", "17m", "15m", "12m", "10m", "6m", "2m"]);
/** Only these modes' spots count, on any of the bands above. The request's own mode is not matched. */
export const INPUT_MODES: ReadonlySet<string> = new Set(["FT8", "FT4"]);
/** Seconds of spots most inputs read: a spot counts if its row's second is in (Ti - 1800, Ti]. */
export const WINDOW_S = 1800;
/** The dx's median dB reads (Ti - 900, Ti]. */
export const DX_SNR_S = 900;
/** The dx's place is its latest locator in (Ti - 7200, Ti]. */
export const PLACE_S = 7200;
const NEAR_KM = 1500;
/**
 * Once the bridge has said who hears the operator, the Worker waits this long for the inputs and
 * then answers without them. It bounds that wait only: work in the bridge delays every request
 * there, so a request's work is kept small (BandStore.inputsNow).
 */
export const INPUTS_WAIT_MS = 1000;

export interface SpotInputs {
  ops_snr_med: number | null;
  ops_near1500_snr: number | null;
  ops_near1500_n: number | null;
  dx_heard_me30: number | null;
  dx_heard_me_snr: number | null;
  dxs_snr_med: number | null;
  dxs_n30: number | null;
}

/** Every input missing: a band outside INPUT_BANDS. */
export const MISSING: SpotInputs = {
  ops_snr_med: null, ops_near1500_snr: null, ops_near1500_n: null, dx_heard_me30: null, dx_heard_me_snr: null, dxs_snr_med: null, dxs_n30: null,
};

const LOCATOR = /^[A-R]{2}[0-9]{2}/i;

/** A 4-character square as one number (field, then square), or null when the text is no locator. */
export function squareId(grid: string): number | null {
  if (!LOCATOR.test(grid)) return null;
  const g = grid.toUpperCase();
  return ((g.charCodeAt(0) - 65) * 18 + (g.charCodeAt(1) - 65)) * 100 + Number(g.slice(2, 4));
}

/** The centre of a square, in degrees. */
function centre(id: number): { lat: number; lon: number } {
  const field = Math.floor(id / 100), sq = id % 100;
  return { lat: (field % 18) * 10 - 90 + (sq % 10) + 0.5, lon: Math.floor(field / 18) * 20 - 180 + Math.floor(sq / 10) * 2 + 1 };
}

/** Great-circle distance between two squares' centres, on a sphere of 6,371 km, worked as the study's `dist`. */
export function km(a: number, b: number): number {
  const p = centre(a), q = centre(b);
  const r = Math.PI / 180;
  const p1 = p.lat * r, p2 = q.lat * r, dl = (q.lon - p.lon) * r;
  const h = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
}

/** The middle value, or the mean of the middle two. */
export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** A station's latest locator in one role: its row's second and square. */
export type Seen = { s: number; square: number };

/**
 * The dx's place: its latest locator as sender or receiver, if it is in (Ti - 7200, Ti]. Each
 * role holds its latest spot; within one second, the larger square number wins.
 */
export function place(asSender: Seen | undefined, asReceiver: Seen | undefined, Ti: number): number | null {
  const ok = (x: Seen | undefined) => (x && x.s > Ti - PLACE_S ? x : undefined);
  const a = ok(asSender), b = ok(asReceiver);
  if (!a || !b) return (a ?? b)?.square ?? null;
  return a.s !== b.s ? (a.s > b.s ? a : b).square : Math.max(a.square, b.square);
}

/** The operator's spots as sender on the band, in the 30-minute window. */
export interface OperatorSpots {
  /** The median of their dB; null without any. */
  snr: number | null;
  /** By the receiver's square: the best dB, and the receivers as written (name numbers). */
  squares: Map<number, { best: number; receivers: Set<number> }>;
}

/** What the store found for one dx on the band. */
export interface DxSpots {
  place: number | null;
  /** Its reports of the operator, as receiver, in 30 minutes. */
  heardMe: number[];
  /** The median dB of the spots it sent in the last 900 s; null without any. */
  sentSnr15: number | null;
  /** Distinct receivers (as written) of the spots it sent in 30 minutes. */
  receivers30: number;
}

export function spotInputs(op: OperatorSpots, dx: DxSpots): SpotInputs {
  let nearSnr: number | null = null, nearN: number | null = null;
  if (dx.place !== null) {
    const near = new Set<number>();
    for (const [sq, at] of op.squares) {
      if (km(dx.place, sq) >= NEAR_KM) continue;
      for (const r of at.receivers) near.add(r);
      nearSnr = nearSnr === null ? at.best : Math.max(nearSnr, at.best);
    }
    nearN = Math.log1p(near.size);
  }
  return {
    ops_snr_med: op.snr,
    ops_near1500_snr: nearSnr,
    ops_near1500_n: nearN,
    dx_heard_me30: dx.heardMe.length ? 1 : 0,
    dx_heard_me_snr: dx.heardMe.length ? Math.max(...dx.heardMe) : null,
    dxs_snr_med: dx.sentSnr15,
    dxs_n30: Math.log1p(dx.receivers30),
  };
}

/** Calls to one station by other operators, as a request could know them: how many, how many made a contact, how many in the 600 s before. */
export interface CalledBefore {
  n: number;
  ok: number;
  n10m: number;
}

/**
 * Inputs 12 to 14's counts for a request by `call` answered at `T` (ms, the copy's `at`), from
 * the records held of calls to one station, by their base callsigns: those stored before T and
 * made before T, by another operator, `init` not "cq", two or more transmissions. The test
 * callsign's are left out, and so are records that disagree about one call (decision 43), as
 * far as they had come by T.
 */
export function calledBefore(records: { at: number; record: CallOutcome }[], call: string, T: number): CalledBefore {
  const op = base(call), key = new Map<string, number>();
  const held = records.filter(({ at, record: r }) => at < T && base(r.call) !== "Q0TEST");
  // The server refuses a record the same in every field, so a second with the same key disagrees.
  for (const { record: r } of held) key.set(attemptKey(r), (key.get(attemptKey(r)) ?? 0) + 1);
  const out = { n: 0, ok: 0, n10m: 0 };
  for (const { record: r } of held) {
    if (r.t * 1000 >= T || base(r.call) === op || r.init === "cq" || r.ntx < 2 || key.get(attemptKey(r))! > 1) continue;
    out.n++;
    if (r.ok) out.ok++;
    if (r.t * 1000 > T - 600_000) out.n10m++;
  }
  return out;
}

/**
 * One call record as the running counts of the history hold it (decision 226 (b)): the station
 * called and the caller by base callsign, the callsign as stored (a removal request names it), its
 * attempt key, its time in ms as calledBefore compares it (null where that is not a number), and
 * whether it counts and made a contact. None for the test callsign's, which calledBefore never
 * holds, nor for a record without a station called, which the index of called stations never had.
 */
export interface CountedCall {
  dx: string;
  caller: string;
  call: string;
  key: string;
  ms: number | null;
  counts: 0 | 1;
  ok: 0 | 1;
}

export function countedCall(r: CallOutcome): CountedCall | null {
  if (r.dx == null || base(r.call) === "Q0TEST") return null;
  const ms = r.t * 1000;
  return { dx: base(r.dx), caller: base(r.call), call: r.call, key: attemptKey(r), ms: Number.isNaN(ms) ? null : ms, counts: r.init === "cq" || r.ntx < 2 ? 0 : 1, ok: r.ok ? 1 : 0 };
}

/**
 * What the records of one attempt key add to calledBefore's n and ok when all of them are held and
 * made more than 600 s before the request: one call when it is alone and counts, else none
 * (decision 43). The running counts are this summed over every attempt key.
 */
export function keyCounts(records: { counts: number; ok: number }[]): { n: number; ok: number } {
  return records.length === 1 && records[0]!.counts ? { n: 1, ok: records[0]!.ok } : { n: 0, ok: 0 };
}

/** Inputs 1 to 14 of the frozen test's SPEC.md, in its order. */
export const INPUTS = [
  "x", "area", "db", "x_db", "ops_snr_med", "ops_near1500_snr", "ops_near1500_n", "dx_heard_me30", "dx_heard_me_snr", "dxs_snr_med", "dxs_n30",
  "dx_rate", "dx_prev_n_l", "dx_calls_10m",
] as const;

/**
 * Whether the history could be given: not while records already stored are still being counted
 * ("filling"), nor after a fault. ("over", the most records read for one request, was given
 * before the running counts of decision 226 and is no longer.)
 */
export type HistoryState = "ready" | "filling" | "failed";

/**
 * The inputs kept with a copy, beside its scores and not in them: a score's entry is hashed
 * into the fingerprint chain whole (src/fingerprints.ts) and goes to the fit and the graders.
 */
export interface KeptInputs {
  /** The second the bridge answered at and the newest capture row it held: with the capture, all it takes to work the spot inputs out again. */
  at: number | null;
  row: number | null;
  /** The window's state (WindowState, src/band-store.ts), "busy" when too many requests were waiting for a reload, or "failed" when the bridge did not answer. Inputs 5 to 11 are null unless it is "ready". */
  window: "ready" | "cold" | "short" | "stale" | "busy" | "failed";
  /** Inputs 12 to 14 are null unless it is "ready". */
  history: HistoryState;
  /**
   * By base callsign, so that an entry is found however the scores are cut: inputs 5 to 11,
   * then the history's n, ok and n10m. Receivers are kept as counts, not as ln(1 + count).
   * Inputs 1 to 4 are not here: the score's own h, basis and snr give them (inputsOf).
   */
  of: Record<string, (number | null)[]>;
}

const count = (ln1p: number | null) => (ln1p === null ? null : Math.round(Math.expm1(ln1p)));
const ln1p = (n: number | null) => (n === null ? null : Math.log1p(n));

/** The bridge's answer for a request's stations, in their order, and the second it is as of. */
export type SpotsAnswer = { at: number; state: KeptInputs["window"]; row: number | null; inputs: (SpotInputs | null)[] };

export function keepInputs(
  targets: string[], spots: SpotsAnswer | undefined,
  history: { state: HistoryState; of?: Map<string, CalledBefore> },
): KeptInputs {
  const of: KeptInputs["of"] = {};
  targets.forEach((t, i) => {
    const s = spots?.inputs[i] ?? MISSING, h = history.of?.get(base(t));
    of[base(t)] = [
      s.ops_snr_med, s.ops_near1500_snr, count(s.ops_near1500_n), s.dx_heard_me30, s.dx_heard_me_snr, s.dxs_snr_med, count(s.dxs_n30),
      h?.n ?? null, h?.ok ?? null, h?.n10m ?? null,
    ];
  });
  return { at: spots?.at ?? null, row: spots?.row ?? null, window: spots?.state ?? "failed", history: history.state, of };
}

/**
 * A copy's stored note as its operator is given it (Outcomes.exportRows): without the history's
 * state and its n, ok and n10m, which count other operators' calls (the owner's call of
 * 2026-12-19). Only a note with inputs is parsed; any other is given as stored. Inside a string
 * the quotes are escaped, so the text looked for is always a key.
 */
export function operatorsNote(note: string): string {
  if (!note.includes('"inputs":')) return note;
  const copy = JSON.parse(note) as { inputs: Partial<KeptInputs> & Pick<KeptInputs, "of"> };
  delete copy.inputs.history;
  for (const values of Object.values(copy.inputs.of)) values.length = 7;
  return JSON.stringify(copy);
}

/** Inputs 1 to 14 (INPUTS) of one station of a copy, null where missing. A score without h has no x. */
export function inputsOf(score: NoteScore, kept: KeptInputs): (number | null)[] {
  const x = typeof score.h === "number" ? logit(score.h) : null, db = typeof score.snr === "number" ? score.snr / 10 : null;
  const [opMed, nearSnr, nearN, heardMe, heardMeSnr, dxMed, dxN, n, ok, n10m] = (kept.of[base(score.call)] ?? Array(10).fill(null)) as [
    number | null, number | null, number | null, number | null, number | null, number | null, number | null, number | null, number | null, number | null];
  return [
    x, score.basis ? +(score.basis === "area") : null, db, x === null || db === null ? null : x * db,
    opMed, nearSnr, ln1p(nearN), heardMe, heardMeSnr, dxMed, ln1p(dxN),
    n === null ? null : (ok! + 2.5) / (n + 5), ln1p(n), n10m,
  ];
}
