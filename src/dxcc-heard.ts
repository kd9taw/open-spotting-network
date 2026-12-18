// GET /v0/dxcc/heard: for one Maidenhead field, when each DXCC entity was last heard there by a
// receiver, per band, in the last 25 minutes. From the reports the bridge holds in memory: one
// pass a minute makes every field's figures (src/band-store.ts, src/feed-bridge.ts), and each
// reply is kept at the edge until the next are due. Areas and entities only: no callsign, no
// locator finer than the field, no count. Stations under a removal are left out, as in
// GET /v0/dxcc/next: within about two minutes, as the schema says.
// Each pass is kept as issued by the bridge, once (src/issued.ts); a request writes nothing.
import { NOW_BANDS, fieldCode } from "./bands";
import { DXCC_MODES, HEARD_WINDOW_S, type EntityHeard, type HeardTally } from "./dxcc";
import { NAMES, fieldAndBand } from "./dxcc-next";
import { ATTRIBUTION } from "./intake";

/** How long one pass's figures are used. */
export const HEARD_HELD_S = 60;

/** Why there are no figures. */
export const TEXT = {
  loading: "the server has just started and is still reading its record of the last minutes",
  stopped: "no reports are arriving from the feed",
  failed: "the figures cannot be made just now",
};

/** What the bridge answers for one field. */
export type FieldHeard =
  | { state: "ready"; asOf: number; since: number; nextAsOf: number; heard: EntityHeard[] }
  | { state: "cold" | "stale"; asOf: number | null };

interface Deps {
  bridge: { dxccHeard(field: string): Promise<FieldHeard> };
  cache: Pick<Cache, "match" | "put">;
  now: number;
}

/** GET /v0/dxcc/heard?field=XX[&band=20m]. */
export async function dxccHeard(url: URL, d: Deps): Promise<Response> {
  const asked = fieldAndBand(url);
  if (asked instanceof Response) return asked;
  const { field, band } = asked;
  const key = new Request(new URL(`/v0/dxcc/heard?field=${field}${band ? `&band=${band}` : ""}`, url.origin));
  const kept = await d.cache.match(key);
  if (kept) return kept;
  const got = await d.bridge.dxccHeard(field).catch((e: unknown) => {
    console.error("dxcc/heard:", e instanceof Error ? e.message : String(e));
    return null;
  });
  if (got?.state !== "ready") {
    const why = !got ? TEXT.failed : got.state === "cold" ? TEXT.loading : TEXT.stopped;
    return Response.json({ why, asOf: got?.asOf ?? null }, { status: 503, headers: { "cache-control": "no-store", "retry-after": "60" } });
  }
  const reply = heardReply(got, field, band);
  const age = Math.min(HEARD_HELD_S, Math.max(1, Math.floor(got.nextAsOf - d.now / 1000)));
  const r = Response.json(reply, { headers: { "cache-control": `public, max-age=${age}` } });
  await d.cache.put(key, r.clone());
  return r;
}

/** The reply for one field and band from one pass's figures: all a reply holds, so a kept pass gives every reply it served. */
export function heardReply(got: Extract<FieldHeard, { state: "ready" }>, field: string, band: string | null) {
  const by = new Map<number, EntityHeard[]>();
  for (const h of got.heard) if (band === null || h.band === band) by.set(h.entity, [...(by.get(h.entity) ?? []), h]);
  const order = (h: EntityHeard) => NOW_BANDS.indexOf(h.band as never);
  const latest = (hs: EntityHeard[]) => Math.max(...hs.map((h) => h.last));
  return {
    v: 1,
    asOf: got.asOf,
    nextAsOf: got.nextAsOf,
    since: got.since,
    field,
    band,
    window: HEARD_WINDOW_S / 60,
    modes: DXCC_MODES,
    entities: [...by]
      .sort(([a, x], [b, y]) => latest(y) - latest(x) || a - b)
      .map(([id, hs]) => ({
        id,
        name: NAMES.get(id) ?? null,
        bands: hs.sort((x, y) => order(x) - order(y)).map((h) => ({ band: h.band, last: h.last, receivers: h.several ? "several" : "one" })),
      })),
    attribution: ATTRIBUTION,
  };
}

/**
 * One pass's figures for every field, kept as issued once per pass by the bridge (src/issued.ts):
 * every reply of the pass is heardReply(fieldOf(snapshot, field), field, band).
 */
export function heardSnapshot(tally: Extract<HeardTally, { state: "ready" }>, nextAsOf: number): string {
  const fields = Object.fromEntries([...tally.fields].map(([f, heard]) => [fieldCode(f), heard] as const).sort(([a], [b]) => (a < b ? -1 : 1)));
  return JSON.stringify({ v: 1, asOf: tally.asOf, since: tally.since, nextAsOf, fields });
}

/** A field's figures as the bridge answered them, from a kept snapshot. */
export function fieldOf(snapshot: string, field: string): Extract<FieldHeard, { state: "ready" }> {
  const s = JSON.parse(snapshot) as { asOf: number; since: number; nextAsOf: number; fields: Record<string, EntityHeard[]> };
  return { state: "ready", asOf: s.asOf, since: s.since, nextAsOf: s.nextAsOf, heard: s.fields[field] ?? [] };
}
