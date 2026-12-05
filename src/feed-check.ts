// The feed check (decision 29; docs/poisoning.md, "Attempts that never happened"): was the
// caller of each outcome record reported transmitting on that band and mode, by any
// receiver, around the record's time? Reported beside the verdict, never gating, since a
// weak station can transmit and go unheard. Only type imports, so tools load it under Node.
import type { CallOutcome, StoredOutcome } from "./intake";
import type { Spot } from "./spot";

export type FeedSpot = Pick<Spot, "senderCall" | "band" | "mode" | "rxTime">;

/**
 * Seconds around the record's `t` in which a spot's own receive time counts. `t` is when the
 * operator first called and an attempt lasts up to ten minutes, so the caller is on the air
 * from `t` to at most `t + 600`. A receiver's time is the end of the decode, so it trails the
 * transmission; 60 s before covers the operator's and receivers' clocks being a little off.
 * The feed's own delay does not matter: rxTime is when the receiver heard it, not arrival.
 */
export const WINDOW = { before: 60, after: 600 };

/** The longest part between slashes is the station itself, as the clients, server and gate0 take it. */
const base = (call: string) => call.toUpperCase().split("/").reduce((a, b) => (b.length > a.length ? b : a));

export interface FeedCheck {
  /**
   * The call records whose caller was heard. `attemptKey` from ./gate0 turns them into what
   * `tools/gate0.mjs --confirmed` reads; it is not applied here, to keep this file free of
   * value imports.
   */
  confirmed: CallOutcome[];
  /** Call records looked at (qsy records are not attempts). */
  checked: number;
  /** Records whose caller was heard. */
  confirmedCount: number;
  /** Records whose station called was itself heard on that band and mode in the window: a partial check on "contact made". */
  dxHeard: number;
}

/** One pass over the spots; the records are indexed, so the spots can be streamed. */
export function feedCheck(outcomes: StoredOutcome[], spots: Iterable<FeedSpot>, window = WINDOW): FeedCheck {
  const records = outcomes.map((s) => s.record).filter((r): r is CallOutcome => r.kind === "call");
  const caller = records.map(() => false);
  const dx = records.map(() => false);
  const index = new Map<string, { i: number; side: boolean[] }[]>();
  const add = (call: string, r: CallOutcome, i: number, side: boolean[]) => {
    const k = `${base(call)} ${r.band} ${r.mode}`;
    (index.get(k) ?? index.set(k, []).get(k)!).push({ i, side });
  };
  records.forEach((r, i) => {
    add(r.call, r, i, caller);
    add(r.dx, r, i, dx);
  });

  for (const s of spots) {
    const hits = index.get(`${base(s.senderCall)} ${s.band} ${s.mode}`);
    if (!hits) continue;
    for (const { i, side } of hits) {
      const t = records[i]!.t;
      if (s.rxTime >= t - window.before && s.rxTime <= t + window.after) side[i] = true;
    }
  }

  const confirmed = records.filter((_, i) => caller[i]);
  return { confirmed, checked: records.length, confirmedCount: confirmed.length, dxHeard: dx.filter(Boolean).length };
}
