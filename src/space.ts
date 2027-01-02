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

/** A value of a file, or the error that makes it a broken one. */
function within(v: unknown, max: number): number {
  if (typeof v !== "number" || !(v >= 0 && v <= max)) throw new Error(`${JSON.stringify(v)} is not within 0 to ${max}`);
  return v;
}

/** NOAA's times are UTC, with and without a Z. */
function seconds(time: unknown): number {
  const m = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d(:\d\d)?)Z?$/.exec(String(time));
  const ms = m ? Date.parse(`${m[1]}T${m[2]}Z`) : NaN;
  if (Number.isNaN(ms)) throw new Error(`${JSON.stringify(time)} is not a time`);
  return ms / 1000;
}

function readFlux(text: string): SpaceDoc["flux"] {
  const [row] = JSON.parse(text);
  return { value: within(row.flux, 400), at: seconds(row.time_tag) };
}

function readK(text: string): SpaceDoc["k"] {
  const row = JSON.parse(text).at(-1);
  return { value: within(row.Kp, 9), from: seconds(row.time_tag) };
}

function readBlackout(text: string): SpaceDoc["blackout"] {
  const now = JSON.parse(text)["0"];
  const { Scale: scale, Text: words } = now.R;
  if (!/^\d$/.test(scale) || typeof words !== "string") throw new Error("no R scale");
  return { r: within(Number(scale), 5), text: words, at: seconds(`${now.DateStamp}T${now.TimeStamp}`) };
}

/** The table's rows run from 89 to -89, its columns from -178 to 178: the boxes' middles. */
function readAbsorption(text: string): SpaceDoc["absorption"] {
  const lines = text.split("\n");
  const rows = lines.filter((l) => l.includes("|")).map((l) => l.split("|") as [string, string]);
  const numbers = (s: string) => s.trim().split(/\s+/).map(Number);
  const columns = numbers(lines.find((l) => /^\s+-178\s/.test(l)) ?? "");
  if (columns.length !== W || columns.some((lon, i) => lon !== 4 * i - 178)) throw new Error("other columns");
  if (rows.length !== H || rows.some(([lat], i) => Number(lat) !== 89 - 2 * i)) throw new Error("other rows");
  const v = rows.reverse().flatMap(([lat, cells]) => {
    const row = numbers(cells).map((mhz) => within(Math.round(mhz * 10), 350));
    if (row.length !== W) throw new Error(`${row.length} values in row ${lat.trim()}`);
    return row;
  });
  return { at: seconds(/Valid At : (.+) UTC/.exec(text)?.[1]), w: W, h: H, v };
}

/** Points of whole degrees, longitude 0 to 359 and in each latitude -90 to 90; the pole's are of the last row. */
function readAurora(text: string): SpaceDoc["aurora"] {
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

/** Fetches NOAA's files and stores what they say. A file that fails is logged, and its part stays as stored. */
export async function refreshSpace(at: number, d: { bucket: Bucket; fetch: typeof fetch }): Promise<void> {
  const { fetch } = d; // the Worker's own refuses to be called as d's method
  const o = await d.bucket.get(SPACE_KEY);
  const doc: SpaceDoc = o ? await o.json<SpaceDoc>() : { v: 1, asOf: 0, flux: null, k: null, blackout: null, absorption: null, aurora: null };
  const renew = <P extends "flux" | "k" | "blackout" | "absorption" | "aurora">(part: P, path: string, read: (text: string) => SpaceDoc[P]) =>
    attempt(`space: ${path}`, (async () => {
      const res = await fetch(HOST + path, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(FETCH_MS) });
      if (!res.ok) throw new Error(`status ${res.status}`);
      doc[part] = read(await res.text());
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
  const fresh = (at: number | undefined, hours: number) => at !== undefined && now - at * 1000 <= hours * 3600_000;
  return {
    v: 1,
    asOf: doc.asOf,
    flux: fresh(doc.flux?.at, 48) ? doc.flux : null,
    // 6 hours from the end of its three: the next value is out only after the next three have ended.
    k: fresh(doc.k?.from, 9) ? doc.k : null,
    blackout: fresh(doc.blackout?.at, 1) ? doc.blackout : null,
    absorption: fresh(doc.absorption?.at, 1) ? doc.absorption : null,
    aurora: fresh(doc.aurora?.at, 2) ? doc.aurora : null,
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
