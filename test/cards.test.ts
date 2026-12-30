// The station report card's public requests (decisions 161, 170 and 171): GET
// /v0/stations/{call}/card, GET /v0/stations/{call}/at/{other} and GET /v0/cards/check, read
// from the shards the daily run writes. Every callsign here is made up (Q prefix).
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BandCard, Shard, StoredStation } from "../src/cards";
import type { ProvisionalDoc } from "../src/provisional";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const C = await import("../src/cards");
const { default: worker } = await import("../src/index");
const { ATTRIBUTION, PUBLIC } = await import("../src/intake");
const { valid } = await import("./json-schema");
const { PROVISIONAL_KEY } = await import("../src/provisional");
const { default: cardSchema } = await import("../schema/v0/card-reply.schema.json");
const { default: atSchema } = await import("../schema/v0/card-at-reply.schema.json");
const { default: checkSchema } = await import("../schema/v0/cards-check-reply.schema.json");
const { default: cardExample } = await import("../examples/v0/card-reply.json");
const { default: bandExample } = await import("../examples/v0/card-band-reply.json");
const { default: provisionalExample } = await import("../examples/v0/card-provisional-reply.json");
const { default: atExample } = await import("../examples/v0/card-at-reply.json");
const { default: checkExample } = await import("../examples/v0/cards-check-reply.json");

const AS_OF = 1_796_428_800; // a UTC midnight: the end of the last full day the run covers
const NOW_MS = (AS_OF + 3600) * 1000;

const part = (db: number) => ({ db, pm: 2.5, pairHours: 120 });
function band(over: Partial<BandCard> = {}): BandCard {
  return {
    sending: part(2.1), hearing: part(-0.4), balance: { db: 2.5, pm: 3.4 },
    direction: { db: [3, -3.2, 0, 0.5, null, null, null, null] }, pattern: { best: "N", worst: "NE", spread: 6.2 },
    dayNight: { db: -3.1 }, worstHours: { worst: 14, swing: 7.4 },
    reach: { receivers: 41, far: 12, area: { receivers: 30, far: 9 } },
    middleHalf: { sending: [-1.8, 1.9], hearing: [-1.2, 1.4] },
    weekly: { weeks: [{ to: AS_OF - 7 * 86400, sending: 1.9, hearing: -0.2 }, { to: AS_OF, sending: 2.1, hearing: -0.4 }], changed: { sending: false, hearing: false } },
    why: {},
    ...over,
  };
}
const NOT = "not enough data";
const thinBand = (): BandCard => ({
  sending: null, hearing: null, balance: null, direction: null, pattern: null, dayNight: null, worstHours: null, reach: null, middleHalf: null, weekly: null,
  why: { sending: NOT, hearing: NOT, balance: NOT, direction: NOT, pattern: NOT, dayNight: NOT, worstHours: NOT, reach: NOT, middleHalf: NOT, weekly: NOT },
});
const atOtherEnd = { full: { c: -1, snr: 0.5, sending: 0.79, hearing: 0.72, error: 5.8 }, plain: { c: -2, snr: 0.55, sending: 0.8, error: 6.6 } };

/** Each fixture station goes in the shard its call names, as the daily run puts it. */
const STATIONS: Record<string, StoredStation> = {
  Q1DX: { status: "full", modes: { FT8: { "20m": band(), "40m": band({ hearing: null, balance: null, why: { hearing: NOT, balance: NOT } }) }, FT4: { "20m": band() } } },
  Q2DX: { status: "full", modes: { FT8: { "20m": band({ sending: part(-1), hearing: part(1.5) }), "40m": band({ hearing: null, balance: null, why: { hearing: NOT, balance: NOT } }) } } },
  Q3THIN: { status: "thin", modes: { FT8: { "20m": thinBand() } } },
  Q4GONE: { status: "withheld" },
};

function fakeBucket() {
  const held = new Map<string, Uint8Array | string>();
  const reads: string[] = [];
  return {
    held, reads,
    async get(key: string) {
      reads.push(key);
      const v = held.get(key);
      if (v === undefined) return null;
      const bytes = typeof v === "string" ? new TextEncoder().encode(v) : v;
      return { arrayBuffer: async () => Uint8Array.from(bytes).buffer, json: async () => JSON.parse(new TextDecoder().decode(bytes)), text: async () => new TextDecoder().decode(bytes) };
    },
    async put(key: string, value: string) { held.set(key, value); },
    async delete(key: string) { held.delete(key); },
  };
}
function fakeCache() {
  const held = new Map<string, { body: string; init: ResponseInit }>();
  return {
    held,
    async match(key: Request | string) {
      const e = held.get(typeof key === "string" ? key : key.url);
      return e ? new Response(e.body, e.init) : undefined;
    },
    async put(key: Request | string, r: Response) {
      held.set(typeof key === "string" ? key : key.url, { body: await r.text(), init: { status: r.status, headers: [...r.headers] } });
    },
  };
}

/** Every shard of a run, gzipped, as tools/build-cards.mjs writes them: each station in the shard its call names. */
function shardFiles(stations: Record<string, StoredStation>, asOf = AS_OF) {
  const files = new Map<string, Uint8Array>();
  for (let i = 0; i < C.SHARDS; i++) {
    const shard = i.toString(16).padStart(3, "0");
    const st = Object.fromEntries(Object.keys(stations).sort().filter((c) => C.shardOf(c) === shard).map((c) => [c, stations[c]!]));
    const doc: Shard = { v: 1, asOf, shard, models: { FT8: { atOtherEnd }, FT4: { atOtherEnd: null } }, stations: st };
    files.set(C.shardKey(asOf, shard), gzipSync(JSON.stringify(doc)));
  }
  return files;
}
const FILES = shardFiles(STATIONS);

const meta = {
  v: 1, asOf: AS_OF, set: String(AS_OF),
  modes: {
    FT8: {
      fit: ["2026-12-05T00:00:00.000Z", "2026-12-12T00:00:00.000Z"], judged: ["2026-12-12T00:00:00.000Z", "2026-12-13T00:00:00.000Z"],
      checks: {
        nextDay: { figure: 0.157, n: 2000, pass: true },
        coverage: { sending: { plusMinus: { "50+": 2.5, "100+": 2.1, "200+": 1.6, "500+": 1.1 }, figure: 0.8, n: 900, pass: true, held: 720, runs: 1 }, hearing: { plusMinus: { "50+": 2.4, "100+": 2, "200+": 1.5, "500+": 1 }, figure: 0.79, n: 800, pass: true, held: 632, runs: 1 }, balance: { plusMinus: { "50+": 3.4, "100+": 2.9, "200+": 2.3, "500+": 1.6 }, figure: 0.8, n: 700, pass: true, held: 560, runs: 1 } },
        direction: { figure: 0.91, n: 400, pass: true, held: 364, runs: 1 },
        dayNight: { figure: 0.86, n: 150, pass: true, held: 129, runs: 3 },
        balance: { figure: 0.74, n: 5000, pass: true, held: 3700, runs: 1 },
        atOtherEnd: { figure: 0.266, n: 600, pass: true, before: 7.9, after: 5.8 },
        provisional: { "10-29": { figure: 1.8, n: 140, pass: true, runs: 2 }, "30+": { figure: 1.2, n: 60, pass: false, runs: 7, why: "too few to judge" } },
      },
      floors: { nextDayCut: 0.1, coverage: [0.75, 0.85], direction: 0.8, dayNight: 0.8, balance: 0.65, provisional: [2.5, 2] },
    },
  },
};
const wspr = {
  v: 1, licence: "CC BY-NC 4.0", source: "Derived from WSPR spots fetched from wspr.live",
  days: ["2026-12-06", "2026-12-12"], mode: "FT8", matched: 1200, sameSide: 0.75, clear: { n: 300, sameSide: 0.91 },
};
// As the example gives it: the example is a reply this route gives.
const rbn = checkExample.rbn;

let bucket: ReturnType<typeof fakeBucket>, cache: ReturnType<typeof fakeCache>, env: Env;
beforeEach(() => {
  bucket = fakeBucket();
  cache = fakeCache();
  (globalThis as { caches?: unknown }).caches = { default: cache };
  env = { CARDS: bucket, RBN_CHECK: "on" } as unknown as Env;
  for (const [k, v] of FILES) bucket.held.set(k, v);
  bucket.held.set(C.META_KEY, JSON.stringify(meta));
  bucket.held.set(C.WSPR_KEY, JSON.stringify(wspr));
  bucket.held.set(C.RBN_KEY, JSON.stringify(rbn));
  vi.useFakeTimers({ now: NOW_MS, toFake: ["Date"] });
  return () => vi.useRealTimers();
});
const get = (path: string, init?: RequestInit) => worker.fetch(new Request(`https://api.openspotting.org${path}`, init), env);
const json = async (path: string) => {
  const r = await get(path);
  return { r, body: (await r.json()) as Record<string, unknown> };
};

describe("promise 3: the three GETs answer per their schemas, with credit, CORS like the other public calls", () => {
  it("are public GETs, listed for the API's record of changes", () => {
    expect(PUBLIC["/v0/stations/{call}/card"]).toBe("GET");
    expect(PUBLIC["/v0/stations/{call}/at/{other}"]).toBe("GET");
    expect(PUBLIC["/v0/cards/check"]).toBe("GET");
  });

  it("the headline card: each band's sending and hearing, with its limits and credit", async () => {
    const { r, body } = await json("/v0/stations/Q1DX/card");
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(r.headers.get("etag")).toBe(`"${AS_OF}"`);
    expect(body).toMatchObject({ v: 1, call: "Q1DX", status: "full", asOf: AS_OF, stale: false, days: 7, attribution: ATTRIBUTION, limits: C.LIMITS });
    expect(body.bands).toEqual([
      { mode: "FT8", band: "40m", sending: part(2.1), hearing: null, why: { hearing: NOT } },
      { mode: "FT8", band: "20m", sending: part(2.1), hearing: part(-0.4), why: {} },
      { mode: "FT4", band: "20m", sending: part(2.1), hearing: part(-0.4), why: {} },
    ]);
    expect(valid(cardSchema, body)).toBe(true);
  });

  it("one band's full card, both modes", async () => {
    const { body } = await json("/v0/stations/Q1DX/card?band=20m");
    expect(body.band).toBe("20m");
    expect(body.bands).toEqual([{ mode: "FT8", band: "20m", ...band() }, { mode: "FT4", band: "20m", ...band() }]);
    expect(valid(cardSchema, body)).toBe(true);
  });

  it("a callsign the run never saw: 200 with status none", async () => {
    const { r, body } = await json("/v0/stations/Q9ZZ/card");
    expect(r.status).toBe(200);
    expect(body).toMatchObject({ call: "Q9ZZ", status: "none", bands: [], asOf: AS_OF, attribution: ATTRIBUTION });
    expect(valid(cardSchema, body)).toBe(true);
  });

  it("a removed callsign: status withheld and no figures", async () => {
    const { r, body } = await json("/v0/stations/Q4GONE/card?band=20m");
    expect(r.status).toBe(200);
    expect(body).toMatchObject({ call: "Q4GONE", status: "withheld", bands: [] });
    expect(valid(cardSchema, body)).toBe(true);
  });

  it("asks by the station's base: a portable form gets the base call's card", async () => {
    const { body } = await json("/v0/stations/Q1DX%2FP/card");
    expect(body).toMatchObject({ call: "Q1DX", status: "full" });
  });

  it("is marked stale once the run is over 36 hours old", async () => {
    vi.setSystemTime((AS_OF + 36 * 3600 + 1) * 1000);
    const { body } = await json("/v0/stations/Q1DX/card");
    expect(body.stale).toBe(true);
  });

  it("answers 304 to a matching If-None-Match", async () => {
    const r = await get("/v0/stations/Q1DX/card", { headers: { "if-none-match": `"${AS_OF}"` } });
    expect(r.status).toBe(304);
  });

  // A compressed reply leaves the edge with its ETag made weak, W/"...", and a client sends that back.
  it("answers 304 to the weak form, a list holding it, and *, and 200 to anything else", async () => {
    const status = async (value: string) => (await get("/v0/stations/Q1DX/card", { headers: { "if-none-match": value } })).status;
    for (const same of [`W/"${AS_OF}"`, `"1", W/"${AS_OF}"`, `"${AS_OF}","1"`, "*"]) expect(await status(same), same).toBe(304);
    for (const other of ['"1"', 'W/"1", "2"', `${AS_OF}`, `"${AS_OF}0"`]) expect(await status(other), other).toBe(200);
  });

  // stale turns true with the clock while asOf stays: a 304 must not confirm a copy that says false.
  it("over 36 hours the ETag is another, and a copy kept at the edge from before is made again", async () => {
    for (const path of ["/v0/stations/Q1DX/card", "/v0/stations/Q1DX/card?band=20m", "/v0/stations/Q1DX/at/Q2DX?band=20m&snr=-10", "/v0/cards/check"]) {
      const status = async (value: string) => (await get(path, { headers: { "if-none-match": value } })).status;
      vi.setSystemTime((AS_OF + 36 * 3600) * 1000);
      expect((await json(path)).body.stale, path).toBe(false); // now kept at the edge
      expect(await status(`"${AS_OF}"`), path).toBe(304);
      vi.setSystemTime((AS_OF + 36 * 3600 + 1) * 1000);
      for (const old of [`"${AS_OF}"`, `W/"${AS_OF}"`]) expect(await status(old), `${path} ${old}`).toBe(200);
      const { r, body } = await json(path);
      expect([r.headers.get("etag"), body.stale], path).toEqual([`"${AS_OF}-stale"`, true]);
      for (const same of [`"${AS_OF}-stale"`, `W/"${AS_OF}-stale"`]) expect(await status(same), `${path} ${same}`).toBe(304);
    }
  });

  // The three schemas say what an error carries: {"why"} with 400 and 503, plain text with 404 and 405.
  it("answers its errors as the schemas say", async () => {
    const plain = (r: Response) => !(r.headers.get("content-type") ?? "").includes("json");
    const refused = await json("/v0/stations/Q1DX/card?band=20M");
    expect([refused.r.status, refused.body]).toEqual([400, { why: expect.any(String) }]);
    for (const [path, init, status] of [["/v0/stations/Q1DX/P/card", {}, 404], ["/v0/stations/Q1DX/card", { method: "POST" }, 405], ["/v0/cards/check", { method: "POST" }, 405]] as const) {
      const r = await get(path, init);
      expect([r.status, plain(r)], path).toEqual([status, true]);
    }
    bucket.held.clear();
    for (const path of ["/v0/stations/Q1DX/card", "/v0/stations/Q1DX/at/Q2DX?band=20m&snr=-10", "/v0/cards/check"]) {
      const { r, body } = await json(path);
      expect([r.status, body], path).toEqual([503, { why: expect.any(String) }]);
    }
    expect(cardSchema.description).toContain("Errors are a 400 or 503 with {\"why\": ...}, or a 404 or 405 in plain text");
    expect(atSchema.description).toContain("Errors are a 400 or 503 with {\"why\": ...}, or a 404 or 405 in plain text");
    expect(checkSchema.description).toContain("Errors are a 503 with {\"why\": ...}, or a 405 in plain text");
  });

  it("the expected report at the other station: the full line when both have a hearing figure", async () => {
    const { r, body } = await json("/v0/stations/Q1DX/at/Q2DX?band=20m&snr=-10");
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    // -1 + 0.5 x -10 + 0.79 x (2.1 - -1) + 0.72 x (1.5 - -0.4)
    expect(body).toMatchObject({ v: 1, call: "Q1DX", other: "Q2DX", band: "20m", mode: "FT8", snr: -10, expected: -2.2, error: 5.8, line: "full", why: null, attribution: ATTRIBUTION });
    expect(valid(atSchema, body)).toBe(true);
  });

  it("falls back to the plain line, and says so, when the other station has no hearing figure", async () => {
    const { body } = await json("/v0/stations/Q2DX/at/Q1DX?band=40m&snr=-10");
    // -2 + 0.55 x -10 + 0.8 x (2.1 - 2.1)
    expect(body).toMatchObject({ expected: -7.5, error: 6.6, line: "plain", why: C.WHY.plainLine });
    expect(valid(atSchema, body)).toBe(true);
  });

  it("gives no figure, with the reason, for a station without sending figures, a withheld one, or a mode whose line is not measured", async () => {
    for (const [path, why] of [
      ["/v0/stations/Q1DX/at/Q3THIN?band=20m&snr=-10", NOT],
      ["/v0/stations/Q1DX/at/Q9ZZ?band=20m&snr=-10", NOT],
      ["/v0/stations/Q1DX/at/Q4GONE?band=20m&snr=-10", C.WHY.withheld],
      ["/v0/stations/Q4GONE/at/Q1DX?band=20m&snr=-10", C.WHY.withheld],
      ["/v0/stations/Q1DX/at/Q2DX?band=20m&snr=-10&mode=FT4", C.WHY.notMeasured],
    ] as const) {
      const { r, body } = await json(path);
      expect(r.status, path).toBe(200);
      expect(body, path).toMatchObject({ expected: null, error: null, line: null, why });
      expect(valid(atSchema, body), path).toBe(true);
    }
  });

  it("the daily proof: each mode's checks, and the WSPR hearing check apart, labelled with its own licence", async () => {
    const { r, body } = await json("/v0/cards/check");
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(body).toMatchObject({ v: 1, asOf: AS_OF, stale: false, modes: meta.modes, wspr, rbn, attribution: ATTRIBUTION });
    expect(valid(checkSchema, body)).toBe(true);
  });

  it("the RBN station check, when the daily run wrote it, beside the WSPR check; null when it did not", async () => {
    expect((await json("/v0/cards/check")).body.rbn).toEqual(rbn);
    expect(rbn).toMatchObject({ terms: C.TEXT.rbnTerms, source: C.TEXT.rbnSource, credit: C.TEXT.rbnCredit });
    bucket.held.delete(C.RBN_KEY);
    (globalThis as { caches?: unknown }).caches = { default: fakeCache() };
    const { body } = await json("/v0/cards/check");
    expect(body).toMatchObject({ wspr, rbn: null });
    expect(valid(checkSchema, body)).toBe(true);
  });

  it("the RBN check is served only while the Worker's own RBN_CHECK is exactly on, whatever the bucket holds", async () => {
    for (const RBN_CHECK of [undefined, "off", "ON", "yes", ""]) {
      env = { CARDS: bucket, ...(RBN_CHECK === undefined ? {} : { RBN_CHECK }) } as unknown as Env;
      (globalThis as { caches?: unknown }).caches = { default: fakeCache() };
      expect(bucket.held.has(C.RBN_KEY)).toBe(true);
      const { r, body } = await json("/v0/cards/check");
      expect(r.status, RBN_CHECK).toBe(200);
      expect(body, RBN_CHECK).toMatchObject({ wspr, rbn: null });
      expect(valid(checkSchema, body)).toBe(true);
    }
    env = { CARDS: bucket, RBN_CHECK: "on" } as unknown as Env;
    (globalThis as { caches?: unknown }).caches = { default: fakeCache() };
    expect((await json("/v0/cards/check")).body.rbn).toEqual(rbn);
  });

  it("wrangler.jsonc: RBN_CHECK is a plain var, off", () => {
    const config = JSON.parse(readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "")) as { vars: Record<string, string> };
    expect(config.vars.RBN_CHECK).toBe("off");
  });

  it("no card reply carries a separate credit: its attribution starts with OSN's own credit (owner, 2026-12-14)", async () => {
    for (const path of [
      "/v0/stations/Q1DX/card", "/v0/stations/Q1DX/card?band=20m", "/v0/stations/Q9ZZ/card", "/v0/stations/Q3THIN/card",
      "/v0/stations/Q4GONE/card", "/v0/stations/Q1DX/at/Q2DX?band=20m&snr=-10", "/v0/cards/check",
    ]) {
      const { body } = await json(path);
      expect(body, path).not.toHaveProperty("credit");
      expect(body.attribution, path).toBe(ATTRIBUTION);
      expect(String(body.attribution).startsWith("Data from the Open Spotting Network (openspotting.org). "), path).toBe(true);
    }
  });

  it("the daily proof before any run: 503 with the reason", async () => {
    bucket.held.delete(C.META_KEY);
    const r = await get("/v0/cards/check");
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ why: C.WHY.noRun });
  });

  it("a card before any run: 503 with the reason, never a guess", async () => {
    for (const k of [...bucket.held.keys()]) bucket.held.delete(k);
    const r = await get("/v0/stations/Q1DX/card");
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ why: C.WHY.noRun });
  });

  it("answers a browser's preflight like the other public calls", async () => {
    for (const path of ["/v0/stations/Q1DX/card", "/v0/stations/Q1DX/at/Q2DX", "/v0/cards/check"]) {
      const r = await get(path, { method: "OPTIONS" });
      expect(r.status, path).toBe(204);
      expect(r.headers.get("access-control-allow-origin")).toBe("*");
      expect(r.headers.get("access-control-allow-methods")).toBe("GET");
    }
  });

  it("refuses any method but GET", async () => {
    const r = await get("/v0/stations/Q1DX/card", { method: "POST", body: "{}" });
    expect(r.status).toBe(405);
    expect(r.headers.get("allow")).toBe("GET");
  });

  it("the published examples are replies these routes give, and match the schemas", async () => {
    expect(valid(cardSchema, cardExample)).toBe(true);
    expect(valid(cardSchema, bandExample)).toBe(true);
    expect(valid(atSchema, atExample)).toBe(true);
    expect(valid(checkSchema, checkExample)).toBe(true);
    // The example's station has a band with an early figure, and its check the early figures' own.
    const Q1DX: StoredStation = { ...STATIONS.Q1DX!, modes: { ...STATIONS.Q1DX!.modes, FT8: { ...STATIONS.Q1DX!.modes!.FT8, "15m": thinBand() } }, early: { "15m": { db: -1.8, pm: 3.4, pairHours: 31, receivers: 22 } } };
    for (const [k, v] of shardFiles({ ...STATIONS, Q1DX })) bucket.held.set(k, v);
    const { early: checks } = checkExample.modes.FT8.checks, { early: floors } = checkExample.modes.FT8.floors;
    bucket.held.set(C.META_KEY, JSON.stringify({ ...meta, early: { FT8: { checks, floors } } }));
    expect((await json("/v0/stations/Q1DX/card")).body).toEqual(cardExample);
    expect((await json("/v0/stations/Q1DX/card?band=20m")).body).toEqual(bandExample);
    expect((await json("/v0/stations/Q1DX/at/Q2DX?band=20m&snr=-10")).body).toEqual(atExample);
    expect((await json("/v0/cards/check")).body).toEqual(checkExample);
  });

  it("the provisional example is the reply for a station with no daily card: a figure in sending that is not for offset", async () => {
    expect(valid(cardSchema, provisionalExample)).toBe(true);
    const doc: ProvisionalDoc = { v: 1, asOf: provisionalExample.asOf, stations: { Q1DX: { FT8: {
      "40m": { db: 0.7, pairHours: 14, receivers: 12, why: C.TEXT.tooFew },
      "20m": { db: 1.6, pairHours: 58, receivers: 34, early: { pm: 2.5, show: true } },
    } } } };
    const { Q1DX: _, ...others } = STATIONS;
    for (const [k, v] of shardFiles(others)) bucket.held.set(k, v);
    bucket.held.set(PROVISIONAL_KEY, JSON.stringify(doc));
    expect((await json("/v0/stations/Q1DX/card")).body).toEqual(provisionalExample);
    expect(provisionalExample.status).toBe("provisional");
    expect(provisionalExample.bands.some((b) => b.sending !== null)).toBe(true);
  });

  it("is no longer a DRAFT (owner, 2026-12-16), but the RBN check still is", () => {
    const { rbn: rbnSchema, ...checkProps } = checkSchema.properties;
    const { rbn: rbnExample, ...checkRest } = checkExample;
    const checkText = JSON.stringify({ ...checkSchema, properties: checkProps }).replace("the monthly RBN station check (DRAFT)", "");
    for (const text of [JSON.stringify([cardSchema, atSchema, cardExample, bandExample, atExample, checkRest]), checkText]) expect(text).not.toContain("DRAFT");
    expect(JSON.stringify(rbnSchema)).toContain("DRAFT");
    expect(JSON.stringify(rbnExample)).toContain("DRAFT");
    const entries = (JSON.parse(readFileSync("api-changes.json", "utf8")) as { entries: { rev: number; kind: string; title: string; what: string; effective: string | null }[] }).entries;
    const rev = (n: number) => entries.find((e) => e.rev === n)!;
    for (const n of [39, 44]) expect(rev(n).title + rev(n).what).not.toContain("DRAFT");
    expect(rev(45).title).toMatch(/^DRAFT: /);
    expect(entries.find((e) => e.kind === "notice" && e.title.startsWith("The station report card"))).toMatchObject({ rev: 51, effective: "2026-12-16" });
  });

  it("no key or text in a schema or example assumes the other station's gender: the line is atOtherEnd", () => {
    const text = JSON.stringify([cardSchema, atSchema, checkSchema, cardExample, bandExample, atExample, checkExample]);
    expect(text).not.toMatch(/\b(he|she|his|her|him|hers)\b/i);
    expect(text).not.toMatch(/[a-z](His|Her|Him)[A-Z]/);
    expect(JSON.stringify(checkExample)).toContain('"atOtherEnd"');
  });

  it("the schemas refuse what the replies must not carry: a rank, a second station, a headline part on a band card", () => {
    expect(valid(cardSchema, { ...cardExample, rank: 1 })).toBe(false);
    expect(valid(cardSchema, { ...cardExample, bands: [{ ...cardExample.bands[0], call: "Q2DX" }] })).toBe(false);
    expect(valid(cardSchema, { ...bandExample, bands: [cardExample.bands[1]] })).toBe(false);
    expect(valid(cardSchema, { ...cardExample, status: "ranked" })).toBe(false);
    expect(valid(atSchema, { ...atExample, sending: 2.1 })).toBe(false);
    expect(valid(checkSchema, { ...checkExample, wspr: { ...checkExample.wspr, licence: "CC BY 4.0" } })).toBe(false);
    // The RBN check claims no licence, carries RBN's credit, and gives shares, never dB.
    expect(valid(checkSchema, { ...checkExample, rbn: { ...checkExample.rbn, licence: "CC BY 4.0" } })).toBe(false);
    expect(valid(checkSchema, { ...checkExample, rbn: { ...checkExample.rbn, credit: "RBN" } })).toBe(false);
    expect(valid(checkSchema, { ...checkExample, rbn: { ...checkExample.rbn, hearing: { ...checkExample.rbn.hearing, db: 2.1 } } })).toBe(false);
    expect(valid(checkSchema, { ...checkExample, rbn: { ...checkExample.rbn, sending: { ...checkExample.rbn.sending, tercile: 1.5 } } })).toBe(false);
    // The provisional check: by receivers, 10-29 and 30+ only, each a check with no other key.
    const ft8 = checkExample.modes.FT8;
    const provisional = (p: unknown) => ({ ...checkExample, modes: { FT8: { ...ft8, checks: { ...ft8.checks, provisional: p } } } });
    expect(ft8.checks.provisional).toBeDefined();
    expect(valid(checkSchema, provisional({ ...ft8.checks.provisional, "50+": ft8.checks.provisional["30+"] }))).toBe(false);
    expect(valid(checkSchema, provisional({ "10-29": ft8.checks.provisional["10-29"] }))).toBe(false);
    expect(valid(checkSchema, provisional({ ...ft8.checks.provisional, "30+": { ...ft8.checks.provisional["30+"], call: "Q1DX" } }))).toBe(false);
    expect(valid(checkSchema, { ...checkExample, modes: { FT8: { ...ft8, floors: { ...ft8.floors, provisional: [2.5] } } } })).toBe(false);
  });
});

describe("promise 4: no route returns more than one station's card", () => {
  it("a card names only the station asked for, though its shard holds others", async () => {
    // Every fixture call in one shard, so the shard read holds them all.
    for (const k of [...bucket.held.keys()]) if (k.startsWith("cards/v1/") && k !== C.META_KEY && k !== C.WSPR_KEY && k !== C.RBN_KEY) bucket.held.delete(k);
    const doc: Shard = { v: 1, asOf: AS_OF, shard: C.shardOf("Q1DX"), models: { FT8: { atOtherEnd }, FT4: { atOtherEnd: null } }, stations: STATIONS };
    bucket.held.set(C.shardKey(AS_OF, C.shardOf("Q1DX")), gzipSync(JSON.stringify(doc)));
    for (const q of ["", "?band=20m", "?band=40m"]) {
      const text = await (await get(`/v0/stations/Q1DX/card${q}`)).text();
      for (const other of ["Q2DX", "Q3THIN", "Q4GONE"]) expect(text).not.toContain(other);
    }
  });

  it("the expected-report reply carries one number, not the other station's figures", async () => {
    const { body } = await json("/v0/stations/Q1DX/at/Q2DX?band=20m&snr=-10");
    expect(Object.keys(body).sort()).toEqual(["asOf", "attribution", "band", "call", "error", "expected", "limits", "line", "mode", "other", "snr", "stale", "v", "why"]);
  });

  it.each([
    "/v0/cards", "/v0/cards/", "/v0/stations/card", "/v0/stations//card", "/v0/stations/Q1DX/cards", "/v0/stations/Q1DX/card/Q2DX",
    "/v0/stations/Q1DX/at", "/v0/stations/Q1DX/at/", "/v0/cards/v1/000", "/v0/cards/meta", "/v0/stations/Q1DX,Q2DX/card",
  ])("%s is no list of cards", async (path) => {
    const r = await get(path);
    expect([400, 404]).toContain(r.status);
    expect(await r.text()).not.toMatch(/Q1DX"|Q2DX"|sending/);
  });

  it("the daily proof names no station", async () => {
    const text = await (await get("/v0/cards/check")).text();
    expect(text).not.toMatch(/Q[0-9][A-Z]/);
  });
});

describe("promise 5: a reader finds any station with one shard read", () => {
  it("shards are three hex digits, the same for the same call everywhere", () => {
    expect(C.SHARDS).toBe(4096);
    for (const call of ["Q1DX", "Q2DX", "Q0TEST", "Q1A/Q2B"]) {
      expect(C.shardOf(call)).toMatch(/^[0-9a-f]{3}$/);
      expect(C.shardOf(call)).toBe(C.shardOf(call));
    }
    expect(C.shardKey(AS_OF, "0a1")).toBe(`cards/v1/${AS_OF}/0a1.json.gz`);
    // Spread over the shards: 4,096 made-up calls land in well over half of them.
    const seen = new Set(Array.from({ length: 4096 }, (_, i) => C.shardOf(`Q${i % 10}${String.fromCharCode(65 + (i % 26))}${i}`)));
    expect(seen.size).toBeGreaterThan(2000);
  });

  // Since train 3 the meta file names the run in force (promise 7 there), so a card is its
  // own shard of that run, after the meta file: never a second shard, never a listing.
  it("a card is one shard read, after the meta file that names the run", async () => {
    await get("/v0/stations/Q1DX/card?band=20m");
    expect(bucket.reads).toEqual([C.META_KEY, C.shardKey(AS_OF, C.shardOf("Q1DX"))]);
    bucket.reads.length = 0;
    // A station the run never saw: its shard, then the cron's provisional figures (decision 170 (4)).
    await get("/v0/stations/Q9ZZ/card");
    expect(bucket.reads).toEqual([C.META_KEY, C.shardKey(AS_OF, C.shardOf("Q9ZZ")), "cards/v1/provisional.json"]);
  });

  it("the second request for a card is the edge's copy", async () => {
    await get("/v0/stations/Q1DX/card");
    const reads = bucket.reads.length;
    expect((await get("/v0/stations/q1dx/card")).status).toBe(200);
    expect(bucket.reads.length).toBe(reads);
  });
});

describe("promise 8: input names are checked before any lookup", () => {
  it.each([
    ["/v0/stations/Q/card", "call"], ["/v0/stations/1234/card", "call"], ["/v0/stations/QQQQ/card", "call"], ["/v0/stations/Q1DX-1/card", "call"],
    ["/v0/stations/Q1DX%0AQ2DX/card", "call"], ["/v0/stations/Q1DXXXXXXXXX/card", "call"], ["/v0/stations/..%2FQ1DX/card", "call"], ["/v0/stations/Q1D%20X/card", "call"],
    ["/v0/stations/%E2%80%8BQ1DX/card", "call"], ["/v0/stations/%ZZ/card", "call"],
    ["/v0/stations/Q1DX/card?band=2m", "band"], ["/v0/stations/Q1DX/card?band=", "band"],
    ["/v0/stations/Q1DX/at/Q-2?band=20m&snr=-10", "other"], ["/v0/stations/Q1DX/at/Q2DX?band=20m", "snr"], ["/v0/stations/Q1DX/at/Q2DX?snr=-10", "band"],
    ["/v0/stations/Q1DX/at/Q2DX?band=20m&snr=-10.5", "snr"], ["/v0/stations/Q1DX/at/Q2DX?band=20m&snr=61", "snr"], ["/v0/stations/Q1DX/at/Q2DX?band=20m&snr=-10&mode=JT65", "mode"],
  ])("%s is refused (%s) with 400, and nothing is read", async (path, field) => {
    const r = await get(path);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { why: string }).why).toMatch(new RegExp(`^${field}:`));
    expect(bucket.reads).toEqual([]);
  });

  it("takes small letters as capitals", async () => {
    expect((await json("/v0/stations/q1dx/card")).body.call).toBe("Q1DX");
  });
});

describe("train 3, promise 7: the meta file, written last, names the run in force", () => {
  const OLD = AS_OF - 86400;
  const oldStations: Record<string, StoredStation> = { ...STATIONS, Q1DX: { status: "full", modes: { FT8: { "20m": band({ sending: part(-3.3) }) } } } };

  it("a later run's shards, half written, are not seen while the meta file names the earlier run", async () => {
    for (const k of [...bucket.held.keys()]) bucket.held.delete(k);
    for (const [k, v] of shardFiles(oldStations, OLD)) bucket.held.set(k, v);
    bucket.held.set(C.META_KEY, JSON.stringify({ ...meta, asOf: OLD, set: String(OLD) }));
    // The later run stopped part way: some of its shards, Q1DX's among them, and no meta file.
    for (const [k, v] of shardFiles(STATIONS, AS_OF)) if (k.includes(C.shardOf("Q1DX"))) bucket.held.set(k, v);
    const { body } = await json("/v0/stations/Q1DX/card?band=20m");
    expect(body).toMatchObject({ asOf: OLD, status: "full" });
    expect((body.bands as { sending: unknown }[])[0]!.sending).toEqual(part(-3.3));
    expect((await json("/v0/cards/check")).body).toMatchObject({ asOf: OLD });
    expect((await json("/v0/stations/Q1DX/at/Q2DX?band=20m&snr=-10")).body).toMatchObject({ asOf: OLD });
  });

  it("a run built again for the same day has its own folder, which the meta file names: the folder served is never written into", async () => {
    // The day's cards rebuilt by hand into a new folder; until the meta file names it, the first stays served.
    const again = `${AS_OF}-${AS_OF + 7200}`;
    for (const [k, v] of shardFiles({ ...STATIONS, Q1DX: { status: "withheld" } }, AS_OF)) bucket.held.set(k.replace(`/${AS_OF}/`, `/${again}/`), v);
    expect((await json("/v0/stations/Q1DX/card?band=20m")).body).toMatchObject({ status: "full" });
    cache.held.clear();
    bucket.held.set(C.META_KEY, JSON.stringify({ ...meta, set: again }));
    bucket.reads.length = 0;
    expect((await json("/v0/stations/Q1DX/card?band=20m")).body).toMatchObject({ asOf: AS_OF, status: "withheld" });
    expect(bucket.reads).toEqual([C.META_KEY, C.shardKey(again, C.shardOf("Q1DX"))]);
  });

  it("once the meta file names the later run, its cards are served", async () => {
    for (const [k, v] of shardFiles(oldStations, OLD)) bucket.held.set(k, v);
    const { body } = await json("/v0/stations/Q1DX/card?band=20m");
    expect(body).toMatchObject({ asOf: AS_OF });
    expect((body.bands as { sending: unknown }[])[0]!.sending).toEqual(part(2.1));
  });
});

describe("the cards' own bucket (owner's call, 2026-12-13): the card routes read only the CARDS binding", () => {
  it("cards held in the capture bucket (ARCHIVE) are not served, and it is never read", async () => {
    const capture = fakeBucket();
    for (const [k, v] of bucket.held) capture.held.set(k, v);
    env = { ARCHIVE: capture, CARDS: fakeBucket() } as unknown as Env;
    for (const path of ["/v0/stations/Q1DX/card", "/v0/stations/Q1DX/at/Q2DX?band=20m&snr=-10", "/v0/cards/check"]) expect((await get(path)).status, path).toBe(503);
    expect(capture.reads).toEqual([]);
    env = { ARCHIVE: capture, CARDS: bucket } as unknown as Env;
    expect((await get("/v0/stations/Q1DX/card")).status).toBe(200);
    expect(capture.reads).toEqual([]);
  });
});

describe("train 3, promise 5: past the stale limit (36 hours after the run's asOf) every reply says stale", () => {
  it("the limit is 36 hours", () => expect(C.STALE_S).toBe(36 * 3600));

  it("at the limit not yet stale; one second past it the card, the expected report and the daily proof all are", async () => {
    vi.setSystemTime((AS_OF + C.STALE_S) * 1000);
    expect((await json("/v0/stations/Q1DX/card")).body.stale).toBe(false);
    cache.held.clear();
    vi.setSystemTime((AS_OF + C.STALE_S + 1) * 1000);
    expect((await json("/v0/stations/Q1DX/card")).body.stale).toBe(true);
    expect((await json("/v0/stations/Q1DX/at/Q2DX?band=20m&snr=-10")).body.stale).toBe(true);
    expect((await json("/v0/cards/check")).body.stale).toBe(true);
  });
});

describe("decision 200: search engines keep station report cards out (X-Robots-Tag: noindex)", () => {
  const noindex = (r: Response) => r.headers.get("x-robots-tag");

  it("promise 1: a card reply carries it, built or from the edge cache, and in a 304, beside its cache headers", async () => {
    for (const path of ["/v0/stations/Q1DX/card", "/v0/stations/Q1DX/card?band=20m", "/v0/stations/Q1DX/at/Q2DX?band=20m&snr=-10"]) {
      const built = await get(path);
      expect(built.status, path).toBe(200);
      expect(noindex(built), path).toBe("noindex");
      const fromCache = await get(path);
      expect(fromCache.status, path).toBe(200);
      expect(noindex(fromCache), path).toBe("noindex");
      expect(fromCache.headers.get("cache-control"), path).toMatch(/^public, max-age=\d+$/);
      expect(fromCache.headers.get("etag"), path).toBe(`"${AS_OF}"`);
      const notModified = await get(path, { headers: { "if-none-match": `"${AS_OF}"` } });
      expect(notModified.status, path).toBe(304);
      expect(noindex(notModified), path).toBe("noindex");
    }
  });

  it("promise 2: a card route's refusals and errors carry it too", async () => {
    for (const [path, init, status] of [
      ["/v0/stations/not%20a%20call/card", undefined, 400],
      ["/v0/stations/Q1DX/card?band=7m", undefined, 400],
      ["/v0/stations/Q1DX/at/Q2DX?band=20m&snr=99", undefined, 400],
      ["/v0/stations/Q1DX/card", { method: "POST" }, 405],
      ["/v0/stations/Q1DX/card", { method: "OPTIONS" }, 204],
    ] as const) {
      const r = await get(path, init);
      expect(r.status, path).toBe(status);
      expect(noindex(r), path).toBe("noindex");
    }
    bucket.held.delete(C.META_KEY);
    (globalThis as { caches?: unknown }).caches = { default: fakeCache() };
    const r = await get("/v0/stations/Q1DX/card");
    expect(r.status).toBe(503);
    expect(noindex(r)).toBe("noindex");
  });

  it("promise 3: no other route carries it, the cards' own check included", async () => {
    for (const [path, init, status] of [
      ["/v0/cards/check", undefined, 200],
      ["/v0/bands/now", { method: "POST" }, 405],
      ["/v0/nothing", undefined, 404],
    ] as const) {
      const r = await get(path, init);
      expect(r.status, path).toBe(status);
      expect(noindex(r), path).toBeNull();
    }
  });
});
