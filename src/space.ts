// GET /v0/space: NOAA's space weather for the front page: solar flux, K index, radio blackout, and
// the absorption and aurora grids a globe is drawn with. A job fetches NOAA's five files every
// quarter-hour. Each part has NOAA's own time for it, and is not given once that is too old.

import { QUARTER_MS } from "./bands";
import type { Bucket } from "./bands-now";
import { attempt, putThrice } from "./r2-retry";

const SPACE_KEY = "space/now.json";
const HOST = "https://services.swpc.noaa.gov/";
const USER_AGENT = "open-spotting-network (+https://openspotting.org)";
const FETCH_MS = 10_000;
/** The longest file taken in: the aurora's, the largest, is about 0.9 MB. */
const MAX_BYTES = 4_000_000;
/** How far ahead of the clock a part's time may lie before it is taken for wrong. */
const AHEAD_MS = 10 * 60_000;
/** Both grids: boxes of 4 degrees of longitude by 2 of latitude. */
const W = 90, H = 90;
/** The aurora file's latitudes, -90 to 90. */
const LATS = 181;

interface Grid {
  /** Unix seconds, as every time here. */
  at: number;
  w: 90;
  h: 90;
  /** Row by row from south to north, each from 180 W eastward. */
  v: number[];
}
export interface SpaceDoc {
  v: 1;
  /** When the files were last fetched. */
  asOf: number;
  flux: { value: number; at: number } | null;
  /** The newest observed three hours, which begin at `from`. */
  k: { value: number; from: number } | null;
  blackout: { r: number; text: string; at: number } | null;
  /** The highest frequency absorbed by 1 dB, in tenths of MHz. */
  absorption: Grid | null;
  /** The chance of aurora in percent: seen at `at`, forecast for `until`. */
  aurora: (Grid & { until: number }) | null;
}
export interface SpaceReply extends SpaceDoc {
  credit: "NOAA Space Weather Prediction Center";
}

type Part = "flux" | "k" | "blackout" | "absorption" | "aurora";

/** A part's own time in ms. */
const timeOf = (part: NonNullable<SpaceDoc[Part]>) => ("from" in part ? part.from : part.at) * 1000;

/** A bad value as a log line gives it. */
const shown = (v: unknown) => String(JSON.stringify(v)).slice(0, 80);

/** The body as text. Above MAX_BYTES it is an error, and leaving the loop cancels the rest. */
async function textOf(res: Response): Promise<string> {
  const decoder = new TextDecoder();
  let text = "", bytes = 0;
  for await (const chunk of res.body!) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) throw new Error(`more than ${MAX_BYTES} bytes`);
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

/** A value of a file, or the error that makes it a broken one. */
function within(v: unknown, max: number): number {
  if (typeof v !== "number" || !(v >= 0 && v <= max)) throw new Error(`${shown(v)} is not within 0 to ${max}`);
  return v;
}

/** NOAA's times are UTC, with and without a Z. */
function seconds(time: unknown): number {
  const m = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d(:\d\d)?)Z?$/.exec(String(time));
  const ms = m ? Date.parse(`${m[1]}T${m[2]}Z`) : NaN;
  if (Number.isNaN(ms)) throw new Error(`${shown(time)} is not a time`);
  return ms / 1000;
}

function readFlux(text: string): NonNullable<SpaceDoc["flux"]> {
  const [row] = JSON.parse(text);
  return { value: within(row.flux, 400), at: seconds(row.time_tag) };
}

function readK(text: string): NonNullable<SpaceDoc["k"]> {
  const row = JSON.parse(text).at(-1);
  return { value: within(row.Kp, 9), from: seconds(row.time_tag) };
}

function readBlackout(text: string): NonNullable<SpaceDoc["blackout"]> {
  const now = JSON.parse(text)["0"];
  const { Scale: scale, Text: words } = now.R;
  if (!/^\d$/.test(scale) || typeof words !== "string") throw new Error("no R scale");
  return { r: within(Number(scale), 5), text: words, at: seconds(`${now.DateStamp}T${now.TimeStamp}`) };
}

/** The table's rows run from 89 to -89, its columns from -178 to 178: the boxes' middles. */
function readAbsorption(text: string): NonNullable<SpaceDoc["absorption"]> {
  const lines = text.split("\n");
  const rows = lines.filter((l) => l.includes("|")).map((l) => l.split("|") as [string, string]);
  const words = (s: string) => s.trim().split(/\s+/);
  const columns = words(lines.find((l) => /^\s+-178\s/.test(l)) ?? "").map(Number);
  if (columns.length !== W || columns.some((lon, i) => lon !== 4 * i - 178)) throw new Error("other columns");
  if (rows.length !== H || rows.some(([lat], i) => Number(lat) !== 89 - 2 * i)) throw new Error("other rows");
  const v = rows.reverse().flatMap(([lat, cells]) => {
    const row = words(cells).map((mhz) => {
      if (!/^\d+\.\d$/.test(mhz)) throw new Error(`${shown(mhz)} is not a number with one decimal`); // or cut short
      return within(Math.round(Number(mhz) * 10), 350);
    });
    if (row.length !== W) throw new Error(`${row.length} values in row ${lat.trim()}`);
    return row;
  });
  return { at: seconds(/Valid At : (.+) UTC/.exec(text)?.[1]), w: W, h: H, v };
}

/** Points of whole degrees, longitude 0 to 359 and in each latitude -90 to 90; the pole's are of the last row. */
function readAurora(text: string): NonNullable<SpaceDoc["aurora"]> {
  const file = JSON.parse(text);
  const points: [number, number, number][] = file.coordinates;
  if (points.length !== 360 * LATS) throw new Error(`${points.length} points`);
  const sums = new Array<number>(W * H).fill(0);
  points.forEach(([lon, lat, percent], i) => {
    if (lon !== Math.floor(i / LATS) || lat !== (i % LATS) - 90) throw new Error("other points");
    const row = Math.min(H - 1, Math.floor((lat + 90) / 2));
    sums[row * W + Math.floor(((lon + 180) % 360) / 4)]! += within(percent, 100);
  });
  const v = sums.map((sum, i) => Math.round(sum / (i < W * (H - 1) ? 8 : 12)));
  return { at: seconds(file["Observation Time"]), until: seconds(file["Forecast Time"]), w: W, h: H, v };
}

/**
 * Fetches NOAA's files and stores what they say. A file that fails, has a time ahead of the clock
 * or is older than what is stored is logged, and its part stays as stored.
 */
export async function refreshSpace(at: number, d: { bucket: Bucket; fetch: typeof fetch }): Promise<void> {
  const { fetch } = d; // the Worker's own refuses to be called as d's method
  const o = await d.bucket.get(SPACE_KEY);
  let doc: SpaceDoc = { v: 1, asOf: 0, flux: null, k: null, blackout: null, absorption: null, aurora: null };
  if (o) await attempt(`space: reading ${SPACE_KEY}`, o.json<SpaceDoc>().then((stored) => (doc = stored))); // unreadable: made again
  const ahead = (part: NonNullable<SpaceDoc[Part]>) => timeOf(part) - at > AHEAD_MS;
  const renew = <P extends Part>(name: P, path: string, read: (text: string) => NonNullable<SpaceDoc[P]>) =>
    attempt(`space: ${path}`, (async () => {
      const res = await fetch(HOST + path, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(FETCH_MS) });
      if (!res.ok) throw new Error(`status ${res.status}`);
      const part = read(await textOf(res)), stored = doc[name];
      if (ahead(part)) throw new Error("its time is ahead of the clock");
      if (stored && !ahead(stored) && timeOf(part) < timeOf(stored)) throw new Error("older than what is stored");
      doc[name] = part;
    })());
  const renewed = await Promise.all([
    renew("flux", "products/summary/10cm-flux.json", readFlux),
    renew("k", "products/noaa-planetary-k-index.json", readK),
    renew("blackout", "products/noaa-scales.json", readBlackout),
    renew("absorption", "text/drap_global_frequencies.txt", readAbsorption),
    renew("aurora", "json/ovation_aurora_latest.json", readAurora),
  ]);
  if (!renewed.includes(true)) return;
  doc.asOf = Math.floor(at / 1000);
  await putThrice(() => d.bucket.put(SPACE_KEY, JSON.stringify(doc)));
}

export function spaceReply(doc: SpaceDoc, now: number): SpaceReply {
  const fresh = <P extends Part>(name: P, hours: number): SpaceDoc[P] | null => {
    const part = doc[name], age = part && now - timeOf(part);
    return age !== null && age >= -AHEAD_MS && age <= hours * 3600_000 ? part : null;
  };
  return {
    v: 1,
    asOf: doc.asOf,
    flux: fresh("flux", 48),
    // 6 hours from the end of its three: the next value is out only after the next three have ended.
    k: fresh("k", 9),
    blackout: fresh("blackout", 1),
    absorption: fresh("absorption", 1),
    aurora: fresh("aurora", 2),
    credit: "NOAA Space Weather Prediction Center",
  };
}

/** GET /v0/space. Kept at the edge until the next refresh is due. */
export async function spaceNow(url: URL, d: { bucket: Bucket; cache: Pick<Cache, "match" | "put">; now: number }): Promise<Response> {
  const key = new Request(new URL("/v0/space", url.origin));
  const kept = await d.cache.match(key);
  if (kept) return kept;
  const o = await d.bucket.get(SPACE_KEY);
  if (!o) return Response.json({ why: "no space weather yet", asOf: null }, { status: 503, headers: { "cache-control": "no-store", "retry-after": "60" } });
  const doc = await o.json<SpaceDoc>();
  const age = Math.min(900, Math.max(60, Math.round((doc.asOf * 1000 + QUARTER_MS + 60_000 - d.now) / 1000)));
  const reply = Response.json(spaceReply(doc, d.now), { headers: { "cache-control": `public, max-age=${age}` } });
  await d.cache.put(key, reply.clone());
  return reply;
}
