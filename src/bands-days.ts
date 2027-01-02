// GET /v0/bands/days: which links were open in each of the last 168 hours, for a picture of the
// world that runs through seven days. An hourly job takes them from the windows src/bands-now.ts
// keeps, those that end on a full hour, and holds them in one document.

import { HOUR_MS, NOW_BANDS, windowFromJson, type Window, type WindowJson } from "./bands";
import { wKey, type Bucket } from "./bands-now";
import { ATTRIBUTION } from "./intake";
import { putThrice } from "./r2-retry";

const DAYS_KEY = "bands/days.json";
const HOURS = 168;
/** An hour without a measure is asked for again until it is this old: its window can come late. */
const ASK_AGAIN_HOURS = 24;
/** Past this age of the last hour the figures are out of date: two runs missed and the third due. */
const STALE_MS = 3 * HOUR_MS;
/** The job runs this long after each full hour, when its window has been stored again with its late rows. */
const RUN_AFTER_MS = 25 * 60_000;

/** As stored. */
interface DaysDoc {
  /** End of the last hour, ms. */
  end: number;
  /** By each hour's end, ms: packHour's text, null when there was no measure; absent while never asked for. */
  hours: Record<number, string | null>;
}

export interface DaysReply {
  v: 1;
  /** The end of the last hour, Unix seconds. */
  asOf: number;
  /** The start of the first. */
  start: number;
  /** 168, oldest first: the open links as packHour() packs them, null for no measure. */
  hours: (string | null)[];
  bands: string[];
  attribution: typeof ATTRIBUTION;
}

/**
 * A window's open cells, by rising number: each as its difference from the one before (the first
 * from 0) in 7-bit groups, the low one first, the high bit set while more follow; then one byte,
 * its senders and receivers together, at most 255. All in base64.
 */
export function packHour(w: Window): string {
  let bytes = "", last = 0;
  for (const [cell, f] of [...w.cells].filter(([, f]) => f.open).sort((a, b) => a[0] - b[0])) {
    let d = cell - last;
    for (; d > 127; d >>= 7) bytes += String.fromCharCode((d & 127) | 128);
    bytes += String.fromCharCode(d, Math.min(255, f.s + f.r));
    last = cell;
  }
  return btoa(bytes);
}

export function unpackHour(s: string): [cell: number, stations: number][] {
  const bytes = atob(s), out: [number, number][] = [];
  for (let i = 0, cell = 0; i < bytes.length; ) {
    let shift = 0, b: number;
    do {
      b = bytes.charCodeAt(i++);
      cell += (b & 127) << shift;
      shift += 7;
    } while (b > 127);
    out.push([cell, bytes.charCodeAt(i++)]);
  }
  return out;
}

/** What is stored under `key`. Text that is not JSON counts as nothing stored, and is logged; any other error is the caller's. */
async function readJson<T>(bucket: Bucket, key: string): Promise<T | null> {
  const o = await bucket.get(key);
  try {
    return o && (await o.json<T>());
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    console.error(`days: ${key} cannot be read:`, e.message);
    return null;
  }
}

/** The hour ending at `end`, packed; null without a measure. A function of its own so that its window is let go when it returns. */
async function hourAt(bucket: Bucket, end: number): Promise<string | null> {
  const j = await readJson<WindowJson>(bucket, wKey(end));
  return j?.measured ? packHour(windowFromJson(j)) : null;
}

/**
 * The run after the full hour at or before `at`, reading at most `budget` windows: first the hours
 * never asked for, then the gaps young enough to be asked for again, each newest first. In that
 * order gaps cannot use up the budget of the older hours after a cold start.
 */
export async function refreshDays(at: number, d: { bucket: Bucket }, budget = 24): Promise<void> {
  const end = Math.floor(at / HOUR_MS) * HOUR_MS;
  const before = (await readJson<DaysDoc>(d.bucket, DAYS_KEY))?.hours ?? {};
  const ends = Array.from({ length: HOURS }, (_, k) => end - k * HOUR_MS);
  const never = ends.filter((e) => before[e] === undefined);
  const gaps = ends.slice(0, ASK_AGAIN_HOURS).filter((e) => before[e] === null);
  const asked = new Map<number, string | null>();
  for (const e of [...never, ...gaps].slice(0, budget)) asked.set(e, await hourAt(d.bucket, e));
  // Runs can overlap: what another has stored since is read again, and never undone.
  const stored = await readJson<DaysDoc>(d.bucket, DAYS_KEY);
  if (stored && stored.end > end) return;
  const all = stored?.hours ?? {};
  for (const [e, hour] of asked) all[e] ??= hour;
  const doc: DaysDoc = { end, hours: Object.fromEntries(Object.entries(all).filter(([e]) => Number(e) > end - HOURS * HOUR_MS)) };
  const text = JSON.stringify(doc);
  await putThrice(() => d.bucket.put(DAYS_KEY, text));
}

/** GET /v0/bands/days. Kept at the edge until the next run is done. */
export async function bandsDays(url: URL, d: { bucket: Bucket; cache: Pick<Cache, "match" | "put">; now: number }): Promise<Response> {
  const key = new Request(new URL("/v0/bands/days", url.origin));
  const kept = await d.cache.match(key);
  if (kept) return kept;
  const doc = await readJson<DaysDoc>(d.bucket, DAYS_KEY);
  const unavailable = (why: string) => Response.json({ why, asOf: doc ? doc.end / 1000 : null }, { status: 503, headers: { "cache-control": "no-store", "retry-after": "60" } });
  if (!doc) return unavailable("no figures of the last days yet");
  if (d.now - doc.end > STALE_MS) return unavailable("the figures of the last days are out of date");
  const body: DaysReply = {
    v: 1,
    asOf: doc.end / 1000,
    start: (doc.end - HOURS * HOUR_MS) / 1000,
    hours: Array.from({ length: HOURS }, (_, i) => doc.hours[doc.end - (HOURS - 1 - i) * HOUR_MS] ?? null),
    bands: [...NOW_BANDS],
    attribution: ATTRIBUTION,
  };
  const age = Math.min(3600, Math.max(60, Math.round((doc.end + HOUR_MS + RUN_AFTER_MS + 60_000 - d.now) / 1000)));
  const reply = Response.json(body, { headers: { "cache-control": `public, max-age=${age}` } });
  await d.cache.put(key, reply.clone());
  return reply;
}
