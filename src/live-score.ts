// The live score's first half: how likely is a station to decode an operator in the next
// while, from who decoded whom in the last window of reports? Measured offline by
// tools/live-fit.mjs on the capture, and run by the server on what it holds in memory;
// both go through this file, so the server computes what was measured. No imports of
// values, so tools load it under Node.

/** One reception report, as far as this needs it. */
export interface Heard {
  sender: string;
  receiver: string;
  senderCell: string;
  receiverCell: string;
}

/** The area a locator falls in: a four-character square halved each way. */
export const cell = (grid: string) => grid.slice(0, 2).toUpperCase() + (grid[2]! < "5" ? 0 : 1) + (grid[3]! < "5" ? 0 : 1);

/** Every share is pulled towards the overall rate, as if it also had this many average pairs. */
const PRIOR = 20;

export interface Summary {
  /** The share of all sender-receiver pairs that decoded. */
  rate: number;
  /** Who transmitted and who received, with the area each was in. */
  senders: Map<string, string>;
  receivers: Map<string, string>;
  /** `sender|receiver` for each pair that decoded. */
  pairs: Set<string>;
  /** The share of pairs from one area to another that decoded. */
  path(from: string, to: string): number;
  /** The share of active receivers that decoded this sender. The overall rate if it did not transmit. */
  heardBy(sender: string): number;
  /** The share of active senders this receiver decoded. The overall rate if it does not report. */
  hears(receiver: string): number;
}

export function summarise(rows: Iterable<Heard>): Summary {
  const senders = new Map<string, string>(), receivers = new Map<string, string>(), pairs = new Set<string>();
  const reach = new Map<string, number>(), haul = new Map<string, number>(), heard = new Map<string, number>();
  const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  for (const r of rows) {
    senders.set(r.sender, r.senderCell);
    receivers.set(r.receiver, r.receiverCell);
    const pair = `${r.sender}|${r.receiver}`;
    if (pairs.has(pair)) continue;
    pairs.add(pair);
    bump(reach, r.sender);
    bump(haul, r.receiver);
  }
  // A station that moved between areas in the window counts where it was last.
  for (const pair of pairs) {
    const [s, r] = pair.split("|") as [string, string];
    bump(heard, `${senders.get(s)}>${receivers.get(r)}`);
  }
  const perCell = (m: Map<string, string>) => {
    const c = new Map<string, number>();
    for (const v of m.values()) bump(c, v);
    return c;
  };
  const nS = perCell(senders), nR = perCell(receivers);
  const rate = pairs.size / Math.max(1, senders.size * receivers.size);
  return {
    rate, senders, receivers, pairs,
    path: (a, b) => ((heard.get(`${a}>${b}`) ?? 0) + PRIOR * rate) / ((nS.get(a) ?? 0) * (nR.get(b) ?? 0) + PRIOR),
    heardBy: (s) => ((reach.get(s) ?? 0) + PRIOR * rate) / ((reach.has(s) ? receivers.size : 0) + PRIOR),
    hears: (r) => ((haul.get(r) ?? 0) + PRIOR * rate) / ((haul.has(r) ? senders.size : 0) + PRIOR),
  };
}

/**
 * One fitted curve: a constant, then a weight for each input in log-odds; and a table
 * that corrects what the curve says to what happened when it said it, at 0, 5, ... 100%.
 */
export interface Curve {
  weights: number[];
  table: number[];
}

/** `own` takes the path, the operator's reach and the station's own reception; `area` the first two. */
export interface Curves {
  own: Curve;
  area: Curve;
}

/** Log-odds, kept finite when a share is exactly 0 or 1. */
export const logit = (p: number) => {
  const q = Math.min(1 - 1e-6, Math.max(1e-6, p));
  return Math.log(q / (1 - q));
};

/** The inputs for one sender and one receiver, in the order the curves take them. */
export function inputs(s: Omit<Summary, "pairs">, sender: string, senderCell: string, receiver: string, receiverCell: string): number[] {
  return [logit(s.path(senderCell, receiverCell)), logit(s.heardBy(sender)), logit(s.hears(receiver))];
}

/** What the weights alone say, before correction. */
export function straight(weights: number[], x: number[]): number {
  let z = weights[0] ?? 0;
  for (let i = 0; i + 1 < weights.length; i++) z += weights[i + 1]! * x[i]!;
  return 1 / (1 + Math.exp(-z));
}

/** The table's value at `p`, on a straight line between its two nearest points. */
export function corrected(table: number[], p: number): number {
  const at = Math.min(1, Math.max(0, p)) * (table.length - 1);
  const i = Math.min(table.length - 2, Math.floor(at));
  return table[i]! + (table[i + 1]! - table[i]!) * (at - i);
}

/**
 * The table for a curve: at each of 21 levels, the share that happened among the cases
 * the curve put nearest that level. A level with no cases takes its neighbours' line, and
 * the table is made never to fall as confidence rises.
 */
export function correction(said: ArrayLike<number>, happened: ArrayLike<number>, points = 21): number[] {
  const n = new Array<number>(points).fill(0), yes = new Array<number>(points).fill(0);
  for (let k = 0; k < said.length; k++) {
    const i = Math.round(said[k]! * (points - 1));
    n[i]!++;
    yes[i]! += happened[k]!;
  }
  // Neighbouring levels that are out of order are pooled until none is.
  const blocks: { n: number; yes: number; from: number; to: number }[] = [];
  for (let i = 0; i < points; i++) {
    if (n[i] === 0) continue;
    blocks.push({ n: n[i]!, yes: yes[i]!, from: i, to: i });
    while (blocks.length > 1 && blocks.at(-2)!.yes / blocks.at(-2)!.n > blocks.at(-1)!.yes / blocks.at(-1)!.n) {
      const b = blocks.pop()!, a = blocks.at(-1)!;
      a.n += b.n; a.yes += b.yes; a.to = b.to;
    }
  }
  const known = blocks.flatMap((b) => Array.from({ length: b.to - b.from + 1 }, (_, j) => ({ i: b.from + j, v: b.yes / b.n })).filter((q) => n[q.i]! > 0));
  if (known.length === 0) return Array.from({ length: points }, (_, i) => i / (points - 1));
  return Array.from({ length: points }, (_, i) => {
    const hi = known.find((q) => q.i >= i), lo = known.filter((q) => q.i <= i).pop();
    if (!lo) return hi!.v;
    if (!hi) return lo.v;
    return hi.i === lo.i ? lo.v : lo.v + ((hi.v - lo.v) * (i - lo.i)) / (hi.i - lo.i);
  });
}

export const curve = (c: Curve, x: number[]) => corrected(c.table, straight(c.weights, x));

/**
 * How likely `dx` is to decode `me`, and what that rests on: the station's own reception
 * reports, or only its area's. Null when nobody has reported `dx` either way, since then
 * even its area is unknown.
 */
export function hearsYou(s: Omit<Summary, "pairs">, curves: Curves, me: { call: string; cell: string }, dx: string): { h: number; basis: "own" | "area"; x: number[] } | null {
  const call = me.call.toUpperCase(), station = dx.toUpperCase();
  const own = s.receivers.get(station);
  const where = own ?? s.senders.get(station);
  if (where === undefined) return null;
  const x = inputs(s, call, me.cell, station, where);
  // The inputs go back too: kept beside the estimate, they let a later curve be applied.
  return own === undefined ? { h: curve(curves.area, x), basis: "area", x } : { h: curve(curves.own, x), basis: "own", x };
}
