// GET /v0/reach: for a station sending FT8 from one square on one band, by
// receiving field, the chance that a receiver there reports it in the next 60 minutes, given
// that it transmits and is reported by someone. Areas and counts only: the request takes no
// callsign and the reply names no station.
//
// The bands cron (src/bands-now.ts) makes the inputs, a small document of counts by field,
// from the quarters it already holds (fieldCounts, then storeReach); each request runs the
// trees on it. The same code serves the fit and its held-out check (tools/reach/), so what
// was checked is what runs.

import { DAY_MS, HOUR_MS, NOW_BANDS, QUARTER_MS, cellParts, chance, fieldCode, fieldIndex, type QuarterJson, type Tree, type Window } from "./bands";
import type { Bucket } from "./bands-now";
import { ATTRIBUTION } from "./intake";
import { keepIssued } from "./issued";
import { attempt, putThrice } from "./r2-retry";
import { FLOOR } from "./stats";

/** The field model's inputs, in order (src/reach-model.json): areas and counts, and positions. */
export const FIELD_FEATURES = ["a60", "a15", "n60", "n15", "r60", "r15", "aY", "nrec60", "nrec15", "band", "ut", "lt_r", "dist", "slat", "slon", "lt_s"] as const;
/** The offset model's (src/reach-offset-model.json): the same, then the card figure and whether there is one. */
export const OFFSET_FEATURES = [...FIELD_FEATURES, "off", "has"] as const;
/** Past this age the inputs are not "now": three quarters, so two missed runs in a row. */
export const STALE_MS = 45 * 60_000;
/**
 * The fit cuts of the two shipped models (src/reach-model.json, src/reach-offset-model.json),
 * kept with each issued inputs document (src/issued.ts) so a kept reply can be made again with
 * the right models. Here, not read from the files: the cron never loads the 7.5 MB of trees.
 * test/reach.test.ts fails when a model is changed and these are not.
 */
export const REACH_CUTS = { field: "2026-12-12T00:00:00Z", offset: "2026-12-12T00:00:00Z" };
/** Each run's inputs are kept this long, for the live grading. */
export const INPUTS_KEPT_MS = 8 * DAY_MS;
/** The offset a request may give, dB either way. */
export const MAX_OFFSET = 30;
export const REACH_NOW_KEY = "reach/now.json";
export const inputsKey = (asOf: number) => `reach/in/${asOf}.json`;
const FIELDS = 18 * 18;
// ASCII only, checked before capitals: "ı".toUpperCase() is "I".
const SQUARE = /^[A-Ra-r]{2}([0-9]{2})?$/;
const OFFSET = /^-?[0-9]{1,2}(\.[0-9])?$/;
const READ = ["square", "band", "offset"];

/** Every text a program or person reads here. */
export const WHY = {
  square: "square: must be a Maidenhead field or four-character locator, such as EN or EN52",
  band: `band: must be one of ${NOW_BANDS.join(", ")}`,
  offset: `offset: must be a number from -${MAX_OFFSET} to ${MAX_OFFSET} (dB), or none`,
  params: "only square, band and offset are read, each once",
  none: "no reach figures yet",
  stale: "the reach figures are out of date",
  models: "the reach figures cannot be made just now",
};

export interface ReachModel {
  /** Must equal FIELD_FEATURES or OFFSET_FEATURES. */
  features: string[];
  /** The fit's cut, ISO time. */
  cut: string;
  trees: Tree[];
}
export interface ReachModels {
  /** The trees fitted without yesterday's hour, for when it is not held; absent on the full ones. */
  reduced?: true;
  field: ReachModel;
  offset: ReachModel;
}

/** Checks each model's features against this code's lists: the Worker throws at load on a mismatch. */
export function reachModels(field: ReachModel, offset: ReachModel): ReachModels {
  if (field.features.join() !== FIELD_FEATURES.join()) throw new Error("reach: the field model's features are not this code's");
  if (offset.features.join() !== OFFSET_FEATURES.join()) throw new Error("reach: the offset model's features are not this code's");
  return { field, offset };
}

/** Per band, distinct senders by their field and receivers by theirs, over the hour and its newest quarter. */
export interface FieldCounts {
  end: number;
  /** band index, [field, hour, quarter] repeated for senders, the same for receivers */
  bands: [band: number, senders: number[], receivers: number[]][];
}

/**
 * Counts each station once per band and field however many cells and quarters it is in, from
 * the quarters ending in the hour to `now`. Read before the run lets its quarters go; only
 * counts leave here, no station hash.
 */
export function fieldCounts(quarters: QuarterJson[], now: number): FieldCounts {
  const sets = new Map<number, [Set<number>, Set<number>]>();
  const add = (k: number, id: number, newest: boolean) => {
    let s = sets.get(k);
    if (!s) sets.set(k, (s = [new Set(), new Set()]));
    s[0].add(id);
    if (newest) s[1].add(id);
  };
  for (const q of quarters) {
    if (q.end <= now - HOUR_MS || q.end > now) continue;
    const newest = q.end === now;
    for (const [cell, s, r] of q.cells) {
      const { band, from, to } = cellParts(cell);
      // Senders under 2 * band * FIELDS + from, receivers under the odd keys.
      for (let i = 0; i < s.length; i += 2) add(2 * (band * FIELDS + from), s[i]!, newest);
      for (let i = 0; i < r.length; i += 2) add(2 * (band * FIELDS + to) + 1, r[i]!, newest);
    }
  }
  const byBand = new Map<number, [number[], number[]]>();
  for (const k of [...sets.keys()].sort((a, b) => a - b)) {
    const [h, q] = sets.get(k)!;
    const band = Math.floor(k / 2 / FIELDS), field = Math.floor(k / 2) % FIELDS;
    let b = byBand.get(band);
    if (!b) byBand.set(band, (b = [[], []]));
    b[k % 2]!.push(field, h.size, q.size);
  }
  return { end: now, bands: [...byBand].sort(([a], [b]) => a - b).map(([band, [s, r]]) => [band, s, r]) };
}

/**
 * The stored inputs: per band with a spot in the hour, by field the distinct senders (as
 * sender's field) and receivers (as receiver's field) over the hour and its newest quarter,
 * and by sender's and receiver's field the distinct senders over the hour, its newest quarter
 * and the same hour yesterday (the window ending 23 hours before). Counts only.
 */
export interface ReachDoc {
  v: 1;
  /** End of the hour, Unix seconds. */
  asOf: number;
  /** False when a quarter is missing or the capture has a hole in the hour. */
  measured: boolean;
  /** False while the server lacks the same hour yesterday. */
  held: boolean;
  bands: Record<string, {
    /** field, senders in the hour, in the newest quarter; repeated */
    senders: number[];
    /** field, receivers in the hour, in the newest quarter; repeated */
    receivers: number[];
    /** sender's field, receiver's field, senders in the hour, in the newest quarter, yesterday; repeated */
    cells: number[];
  }>;
}

/** Whether a chance can be given from this hour only without yesterday's: by the reduced trees. */
const needsReduced = (doc: ReachDoc) => doc.measured && !doc.held;

export function reachDoc(now: number, window: Window, yesterday: Window | undefined, sides: Map<number, [number, number]> | undefined, counts: FieldCounts): ReachDoc {
  const bands: ReachDoc["bands"] = {};
  const active = new Set<number>();
  for (const [band, senders, receivers] of counts.bands) {
    bands[NOW_BANDS[band]!] = { senders, receivers, cells: [] };
    for (let i = 0; i < receivers.length; i += 3) if (receivers[i + 1]! > 0) active.add(band * FIELDS + receivers[i]!);
  }
  const held = yesterday?.measured === true;
  const cells = new Map<number, [number, number, number]>();
  for (const [cell, f] of window.cells) cells.set(cell, [f.s, sides?.get(cell)?.[0] ?? 0, 0]);
  if (held) {
    for (const [cell, f] of yesterday!.cells) {
      const { band, to } = cellParts(cell);
      if (!active.has(band * FIELDS + to)) continue;
      const c = cells.get(cell);
      if (c) c[2] = f.s;
      else cells.set(cell, [0, 0, f.s]);
    }
  }
  for (const cell of [...cells.keys()].sort((a, b) => a - b)) {
    const { band, from, to } = cellParts(cell);
    const b = bands[NOW_BANDS[band]!];
    if (b) b.cells.push(from, to, ...cells.get(cell)!);
  }
  return { v: 1, asOf: now / 1000, measured: window.measured, held, bands };
}

/**
 * The cron's step, after bands/now.json is stored or could not be: the inputs as reach/in/<asOf>.json, and as
 * reach/now.json unless a later run's is already there; the inputs that have aged past
 * INPUTS_KEPT_MS go. `counts` is an Error when counting failed: thrown here, after bands.
 */
export async function storeReach(bucket: Bucket, now: number, window: Window, yesterday: Window | undefined, sides: Map<number, [number, number]> | undefined, counts: FieldCounts | Error): Promise<void> {
  if (counts instanceof Error) throw counts;
  const doc = reachDoc(now, window, yesterday, sides, counts);
  const text = JSON.stringify(doc);
  await attempt(`reach: storing ${inputsKey(doc.asOf)}`, putThrice(() => bucket.put(inputsKey(doc.asOf), text)));
  const kept = await bucket.get(REACH_NOW_KEY);
  const keptAsOf = kept ? (await kept.json<ReachDoc>()).asOf : -Infinity;
  if (keptAsOf <= doc.asOf) {
    await putThrice(() => bucket.put(REACH_NOW_KEY, text));
    // The inputs every reply is made from, kept as issued (src/issued.ts) after the models' cuts,
    // one line each; never throws.
    await keepIssued(bucket, "reach", String(doc.asOf), `${JSON.stringify({ cuts: REACH_CUTS, ...(needsReduced(doc) && { reduced: true }) })}\n${text}\n`);
  }
  const old = inputsKey((now - INPUTS_KEPT_MS - QUARTER_MS) / 1000);
  await attempt(`reach: deleting ${old}`, bucket.delete(old));
}

/** Counting that never throws: a failure is returned, so the run stores bands first. */
export function tryFieldCounts(quarters: QuarterJson[], now: number): FieldCounts | Error {
  try {
    return fieldCounts(quarters, now);
  } catch (e) {
    console.error("reach: counting failed:", e instanceof Error ? e.message : String(e));
    return e instanceof Error ? e : new Error(String(e));
  }
}

const mod24 = (h: number) => ((h % 24) + 24) % 24;
const rad = (d: number) => (d * Math.PI) / 180;
const fieldLat = (f: number) => (f % 18) * 10 - 85;
const fieldLon = (f: number) => Math.floor(f / 18) * 20 - 170;
function distance(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const [p1, l1, p2, l2] = [rad(lat1), rad(lon1), rad(lat2), rad(lon2)];
  const c = Math.sin(p1) * Math.sin(p2) + Math.cos(p1) * Math.cos(p2) * Math.cos(l1 - l2);
  return 6371 * Math.acos(Math.min(1, Math.max(-1, c)));
}

/** The centre of a four-character square, or of a field. `square` is valid and in capitals. */
export function squareCentre(square: string): { lat: number; lon: number } {
  const f = fieldIndex(square);
  if (square.length === 2) return { lat: fieldLat(f), lon: fieldLon(f) };
  return { lat: fieldLat(f) - 5 + Number(square[3]) + 0.5, lon: fieldLon(f) - 10 + Number(square[2]) * 2 + 1 };
}

export type Offset = number | "none" | null;

/**
 * One row of model inputs per receiving field with a receiver on the band in the hour, in
 * alphabetical order, with its receivers. With an offset, the offset model's row: the field
 * model's, then the whole dB (0 for none) and 1 or 0 for whether there is a figure.
 */
export function reachRows(doc: ReachDoc, band: string, square: string, offset: Offset): { field: string; receivers: number; x: number[] }[] {
  const b = doc.bands[band];
  if (!b) return [];
  const bi = NOW_BANDS.indexOf(band as (typeof NOW_BANDS)[number]);
  const from = fieldIndex(square);
  let n60 = 0, n15 = 0;
  for (let i = 0; i < b.senders.length; i += 3) if (b.senders[i] === from) [n60, n15] = [b.senders[i + 1]!, b.senders[i + 2]!];
  const cells = new Map<number, number[]>();
  for (let i = 0; i < b.cells.length; i += 5) if (b.cells[i] === from) cells.set(b.cells[i + 1]!, b.cells.slice(i + 2, i + 5));
  const at = squareCentre(square);
  const ut = mod24((doc.asOf * 1000) / HOUR_MS + 0.5);
  const tail = offset === null ? [] : offset === "none" ? [0, 0] : [offset, 1];
  const rows: { field: string; receivers: number; x: number[] }[] = [];
  for (let i = 0; i < b.receivers.length; i += 3) {
    const to = b.receivers[i]!, nrec60 = b.receivers[i + 1]!, nrec15 = b.receivers[i + 2]!;
    if (nrec60 <= 0) continue;
    const [a60, a15, aY] = cells.get(to) ?? [0, 0, 0];
    const lat = fieldLat(to), lon = fieldLon(to);
    rows.push({
      field: fieldCode(to),
      receivers: nrec60,
      x: [
        a60!, a15!, n60, n15, a60! / Math.max(1, n60), a15! / Math.max(1, n15), aY!, nrec60, nrec15,
        bi, ut, mod24(ut + lon / 15), distance(at.lat, at.lon, lat, lon), at.lat, at.lon, mod24(ut + at.lon / 15),
        ...tail,
      ],
    });
  }
  return rows.sort((p, q) => p.field.localeCompare(q.field));
}

export interface ReachReply {
  v: 1;
  asOf: number;
  nextAsOf: number;
  square: string;
  band: string;
  mode: "FT8";
  window: 60;
  offset: Offset;
  floor: number;
  fields: { field: string; chance: number | null; receivers: number | null }[];
  /** Only when every chance was worked out without yesterday's hour, the server not holding it. */
  reduced?: true;
  attribution: string;
}

export function reachReply(doc: ReachDoc, models: ReachModels, square: string, band: string, offset: Offset): ReachReply {
  const model = offset === null ? models.field : models.offset;
  const reduced = needsReduced(doc) && models.reduced === true;
  const figures = (doc.measured && doc.held) || reduced;
  return {
    v: 1,
    asOf: doc.asOf,
    nextAsOf: doc.asOf + QUARTER_MS / 1000,
    square,
    band,
    mode: "FT8",
    window: 60,
    offset,
    floor: FLOOR,
    fields: reachRows(doc, band, square, offset).map((r) => ({
      field: r.field,
      chance: figures ? Math.round(chance(model, r.x) * 100) / 100 : null,
      receivers: doc.measured && r.receivers >= FLOOR ? r.receivers : null,
    })),
    ...(reduced && { reduced }),
    attribution: ATTRIBUTION,
  };
}

/** What the schema cannot say: an integer `receivers` is at least `floor`. */
export const countsFloored = (r: ReachReply) => r.fields.every((f) => f.receivers === null || f.receivers >= r.floor);

/** The request's square, band and offset, or the refusal. */
function parse(url: URL): { square: string; band: string; offset: Offset } | { why: string } {
  const keys = [...url.searchParams.keys()];
  if (keys.some((k) => !READ.includes(k)) || new Set(keys).size !== keys.length) return { why: WHY.params };
  const raw = url.searchParams.get("square") ?? "";
  if (!SQUARE.test(raw)) return { why: WHY.square };
  const square = raw.toUpperCase();
  const band = url.searchParams.get("band") ?? "";
  if (!(NOW_BANDS as readonly string[]).includes(band)) return { why: WHY.band };
  const given = url.searchParams.get("offset");
  let offset: Offset = null;
  if (given === "none") offset = "none";
  else if (given !== null) {
    const n = OFFSET.test(given) ? Number(given) : NaN;
    if (!(Math.abs(n) <= MAX_OFFSET)) return { why: WHY.offset };
    // A whole dB: the fit's figures were whole, and one cache key serves 3 and 3.4. Never -0.
    offset = Math.round(n) || 0;
  }
  return { square, band, offset };
}

/** GET /v0/reach?square=EN52&band=20m[&offset=3|none]. Kept at the edge until the next inputs are due. */
export async function reachRoute(request: Request, d: { bucket: Bucket; cache: Pick<Cache, "match" | "put">; now: number; models: () => Promise<ReachModels>; reduced?: () => Promise<ReachModels> }): Promise<Response> {
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
  const url = new URL(request.url);
  const asked = parse(url);
  if ("why" in asked) return Response.json({ why: asked.why }, { status: 400 });
  const { square, band, offset } = asked;
  const key = new Request(new URL(`/v0/reach?square=${square}&band=${band}${offset === null ? "" : `&offset=${offset}`}`, url.origin));
  const kept = await d.cache.match(key);
  if (kept) return kept;
  const o = await d.bucket.get(REACH_NOW_KEY);
  const doc = o ? await o.json<ReachDoc>() : null;
  const unavailable = (why: string) => Response.json({ why, asOf: doc?.asOf ?? null }, { status: 503, headers: { "cache-control": "no-store", "retry-after": "60" } });
  if (!doc) return unavailable(WHY.none);
  if (d.now - doc.asOf * 1000 > STALE_MS) return unavailable(WHY.stale);
  const age = Math.min(900, Math.max(60, Math.round((doc.asOf * 1000 + QUARTER_MS + 60_000 - d.now) / 1000)));
  let models: ReachModels;
  try {
    // Without the reduced trees the hour has the counts and no chance, which is what the full ones give for it.
    const reduced = needsReduced(doc) && d.reduced ? await d.reduced().catch((e: unknown) => console.error("reach: the reduced models cannot be used", e)) : undefined;
    models = reduced ?? (await d.models());
  } catch (e) {
    console.error("reach: the models cannot be used", e);
    return unavailable(WHY.models);
  }
  const reply = Response.json(reachReply(doc, models, square, band, offset), { headers: { "cache-control": `public, max-age=${age}` } });
  await d.cache.put(key, reply.clone());
  return reply;
}
