// The station report card's public requests (decisions 161, 170 and 171), read from the
// shards the daily run (tools/build-cards.mjs) writes to the bucket:
//   GET /v0/stations/{call}/card[?band=]       one station's headline figures, or one band's card
//   GET /v0/stations/{call}/at/{other}?band=&snr=[&mode=]   the expected report at the other station
//   GET /v0/cards/check                         the daily proof, with no callsigns
// One callsign per request and no listing of any kind (decision 161: no rankings; decision
// 171: no bulk collection of station figures). A card is one shard read.
import { ATTRIBUTION, isCall } from "./intake";
import { station } from "./stats";
import { BANDS, CALL, MODES } from "./station-model";
import { EARLY, LIMITS, META_KEY, RBN_KEY, STALE_S, TEXT, WITHHELD_KEY, WSPR_KEY, shardKey, shardOf, type Shard } from "./card-shape";
import { PROVISIONAL_KEY, RECEIVERS, type ProvisionalDoc } from "./provisional";
import { putOnceMore } from "./r2-retry";

export * from "./card-shape";
const CACHE_S = 3600;
/** A provisional card changes every 15 minutes (the design's section 3). */
const PROVISIONAL_CACHE_S = 300;

/** The station a callsign names, by train 1's call pattern after the project's station rule; null if it is no callsign. */
export function cardCall(given: string): string | null {
  const call = given.toUpperCase();
  if (!isCall(call)) return null;
  const s = station(call);
  return CALL.test(s) && isCall(s) ? s : null;
}

/**
 * Writes the withheld list where the daily run reads it, with the bucket key it already holds:
 * the run never needs the owner's token (train 3). The bucket is not served, and no route
 * reads the list back.
 */
export async function keepCardsWithheld(bucket: { put(key: string, value: string): Promise<unknown> }, calls: string[], atMs: number): Promise<void> {
  await putOnceMore(() => bucket.put(WITHHELD_KEY, JSON.stringify({ v: 1, at: Math.floor(atMs / 1000), calls })));
}

const CARD = /^\/v0\/stations\/([^/]+)\/card$/;
const AT = /^\/v0\/stations\/([^/]+)\/at\/([^/]+)$/;
const CHECK = "/v0/cards/check";
/** Whether a path is one of the three card requests (public: CORS like the other public calls). */
export const isCardPath = (path: string) => path === CHECK || CARD.test(path) || AT.test(path);
/** Whether a path asks for one station's figures by callsign: every reply carries X-Robots-Tag: noindex (decision 200). */
export const isStationCardPath = (path: string) => CARD.test(path) || AT.test(path);

export interface CardBucket {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; json<T>(): Promise<T> } | null>;
}
interface Deps {
  bucket: CardBucket;
  cache: Pick<Cache, "match" | "put">;
  now: number;
  /** The Worker's RBN_CHECK var: the RBN station check is served only when it is exactly "on". */
  rbnCheck?: string;
}

const refuse = (why: string) => Response.json({ why }, { status: 400 });
const noRun = () => Response.json({ why: TEXT.noRun }, { status: 503, headers: { "cache-control": "no-store" } });
const decode = (segment: string) => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return "";
  }
};
const CALL_WANT = "must be a callsign, at most 11 characters";
const BAND_WANT = `band: must be one of ${BANDS.join(", ")}`;
const r1 = (x: number) => Math.round(x * 10) / 10;

/** The three GETs. Every name in the request is checked before anything is read. */
export async function cardRoute(request: Request, url: URL, d: Deps): Promise<Response> {
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
  if (url.pathname === CHECK) return cached(request, new URL(CHECK, url.origin), d, () => checks(d));
  const card = CARD.exec(url.pathname), at = AT.exec(url.pathname);
  const call = cardCall(decode((card ?? at)![1]!));
  if (!call) return refuse(`call: ${CALL_WANT}`);
  if (card) {
    const band = url.searchParams.get("band");
    if (band !== null && !(BANDS as readonly string[]).includes(band)) return refuse(BAND_WANT);
    const key = new URL(`/v0/stations/${call}/card${band === null ? "" : `?band=${band}`}`, url.origin);
    return cached(request, key, d, () => cardReply(call, band, d));
  }
  const other = cardCall(decode(at![2]!));
  if (!other) return refuse(`other: ${CALL_WANT}`);
  const band = url.searchParams.get("band");
  if (band === null || !(BANDS as readonly string[]).includes(band)) return refuse(BAND_WANT);
  const snrText = url.searchParams.get("snr") ?? "";
  const snr = Number(snrText);
  if (!/^-?\d{1,2}$/.test(snrText) || Math.abs(snr) > 60) return refuse("snr: must be a whole number of dB from -60 to 60, the report you hear the other station at");
  const mode = url.searchParams.get("mode") ?? "FT8";
  if (!(MODES as readonly string[]).includes(mode)) return refuse(`mode: must be ${MODES.join(" or ")}`);
  const key = new URL(`/v0/stations/${call}/at/${other}?band=${band}&snr=${snr}&mode=${mode}`, url.origin);
  return cached(request, key, d, () => atReply(call, other, band, snr, mode, d));
}

/** Whether If-None-Match names this ETag: a list or *, weak or strong alike (RFC 9110, 13.1.2). The edge makes a compressed reply's ETag weak. */
const noneMatch = (header: string | null, etag: string) =>
  header !== null && (header.trim() === "*" || [...header.matchAll(/"[^"]*"/g)].some(([tag]) => tag === etag));

/**
 * Kept at the edge for an hour under a key that names only what was asked. The ETag is the run's
 * end, with -stale once the reply says so: a copy kept from before that moment is made again.
 */
async function cached(request: Request, key: URL, d: Deps, build: () => Promise<Response>): Promise<Response> {
  const keyRequest = new Request(key);
  let reply = await d.cache.match(keyRequest);
  const fresh = /^(?:W\/)?"(\d+)"$/.exec(reply?.headers.get("etag") ?? "");
  if (!reply || (fresh && stale(Number(fresh[1]), d))) {
    reply = await build();
    if (reply.status === 200) await d.cache.put(keyRequest, reply.clone());
  }
  const etag = reply.headers.get("etag");
  if (etag && noneMatch(request.headers.get("if-none-match"), etag)) return new Response(null, { status: 304, headers: { etag, "cache-control": reply.headers.get("cache-control") ?? "" } });
  return reply;
}
const answer = (body: { stale: boolean; [key: string]: unknown }, asOf: number, maxAge = CACHE_S) =>
  Response.json(body, { headers: { "cache-control": `public, max-age=${maxAge}`, etag: `"${asOf}${body.stale ? "-stale" : ""}"` } });

/** The run in force: the meta file, written after all of a run's shards, names its folder. */
async function runInForce(d: Deps): Promise<string | null> {
  const m = await d.bucket.get(META_KEY);
  return m ? (await m.json<Meta>()).set : null;
}
async function readShard(d: Deps, set: string, call: string): Promise<Shard | null> {
  const o = await d.bucket.get(shardKey(set, shardOf(call)));
  if (!o) return null;
  const bytes = new Uint8Array(await o.arrayBuffer());
  return JSON.parse(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text()) as Shard;
}
const stale = (asOf: number, d: Deps) => d.now / 1000 - asOf > STALE_S;

async function cardReply(call: string, band: string | null, d: Deps): Promise<Response> {
  const run = await runInForce(d);
  const shard = run === null ? null : await readShard(d, run, call);
  if (!shard) return noRun();
  const st = shard.stations[call];
  // A station the daily run never saw may have provisional figures: never one it saw.
  if (!st) {
    const reply = await provisionalReply(call, band, d);
    if (reply) return reply;
  }
  const bands: Record<string, unknown>[] = [];
  if (st?.modes)
    for (const mode of MODES)
      for (const b of BANDS) {
        const c = st.modes[mode]?.[b];
        if (!c || (band !== null && b !== band)) continue;
        const e = mode === EARLY.mode ? st.early?.[b] : undefined, early = e && { early: e };
        if (band !== null) bands.push({ mode, band: b, ...c, ...early });
        else {
          const why = Object.fromEntries(Object.entries(c.why).filter(([k]) => k === "sending" || k === "hearing"));
          bands.push({ mode, band: b, sending: c.sending, hearing: c.hearing, why, ...early });
        }
      }
  return answer(
    {
      v: 1,
      call,
      status: st?.status ?? "none",
      asOf: shard.asOf,
      stale: stale(shard.asOf, d),
      days: 7,
      ...(band !== null && { band }),
      bands,
      limits: LIMITS,
      attribution: ATTRIBUTION,
    },
    shard.asOf,
    // A station nobody has heard yet may be heard within the quarter hour: kept as a provisional card is.
    st ? CACHE_S : PROVISIONAL_CACHE_S,
  );
}

const LATER = ["hearing", "balance", "direction", "pattern", "dayNight", "worstHours", "reach", "middleHalf", "weekly"] as const;
/**
 * A newcomer's card from the cron's provisional figures (decision 170 (4)): status provisional
 * once a band has 10+ receivers (thin before), sending with no ± (none is measured for it yet)
 * and its receivers, every other part null until the first daily card, and an early figure beside
 * it where it has one to show. Null when it has none.
 */
async function provisionalReply(call: string, band: string | null, d: Deps): Promise<Response | null> {
  const o = await d.bucket.get(PROVISIONAL_KEY);
  const doc = o ? await o.json<ProvisionalDoc>() : null;
  const st = doc?.stations[call];
  if (!doc || !st) return null;
  const bands: Record<string, unknown>[] = [];
  let status = st === "withheld" ? "withheld" : "thin";
  if (st !== "withheld")
    for (const mode of MODES)
      for (const b of BANDS) {
        const e = st[mode]?.[b];
        if (!e) continue;
        if (e.receivers >= RECEIVERS) status = "provisional";
        if (band !== null && b !== band) continue;
        // A figure held back (not enough data, or a check) is not shown; its receivers are.
        const sending = e.db === null || e.why ? null : { db: e.db, pm: null, pairHours: e.pairHours, receivers: e.receivers };
        const later = band === null ? (["hearing"] as const) : LATER;
        const why = { ...(e.why && { sending: e.why }), ...Object.fromEntries(later.map((k) => [k, TEXT.firstCard])) };
        const early = e.early?.show && { early: { db: e.db, pm: e.early.pm, pairHours: e.pairHours, receivers: e.receivers } };
        bands.push({ mode, band: b, receivers: e.receivers, sending, ...Object.fromEntries(later.map((k) => [k, null])), why, ...early });
      }
  const body = { v: 1, call, status, asOf: doc.asOf, stale: stale(doc.asOf, d), days: 7, ...(band !== null && { band }), bands, limits: LIMITS, attribution: ATTRIBUTION };
  return answer(body, doc.asOf, PROVISIONAL_CACHE_S);
}

async function atReply(call: string, other: string, band: string, snr: number, mode: string, d: Deps): Promise<Response> {
  const same = shardOf(call) === shardOf(other);
  const run = await runInForce(d);
  if (run === null) return noRun();
  const [a, b] = await Promise.all([readShard(d, run, call), same ? null : readShard(d, run, other)]);
  const theirsShard = same ? a : b;
  if (!a || !theirsShard) return noRun();
  const me = a.stations[call], them = theirsShard.stations[other];
  const line = a.models[mode];
  const mine = me?.modes?.[mode]?.[band], theirs = them?.modes?.[mode]?.[band];
  let out: { expected: number | null; error: number | null; line: "full" | "plain" | null; why: string | null } = { expected: null, error: null, line: null, why: null };
  if (me?.status === "withheld" || them?.status === "withheld") out.why = TEXT.withheld;
  else if (!line?.atOtherEnd) out.why = line?.why ?? TEXT.notMeasured;
  else if (!mine?.sending || !theirs?.sending) out.why = TEXT.notEnough;
  else {
    const { full, plain } = line.atOtherEnd;
    const gap = mine.sending.db - theirs.sending.db;
    out = mine.hearing && theirs.hearing
      ? { expected: r1(full.c + full.snr * snr + full.sending * gap + full.hearing * (theirs.hearing.db - mine.hearing.db)), error: full.error, line: "full", why: null }
      : { expected: r1(plain.c + plain.snr * snr + plain.sending * gap), error: plain.error, line: "plain", why: TEXT.plainLine };
  }
  return answer({ v: 1, call, other, band, mode, snr, ...out, asOf: a.asOf, stale: stale(a.asOf, d), limits: LIMITS, attribution: ATTRIBUTION }, a.asOf);
}

interface Meta {
  v: 1;
  asOf: number;
  /** The run's folder under cards/v1/. */
  set: string;
  modes: Record<string, { fit: unknown; judged: unknown; checks: object; floors: object }>;
  /** The early figures' checks and floors by mode: beside `modes`, whose parts a Worker from before them serves whole. */
  early?: Record<string, { checks: unknown; floors: unknown }>;
}
interface WsprCheck {
  v: 1;
  licence: string;
  source: string;
  mode: string;
  days: unknown;
  matched: number;
  sameSide: number | null;
  clear: unknown;
}
interface RbnCheck {
  v: 1;
  terms: string;
  source: string;
  credit: string;
  mode: string;
  days: unknown;
  hearing: RbnSide;
  sending: RbnSide;
}
interface RbnSide {
  matched: number;
  sameSide: number | null;
  clear: unknown;
  tercile: number | null;
}
const rbnSide = (s: RbnSide) => ({ matched: s.matched, sameSide: s.sameSide, clear: s.clear, tercile: s.tercile });
/**
 * The daily proof: each mode's checks, and apart the monthly WSPR hearing check, under its own
 * licence, and the RBN station check, with RBN's credit, when the daily run made one and the
 * Worker's own switch is on (decision 176: off until RBN says yes, whatever the bucket holds).
 */
async function checks(d: Deps): Promise<Response> {
  const [m, w, b] = await Promise.all([d.bucket.get(META_KEY), d.bucket.get(WSPR_KEY), d.bucket.get(RBN_KEY)]);
  if (!m) return noRun();
  const meta = await m.json<Meta>();
  const x = w ? await w.json<WsprCheck>() : null;
  const y = b && d.rbnCheck === "on" ? await b.json<RbnCheck>() : null;
  const modes = Object.fromEntries(
    Object.entries(meta.modes).map(([k, v]) => {
      const e = meta.early?.[k];
      return [k, { fit: v.fit, judged: v.judged, checks: { ...v.checks, ...(e && { early: e.checks }) }, floors: { ...v.floors, ...(e && { early: e.floors }) } }];
    }),
  );
  const wspr = x && { v: x.v, licence: x.licence, source: x.source, mode: x.mode, days: x.days, matched: x.matched, sameSide: x.sameSide, clear: x.clear };
  const rbn = y && { v: y.v, terms: y.terms, source: y.source, credit: y.credit, mode: y.mode, days: y.days, hearing: rbnSide(y.hearing), sending: rbnSide(y.sending) };
  return answer({ v: 1, asOf: meta.asOf, stale: stale(meta.asOf, d), modes, wspr, rbn, attribution: ATTRIBUTION }, meta.asOf);
}
