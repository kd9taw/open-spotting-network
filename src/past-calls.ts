// Past calls from the decode history (decisions 206, 212 and 213): which stations an operator
// called in the past and whether a contact followed, worked out on the server from the history
// they sent, by the OSN Companion's own rules (crates/osn-replay, built as WebAssembly by
// tools/build-replay-wasm.sh). The history object (src/heard-object.ts) holds them, works them
// out a day at a time from its alarm, and deletes them on a removal; nothing public reads them,
// and the Gate 0 grader, the score fit and GET /v0/stats never reach them
// (test/past-calls.test.ts).
//
// A day is worked out only from a complete copy of it in format 2, where every transmitting
// slot carries what was sent. Format 1 (0.4.0) carries no text, and a format-2 day sent with
// "Send contact outcomes" off has transmissions without text: no call is inferred from either.
// A day whose sender left decodes out because their band was not certain (`left`) gives none
// too, since a missing RR73 would turn a contact into a failure (decision 206); for the same
// reason, when the hour read of a day either side left decodes out or has a transmission
// without text, the calls that hang on that hour (begun within an hour of that side) are left
// out of the day. Only their
// RR73, RRR or 73 to the operator makes a contact; no log is read, so every past call is marked
// `log: false` (decision 212). The rules read the day, the end of the day before and the start
// of the day after, so calls across 00:00 UTC come out as live.
//
// Checked here, with no platform in reach (test/core-portable.test.ts).

/**
 * The rules' version: osn-replay's version and a hash of the sources of the rules, osn-replay
 * and every crate it reaches by path (test/past-calls.test.ts computes it and fails until this
 * is set to it). Each day's row records it, and a day worked out by other rules is worked out
 * again.
 */
export const RULES = "osn-replay/0.1.0+32c2e60e876a";
/**
 * At most this much history (bytes of JSON lines) goes to the rules for one day. The module's
 * memory is about 4.6 times its input and never shrinks (review of step 3), and the object has
 * 128 MB in all: a day past this is recorded as "too large" and not worked out.
 */
export const PAST_CALLS_MAX_INPUT = 8 * 1024 * 1024;
/** A callsign's days are worked out once it has sent no history for this long. */
export const PAST_CALLS_QUIET_MS = 10 * 60_000;
/**
 * A day whose parts cannot be read is tried this many times, PAST_CALLS_QUIET_MS apart, then
 * recorded as "part unreadable" until it is marked again. Meanwhile the callsign's other days
 * go on.
 */
export const PAST_CALLS_TRIES = 6;
/**
 * Read from each neighbouring day: more than the rules look back (osn-replay's WARM_S, 30
 * minutes) or on (SETTLE_S, 15 minutes). The module itself cuts the exact window.
 */
const EDGE_S = 3600;

/** Why a format-2 day gives no past calls. */
export type NotWorkedOut = "no transmission text" | "decodes left out" | "too large" | "part unreadable" | `rules failed: ${string}` | `not stored: ${string}`;

interface Slot {
  t: number;
  tx?: boolean;
  msg?: unknown;
}

/**
 * A part of a day either side of the day from `from` (Unix seconds), cut to its slots within an
 * hour of that day: what of it the rules read, and whether that is `short` of what happened (the
 * day left decodes out, or a transmission in the hour has no text). Cut part by
 * part as each is read, so a neighbour day of any size is never held whole.
 */
export function edgeLines(text: string, from: number): { lines: string[]; short: boolean } {
  const [start, end] = [from - EDGE_S, from + 86_400 + EDGE_S];
  const lines: string[] = [];
  let short = false;
  for (const line of text.split("\n")) {
    if (!line) continue;
    const batch = JSON.parse(line) as { left?: number; slots: Slot[] };
    // `left` is the day's, on every batch of it: the hour read may be what was left out.
    if ((batch.left ?? 0) > 0) short = true;
    const slots = batch.slots.filter((s) => s.t >= start && s.t < end);
    if (!slots.length) continue;
    if (slots.some((s) => s.tx && typeof s.msg !== "string")) short = true;
    lines.push(JSON.stringify({ ...batch, slots }));
  }
  return { lines, short };
}

/**
 * The calls of the day from `from` without those that hang on an hour read short (edgeLines) of
 * the day `before` or `after` it: a call looks back at most WARM_S and settles within SETTLE_S,
 * both within EDGE_S, so only calls begun within EDGE_S of that side can.
 */
export function withoutShortEdges(calls: Record<string, unknown>[], from: number, short: { before: boolean; after: boolean }): Record<string, unknown>[] {
  return calls.filter((c) => !(short.before && (c.t as number) < from + EDGE_S) && !(short.after && (c.t as number) >= from + 86_400 - EDGE_S));
}

/**
 * What the rules are given for a day: its own parts' lines and the `edges` of the days either
 * side (edgeLines). Or why the day gives none, or `tx: 0` when the operator sent nothing that
 * day (no call can begin in it).
 */
export function dayInput(own: string[], edges: string[]): { input: Uint8Array; tx: number } | { why: NotWorkedOut } | { tx: 0 } {
  const lines: string[] = [];
  let tx = 0;
  for (const text of own) {
    for (const line of text.split("\n")) {
      if (!line) continue;
      const batch = JSON.parse(line) as { left?: number; slots: Slot[] };
      if ((batch.left ?? 0) > 0) return { why: "decodes left out" };
      for (const s of batch.slots) {
        if (!s.tx) continue;
        if (typeof s.msg !== "string") return { why: "no transmission text" };
        tx++;
      }
      lines.push(line);
    }
  }
  if (!tx) return { tx: 0 };
  const input = new TextEncoder().encode([...lines, ...edges].join("\n"));
  return input.length > PAST_CALLS_MAX_INPUT ? { why: "too large" } : { input, tx };
}

/**
 * The calls that began in the day from `from` to `from + 86,400`, by the rules in `module`, each
 * marked `hist: true` and `log: false`; or why not. Every day gets an instance of its own, so a
 * trap (after which an instance stays broken) never reaches another day, and the memory of a
 * day is let go with its instance.
 */
export async function runRules(module: WebAssembly.Module, input: Uint8Array, from: number): Promise<{ calls: Record<string, unknown>[] } | { why: NotWorkedOut }> {
  try {
    const instance = (await WebAssembly.instantiate(module, {})) as WebAssembly.Instance;
    const { memory, alloc, replay } = instance.exports as { memory: WebAssembly.Memory; alloc: (n: number) => number; replay: (from: number, to: number) => number };
    const at = alloc(input.length);
    new Uint8Array(memory.buffer, at, input.length).set(input);
    const out = replay(from, from + 86_400);
    const length = new DataView(memory.buffer).getUint32(out, true);
    const got = JSON.parse(new TextDecoder().decode(new Uint8Array(memory.buffer, out + 4, length))) as { calls?: Record<string, unknown>[]; error?: string };
    if (got.error !== undefined || !got.calls) return { why: `rules failed: ${String(got.error).slice(0, 200)}` };
    return { calls: got.calls.map((c) => ({ ...c, hist: true, log: false })) };
  } catch (e) {
    return { why: `rules failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}` };
  }
}
