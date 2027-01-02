// GET /v0/bands/world: the band figures of every area in one reply, for a picture of the whole
// world. Made from the document GET /v0/bands/now is made from (src/bands-now.ts), only the
// links that are open or have an even chance, with the receivers GET /v0/reach counted by area
// (src/reach.ts). Numbers only: bands by index in `bands`, areas by fieldIndex().

import { NOW_BANDS, QUARTER_MS, cellParts } from "./bands";
import { BANDS_NOW_KEY, BEST_MIN, STALE_MS, type BandsDoc, type Bucket } from "./bands-now";
import { figures, readJson, unavailable } from "./front-page";
import { ATTRIBUTION } from "./intake";
import { REACH_NOW_KEY, type ReachDoc } from "./reach";
import { FLOOR } from "./stats";

export interface WorldReply {
  v: 1;
  asOf: number;
  /** When the next figures are due, Unix seconds. */
  nextAsOf: number;
  measured: boolean;
  /** As BandsDoc's: absent otherwise. */
  reduced?: true;
  bands: string[];
  /** from, to, band, open (1 or 0), chance for the next hour in percent (-1: none given); repeated */
  rows: number[];
  /**
   * band, field, receivers in the hour; repeated. `asOf` is its own time, which can differ from the
   * reply's asOf; go by this one. Null when that hour was not measured, is too old or cannot be read.
   */
  receivers: { asOf: number; rows: number[] } | null;
  /** No count under this is given. */
  floor: number;
  attribution: typeof ATTRIBUTION;
}

export function worldReply(doc: BandsDoc, reach: ReachDoc | null): WorldReply {
  const rows: number[] = [];
  for (const [cell, open, next] of doc.cells) {
    if (open !== true && (next === null || next < BEST_MIN)) continue;
    const { band, from, to } = cellParts(cell);
    rows.push(from, to, band, open === true ? 1 : 0, next === null ? -1 : Math.round(next * 100));
  }
  return {
    v: 1,
    asOf: doc.asOf,
    nextAsOf: doc.asOf + QUARTER_MS / 1000,
    measured: doc.measured,
    ...(doc.reduced && { reduced: true }),
    bands: [...NOW_BANDS],
    rows,
    receivers: reach?.measured ? { asOf: reach.asOf, rows: receiverRows(reach) } : null,
    floor: FLOOR,
    attribution: ATTRIBUTION,
  };
}

function receiverRows(reach: ReachDoc): number[] {
  const rows: number[] = [];
  NOW_BANDS.forEach((name, band) => {
    const r = reach.bands[name]?.receivers ?? [];
    for (let i = 0; i < r.length; i += 3) if (r[i + 1]! >= FLOOR) rows.push(band, r[i]!, r[i + 1]!);
  });
  return rows;
}

/** GET /v0/bands/world. Kept at the edge until the next document is due; age and refusals as bandsNow(). */
export async function bandsWorld(url: URL, d: { bucket: Bucket; cache: Pick<Cache, "match" | "put">; now: number }): Promise<Response> {
  const key = new Request(new URL("/v0/bands/world", url.origin));
  const kept = await d.cache.match(key);
  if (kept) return kept;
  const doc = await readJson<BandsDoc>(d.bucket, BANDS_NOW_KEY);
  if (!doc) return unavailable("no band figures yet", null);
  const old = (asOf: number) => d.now - asOf * 1000 > STALE_MS;
  if (old(doc.asOf)) return unavailable("the band figures are out of date", doc.asOf);
  // The bands stand without the receivers: when those cannot be read, or GET /v0/reach would refuse them as out of date.
  const reach = await readJson<ReachDoc>(d.bucket, REACH_NOW_KEY).catch((e: unknown) => {
    console.error(`front page: reading ${REACH_NOW_KEY} failed:`, e instanceof Error ? e.message : String(e));
    return null;
  });
  const reply = figures(worldReply(doc, reach && !old(reach.asOf) ? reach : null), doc.asOf * 1000 + QUARTER_MS, d.now, 900);
  await d.cache.put(key, reply.clone());
  return reply;
}
