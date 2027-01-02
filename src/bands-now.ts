// GET /v0/bands/now and the 15-minute cron behind it (decision
// 155). The cron reads the quarter's capture rows from the bridge through
// captureList and captureGet only, and keeps everything in the bucket under bands/:
// quarter tallies for 26 hours, window figures for KEEP_DAYS days and an hour, and
// now.json. An earlier window the forecast reads that the bucket lacks, as through the
// first day, is built from the capture's older rows the same way and kept. The request
// reads now.json and is kept at the edge until the next is due.

import {
  FEATURES, HOUR_MS, KEEP_DAYS, MODEL_DAYS, DAY_MS, FIELD_CODE, NOW_BANDS, QUARTER_MS,
  addRow, cellParts, chance, features, fieldCode, fieldIndex, newQuarter, openCellsFromJson, quarterSides, quarterToJson, rowSpots, snapshot, windowFromJson, windowOf, windowToJson,
  type History, type Model, type QuarterJson, type SpotLike, type Window, type WindowJson,
} from "./bands";
import { ATTRIBUTION } from "./intake";
import { keepIssued } from "./issued";
import { attempt, putOnceMore, putThrice } from "./r2-retry";
import { storeReach, tryFieldCounts } from "./reach";
import { DOMINANCE, FLOOR } from "./stats";

export type { Model } from "./bands";
/**
 * The most quarters of the capture one run reads: the five a first run reads for its own
 * window. Earlier windows are built only with what the run's own quarters leave, so a fresh
 * store gives a chance from its seventh run. Measured locally (Node) from the busiest hours
 * of the capture of 4 to 13 Dec: 11 to 18 s of CPU a run while windows are built, against
 * the cron's 30 s limit; 5.4 s for a run that builds none.
 */
export const QUARTERS_PER_RUN = 5;
/** Past this age the document is not "now": three quarters, so two missed runs in a row. */
export const STALE_MS = 45 * 60_000;
/** `best` names no band whose chance of being open next hour is under this. */
export const BEST_MIN = 0.5;
const QUARTERS_KEPT_MS = 26 * HOUR_MS;
const WINDOWS_KEPT_MS = KEEP_DAYS * DAY_MS + 2 * HOUR_MS;
export const BANDS_NOW_KEY = "bands/now.json";
const qKey = (end: number) => `bands/q/${end}.json`;
export const wKey = (end: number) => `bands/w/${end}.json`;

export interface Bucket {
  get(key: string): Promise<{ json<T>(): Promise<T> } | null>;
  put(key: string, value: string | Uint8Array, options?: { customMetadata?: Record<string, string> }): Promise<unknown>;
  delete(key: string): Promise<void>;
}
export interface Capture {
  /** `spots`: the row's spots as the bridge counted them when it stored the row. */
  captureList(after: number, limit: number): Promise<{ at: number; spots?: number }[]> | { at: number; spots?: number }[];
  captureGet(at: number): Promise<Uint8Array | null> | Uint8Array | null;
}

/**
 * The stored document: per cell, whether it is open now (null when the hour is not a
 * measure), the chance it is open in the next 60 minutes (null likewise, and while a
 * window the model reads is not held, as in the first runs after the cron starts), on how many
 * earlier days it was open in the hour ending at this time, and how many were measured.
 */
export interface BandsDoc {
  v: 1;
  /** End of the window, Unix seconds. */
  asOf: number;
  measured: boolean;
  /** The model's fit cut. */
  cut: string;
  cells: [cell: number, open: boolean | null, next: number | null, usual: number, days: number][];
  /** Only when every `next` was worked out without yesterday's windows, one of them being missing. */
  reduced?: true;
}

export interface BandEntry {
  band: string;
  open: boolean | null;
  next: number | null;
  usual: number;
  days: number;
}
export interface BandsReply {
  v: 1;
  asOf: number;
  /** When the next figures are due, Unix seconds. */
  nextAsOf: number;
  field: string;
  window: 60;
  regions: { field: string; out: BandEntry[]; in: BandEntry[]; best: string | null; highest: string | null }[];
  /** As BandsDoc's: absent otherwise. */
  reduced?: true;
  floor: { senders: number; receivers: number; share: number };
  attribution: string;
}

/** Every window end `snapshot(h, now)` reads. */
export function windowEnds(now: number): number[] {
  const ends = [now, now - HOUR_MS, now - 2 * HOUR_MS, now - 22 * HOUR_MS, now - 23 * HOUR_MS, now - 24 * HOUR_MS];
  for (let k = 1; k <= KEEP_DAYS; k++) ends.push(now - k * DAY_MS);
  for (let k = 1; k <= MODEL_DAYS; k++) ends.push(now + HOUR_MS - k * DAY_MS);
  return [...new Set(ends)];
}

/** The earlier windows snapshot() must hold for a chance, newest first: the last two hours', then yesterday's three. */
export const heldEnds = (now: number) => [now - HOUR_MS, now - 2 * HOUR_MS, now - 22 * HOUR_MS, now - 23 * HOUR_MS, now - 24 * HOUR_MS];

/** Of those, yesterday's three: without them the reduced trees give the chance. */
const yesterdayEnds = (now: number) => heldEnds(now).slice(2);

/** The reduced trees, or null when they cannot be had: logged, and there is then no chance, as without them. */
export async function reducedModel<M extends { features: string[] }>(of: string, load: (() => Promise<M>) | undefined, features: readonly string[]): Promise<M | null> {
  try {
    const m = await load?.();
    if (m && m.features.join() !== features.join()) throw new Error("the model's features are not this code's");
    return m ?? null;
  } catch (e) {
    console.error(`${of}: the reduced model cannot be used:`, e instanceof Error ? e.message : String(e));
    return null;
  }
}

/** Each capture row stored in [end - 15 min, end), its spots and the bridge's count of them, in order (also the provisional figures', src/provisional.ts). */
export async function quarterRows(capture: Capture, end: number, each: (at: number, spots: SpotLike[], n: number | undefined) => void): Promise<void> {
  let after = end - QUARTER_MS - 1;
  for (;;) {
    const rows = (await capture.captureList(after, 100)).filter((r) => r.at < end);
    for (const { at, spots } of rows) {
      const data = await capture.captureGet(at);
      if (data) each(at, await rowSpots(data), spots);
    }
    if (rows.length < 100) return;
    after = rows.at(-1)!.at;
  }
}

/** One quarter from the capture rows stored in [end - 15 min, end). */
async function quarterFromCapture(capture: Capture, end: number): Promise<QuarterJson> {
  const q = newQuarter(end);
  await quarterRows(capture, end, (at, spots, n) => addRow(q, at, spots, n));
  return quarterToJson(q);
}

/**
 * The run's own quarters, the hour and the quarter before it, those with rows; and how
 * many were read from the capture. A function of its own so that none is held past the
 * caller's use.
 */
async function ownQuarters(d: { bucket: Bucket; capture: Capture }, now: number): Promise<{ quarters: QuarterJson[]; read: number }> {
  let read = 0;
  const quarters: QuarterJson[] = [];
  for (const end of [now - 4 * QUARTER_MS, now - 3 * QUARTER_MS, now - 2 * QUARTER_MS, now - QUARTER_MS, now]) {
    const kept = end === now ? null : await d.bucket.get(qKey(end));
    let q: QuarterJson;
    if (kept) q = await kept.json<QuarterJson>();
    else {
      read++;
      q = await quarterFromCapture(d.capture, end);
      // A quarter with no row at all is a hole, not a quiet quarter: it is not kept. Nor is
      // the newest, whose last rows may reach the capture after this run: the next rebuilds it.
      if (q.rows.length && end !== now) await keepQuarter(d.bucket, q);
    }
    if (q.rows.length) quarters.push(q);
  }
  return { quarters, read };
}

/** Stores a quarter for the runs after this one. One that cannot be stored is read from the capture again by the next that needs it. */
async function keepQuarter(bucket: Bucket, q: QuarterJson): Promise<void> {
  const text = JSON.stringify(q);
  await attempt(`bands: storing ${qKey(q.end)}`, putOnceMore(() => bucket.put(qKey(q.end), text)));
}

/**
 * The run for the quarter ending at or before `at`: stores and returns the document. `reduced`
 * loads the trees fitted without yesterday's windows, read only when one of those is missing.
 */
export async function refreshBands(at: number, d: { bucket: Bucket; capture: Capture; model: Model; reduced?: () => Promise<Model> }): Promise<BandsDoc> {
  if (d.model.features.join() !== FEATURES.join()) throw new Error("bands: the model's features are not this code's");
  const now = Math.floor(at / QUARTER_MS) * QUARTER_MS;
  const { quarters, read } = await ownQuarters(d, now);
  const window = windowOf(now, quarters);
  // Kept only when a measure, as the earlier windows built below: this run's figures still
  // read it, unmeasured or not (buildDoc gives an unmeasured hour no open and no chance).
  await keepWindow(d.bucket, window);
  // The last run's window was stored from its newest quarter, before that quarter's late rows
  // came: stored again from the whole quarter, so the hour-old windows read count them.
  await keepWindow(d.bucket, windowOf(now - QUARTER_MS, quarters));

  // From here on only the quarters' sides are read, and an isolate has 128 MB in all: the
  // quarters go before the earlier windows are read or built.
  const sides = new Map(quarters.map((q) => [q.end, quarterSides(q)]));
  // GET /v0/reach's counts by field (src/reach.ts), while the quarters are held; stored last.
  const counts = tryFieldCounts(quarters, now);
  quarters.length = 0;
  // One at a time, so one window's JSON is in memory at once. Figures are read from those of
  // heldEnds alone (snapshot and storeReach); of the other days, only whether a cell was open.
  const windows = new Map<number, Window>([[now, window]]);
  const figures = new Set(heldEnds(now));
  for (const e of windowEnds(now)) {
    if (e === now) continue;
    const o = await d.bucket.get(wKey(e));
    if (o) windows.set(e, (figures.has(e) ? windowFromJson : openCellsFromJson)(await o.json<WindowJson>()));
  }
  await buildMissing(d, now, windows, { left: QUARTERS_PER_RUN - read });
  const history: History = { window: (e) => windows.get(e), sides: (e) => sides.get(e) };
  const missing = heldEnds(now).filter((e) => !windows.has(e));
  const reduced = window.measured && missing.length > 0 && missing.every((e) => yesterdayEnds(now).includes(e));
  const doc = buildDoc(d.model, history, now, reduced ? await reducedModel("bands", d.reduced, FEATURES) : null);
  // Runs can overlap: one that finishes after a later run's must not put older figures back.
  const stored = await d.bucket.get(BANDS_NOW_KEY);
  const storedAsOf = stored ? (await stored.json<BandsDoc>()).asOf : -Infinity;
  // Bands that cannot be stored fail the run only once reach, whose figures stand by themselves, is stored.
  let failed: { reason: unknown } | null = null;
  if (storedAsOf <= doc.asOf) {
    const text = JSON.stringify(doc);
    try {
      await putThrice(() => d.bucket.put(BANDS_NOW_KEY, text));
      // The document every reply is made from, kept as issued (src/issued.ts); never throws.
      await keepIssued(d.bucket, "bands", String(doc.asOf), text);
    } catch (reason) {
      failed = { reason };
    }
  }
  for (const old of [qKey(now - QUARTERS_KEPT_MS - QUARTER_MS), wKey(now - WINDOWS_KEPT_MS - QUARTER_MS)]) await attempt(`bands: deleting ${old}`, d.bucket.delete(old));
  // After bands: a failure here fails the run, and never bands/now.
  await storeReach(d.bucket, now, window, windows.get(now - 23 * HOUR_MS), sides.get(now), counts);
  if (failed) throw failed.reason;
  return doc;
}

/**
 * Stores a window only when it is a measure (windowOf: all four quarters, no gap between
 * capture rows over MAX_GAP_MS). One with a gap would read the gap as a closed band to every
 * later run, so it is not kept: it stays missing, and snapshot() gives no chance while a
 * window it reads is missing. Both the run's own windows and the earlier ones built pass here.
 * Answers whether it is a measure: one that could not be stored is used by this run all the same,
 * and built again by a later run that reads it (buildMissing).
 */
async function keepWindow(bucket: Bucket, w: Window): Promise<boolean> {
  if (!w.measured) return false;
  const text = JSON.stringify(windowToJson(w));
  await attempt(`bands: storing ${wKey(w.end)}`, putOnceMore(() => bucket.put(wKey(w.end), text)));
  return true;
}

/**
 * Builds each window of heldEnds(now) missing from `windows` from its four quarters, as the
 * run builds its own, one window at a time: the busiest quarters are some 3 MB each in
 * memory, so a run holds no more than one window's four. A window is kept only when it is a
 * measure: one with a hole in the capture would read the hole as a closed band, so it stays
 * missing and next stays null. A failure leaves its window missing and is logged; it never
 * stops the run.
 */
async function buildMissing(d: { bucket: Bucket; capture: Capture }, now: number, windows: Map<number, Window>, budget: { left: number }): Promise<void> {
  for (const end of heldEnds(now)) {
    if (windows.has(end)) continue;
    try {
      const w = await builtWindow(d, end, budget);
      if (w && (await keepWindow(d.bucket, w))) windows.set(end, w);
    } catch (e) {
      console.error(`bands: building the window ending ${new Date(end).toISOString()} failed:`, e instanceof Error ? e.message : String(e));
    }
  }
}

/**
 * The window ending at `end` from its four quarters, each kept in the bucket (the run's own
 * included, re-read rather than held) or else read from the capture and kept, while
 * `budget` lasts. Undefined when a quarter is a hole or is past the budget. A function of
 * its own so its quarters are let go when it returns.
 */
async function builtWindow(d: { bucket: Bucket; capture: Capture }, end: number, budget: { left: number }): Promise<Window | undefined> {
  const four: QuarterJson[] = [];
  // Newest first: as the runs move on, the oldest quarters of a window not yet built are no longer needed.
  for (const qEnd of [end, end - QUARTER_MS, end - 2 * QUARTER_MS, end - 3 * QUARTER_MS]) {
    const kept = await d.bucket.get(qKey(qEnd));
    let q: QuarterJson;
    if (kept) q = await kept.json<QuarterJson>();
    else {
      if (budget.left <= 0) return undefined;
      budget.left--;
      q = await quarterFromCapture(d.capture, qEnd);
      if (q.rows.length) await keepQuarter(d.bucket, q);
    }
    // A quarter with no row is a hole: the window cannot be a measure.
    if (!q.rows.length) return undefined;
    four.push(q);
  }
  return windowOf(end, four);
}

/**
 * The cells the model knows, and any open now; each with its figures. `reduced` is given only
 * when one of yesterday's windows is missing: it reads none of the three, held or not, as in its fit.
 */
export function buildDoc(model: Model, history: History, now: number, reduced: Model | null = null): BandsDoc {
  const x = snapshot(history, now);
  const without = reduced && snapshot({ ...history, window: (e) => (yesterdayEnds(now).includes(e) ? undefined : history.window(e)) }, now);
  const next = (c: number) => (reduced ? chance(reduced, features(without!, c)) : x.held ? chance(model, features(x, c)) : null);
  const w = x.w0;
  const measured = w?.measured ?? false;
  const listed = new Set(model.cells);
  for (const [c, f] of w?.cells ?? []) if (f.open) listed.add(c);
  const cells = [...listed].sort((a, b) => a - b).map((c): BandsDoc["cells"][number] => {
    const p = measured ? next(c) : null;
    return [
      c,
      measured ? (w!.cells.get(c)?.open ?? false) : null,
      p === null ? null : Math.round(p * 100) / 100,
      x.same.filter((e) => e.cells.get(c)?.open).length,
      x.same.length,
    ];
  });
  return { v: 1, asOf: now / 1000, measured, cut: model.cut, cells, ...(reduced && { reduced: true }) };
}

/** The reply for one field: each far field with the bands from it (out) and to it (in). */
export function fieldReply(doc: BandsDoc, field: string): BandsReply {
  const f = fieldIndex(field);
  const regions = new Map<number, { out: [number, BandEntry][]; in: [number, BandEntry][] }>();
  const region = (k: number) => regions.get(k) ?? (regions.set(k, { out: [], in: [] }), regions.get(k)!);
  for (const [cell, open, next, usual, days] of doc.cells) {
    const { band, from, to } = cellParts(cell);
    const entry: BandEntry = { band: NOW_BANDS[band]!, open, next, usual, days };
    if (from === f) region(to).out.push([band, entry]);
    if (to === f) region(from).in.push([band, entry]);
  }
  const byBand = (a: [number, BandEntry], b: [number, BandEntry]) => a[0] - b[0];
  return {
    v: 1,
    asOf: doc.asOf,
    nextAsOf: doc.asOf + QUARTER_MS / 1000,
    field,
    window: 60,
    regions: [...regions].sort(([a], [b]) => fieldCode(a).localeCompare(fieldCode(b))).map(([k, r]) => {
      r.out.sort(byBand);
      r.in.sort(byBand);
      let best: [number, number] | null = null;
      for (const [b, e] of r.out) if (e.next !== null && e.next >= BEST_MIN && (!best || e.next >= best[1])) best = [b, e.next];
      let highest: number | null = null;
      for (const [b, e] of [...r.out, ...r.in]) if (e.open === true && (highest === null || b > highest)) highest = b;
      return {
        field: fieldCode(k),
        out: r.out.map(([, e]) => e),
        in: r.in.map(([, e]) => e),
        best: best ? NOW_BANDS[best[0]]! : null,
        highest: highest === null ? null : NOW_BANDS[highest]!,
      };
    }),
    ...(doc.reduced && { reduced: true }),
    floor: { senders: FLOOR, receivers: FLOOR, share: DOMINANCE },
    attribution: ATTRIBUTION,
  };
}

/** GET /v0/bands/now?field=XX. Kept at the edge, per field, until the next document is due. */
export async function bandsNow(url: URL, d: { bucket: Bucket; cache: Pick<Cache, "match" | "put">; now: number }): Promise<Response> {
  const field = (url.searchParams.get("field") ?? "").toUpperCase();
  if (!FIELD_CODE.test(field)) return Response.json({ why: "field: must be a Maidenhead field, two letters A to R, such as EN" }, { status: 400 });
  const key = new Request(new URL(`/v0/bands/now?field=${field}`, url.origin));
  const kept = await d.cache.match(key);
  if (kept) return kept;
  const o = await d.bucket.get(BANDS_NOW_KEY);
  const doc = o ? await o.json<BandsDoc>() : null;
  // Never old figures presented as now: a clear refusal the program can show as such.
  const unavailable = (why: string) => Response.json({ why, asOf: doc?.asOf ?? null }, { status: 503, headers: { "cache-control": "no-store", "retry-after": "60" } });
  if (!doc) return unavailable("no band figures yet");
  if (d.now - doc.asOf * 1000 > STALE_MS) return unavailable("the band figures are out of date");
  // Until a minute after the next document is due, at least a minute.
  const age = Math.min(900, Math.max(60, Math.round((doc.asOf * 1000 + QUARTER_MS + 60_000 - d.now) / 1000)));
  const reply = Response.json(fieldReply(doc, field), { headers: { "cache-control": `public, max-age=${age}` } });
  await d.cache.put(key, reply.clone());
  return reply;
}
