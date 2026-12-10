// Timing lines for Workers Logs, to find where a score request's time goes on its way
// through the Outcomes object and the feed bridge. One JSON object per line with a fixed
// `msg`. Counts, durations and the scored band and mode only: never a callsign or locator,
// whatever the request held.

import { SCORED_BANDS, SCORED_MODES } from "./score-curves";

type Figure = number | boolean | null;

/** Eight random hex digits, to join the Worker's line for a request to the bridge's. */
export function timingId(): string {
  return [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function timingRecord(
  head: { msg: "hearsYou-timing" | "tick-timing" | "admitScore-timing" | "answerScore-timing"; side?: "worker" | "bridge" | "outcomes"; id?: unknown; ask?: { band: unknown; mode: unknown; targets: unknown } },
  figures: Record<string, Figure>,
): Record<string, string | Figure> {
  const out: Record<string, string | Figure> = { msg: head.msg };
  if (head.side) out.side = head.side;
  if (head.id !== undefined) out.id = typeof head.id === "string" && /^[0-9a-f]{8}$/.test(head.id) ? head.id : null;
  if (head.ask) {
    // Only a band and mode from the scored lists are named; anything else a request sent is "other".
    out.band = typeof head.ask.band === "string" && SCORED_BANDS.has(head.ask.band) ? head.ask.band : "other";
    out.mode = typeof head.ask.mode === "string" && SCORED_MODES.has(head.ask.mode) ? head.ask.mode : "other";
    out.targets = Array.isArray(head.ask.targets) ? head.ask.targets.length : null;
  }
  for (const [k, v] of Object.entries(figures)) {
    if (v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) out[k] = v;
  }
  return out;
}
