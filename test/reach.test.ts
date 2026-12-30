// GET /v0/reach: by receiving field, the chance that a station sending FT8 from one square
// is reported there in the next hour, from areas and counts only, and the cron step behind
// it. Every callsign here is made up (Q0 prefix).
import { gunzipSync, gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Window } from "../src/bands";
import type { ReachDoc, ReachModel, ReachReply } from "../src/reach";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const B = await import("../src/bands");
const N = await import("../src/bands-now");
const R = await import("../src/reach");
const { default: worker } = await import("../src/index");
const { ATTRIBUTION, PUBLIC } = await import("../src/intake");
const { FLOOR } = await import("../src/stats");
const { default: example } = await import("../examples/v0/reach-reply.json");
const { default: schema } = await import("../schema/v0/reach-reply.schema.json");
const { default: fieldModel } = await import("../src/reach-model.json");
const { default: offsetModel } = await import("../src/reach-offset-model.json");
const { default: golden } = await import("./reach-golden.json");
// Replies recorded from the Worker as built at b21d372, before its trees were loaded on first use.
const { default: replyGolden } = await import("./reach-reply-golden.json");
const { valid } = await import("./json-schema");

const Q = B.QUARTER_MS, H = B.HOUR_MS, DAY = B.DAY_MS;
const END = Date.UTC(2026, 11, 10, 12, 0);

type Spot = { band: string; mode: string; senderCall: string; receiverCall: string; senderGrid: string; receiverGrid: string; snrDb: number; rxTime: number };
const spot = (band: string, from: string, to: string, sender: string, receiver: string): Spot =>
  ({ band, mode: "FT8", senderCall: sender, receiverCall: receiver, senderGrid: from, receiverGrid: to, snrDb: -10, rxTime: 0 });
const calls = (p: string, n: number) => Array.from({ length: n }, (_, i) => `Q0${p}${String.fromCharCode(65 + i)}`);
const grid = (band: string, from: string, to: string, senders: string[], receivers: string[]) =>
  senders.flatMap((s) => receivers.map((r) => spot(band, from, to, s, r)));

/**
 * The hour before END on 20m: EN senders heard in JO by 6 receivers and in FN by 3; FN
 * senders heard in JO by the same 6. Plus what must not count: FT4, a band off the list, a
 * spot without the sender's locator.
 */
function hourSpots(): Spot[] {
  return [
    ...grid("20m", "EN52", "JO22", calls("A", 4), calls("B", 6)),
    ...grid("20m", "EN61", "FN31", calls("A", 2), calls("C", 3)),
    ...grid("20m", "FN20", "JO31", calls("D", 3), calls("B", 6)),
    { ...spot("20m", "EN52", "PM95", "Q0XA", "Q0YA"), mode: "FT4" },
    spot("2m", "EN52", "PM95", "Q0XB", "Q0YB"),
    spot("20m", "", "PM95", "Q0XC", "Q0YC"),
    spot("20m", "EN52", "PM9", "Q0XD", "Q0YD"),
  ];
}

/** Capture rows every four minutes through [from, to), the spots spread over them. */
function captureOf(spots: Spot[], from = END - H, to = END) {
  const rows: { at: number; data: Uint8Array }[] = [];
  const times: number[] = [];
  for (let at = from + 60_000; at < to; at += 240_000) times.push(at);
  times.forEach((at, i) => rows.push({ at, data: gzipSync(spots.filter((_, j) => j % times.length === i).map((s) => JSON.stringify(s)).join("\n")) }));
  return rows;
}
const fakeBridge = (rows: { at: number; data: Uint8Array }[]) => ({
  captureList: async (after: number, limit: number) => rows.filter((r) => r.at > after).sort((a, b) => a.at - b.at).slice(0, limit).map((r) => ({ at: r.at })),
  captureGet: async (at: number) => rows.find((r) => r.at === at)?.data ?? null,
});
function fakeBucket() {
  const held = new Map<string, string>();
  const reads: string[] = [], deleted: string[] = [];
  return {
    held, reads, deleted,
    fail: null as RegExp | null,
    async get(key: string) {
      reads.push(key);
      const v = held.get(key);
      return v === undefined ? null : { json: async () => JSON.parse(v), text: async () => v };
    },
    async put(key: string, value: string) {
      if (this.fail?.test(key)) throw new Error("put failed");
      held.set(key, value);
    },
    async delete(key: string) { deleted.push(key); held.delete(key); },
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

const EN = B.fieldIndex("EN"), JO = B.fieldIndex("JO"), FN = B.fieldIndex("FN");
const b20 = B.NOW_BANDS.indexOf("20m");
/** Stores bands windows as earlier runs would have: the two hours before and yesterday's three. */
function storeWindows(b: { held: Map<string, string> }, now: number, cells: [number, number][] = [], skip: number[] = []) {
  for (const end of [now - H, now - 2 * H, now - DAY, now + H - DAY, now + 2 * H - DAY]) {
    if (skip.includes(end)) continue;
    const w: Window = { end, measured: true, cells: new Map(cells.map(([c, s]) => [c, { s, r: 5, open: true }])) };
    b.held.set(`bands/w/${end}.json`, JSON.stringify(B.windowToJson(w)));
  }
}

/** Fixture trees: the field model says 0.3 everywhere; the offset model 0.2 with no figure, else 0.6 at 3 dB or more and 0.4 below. */
const logit = (p: number) => Math.log(p / (1 - p));
const fixtureField: ReachModel = { features: [...R.FIELD_FEATURES], cut: "2026-12-12T00:00:00Z", trees: [{ f: [], t: [], l: [], r: [], v: [logit(0.3)] }] };
const fixtureOffset: ReachModel = {
  features: [...R.OFFSET_FEATURES], cut: "2026-12-12T00:00:00Z",
  trees: [{ f: [R.OFFSET_FEATURES.indexOf("has"), R.OFFSET_FEATURES.indexOf("off")], t: [0.5, 2.5], l: [~0, ~1], r: [1, ~2], v: [logit(0.2), logit(0.4), logit(0.6)] }],
};
const models = R.reachModels(fixtureField, fixtureOffset);

let bucket: ReturnType<typeof fakeBucket>, cache: ReturnType<typeof fakeCache>, env: Env;
let bridge: ReturnType<typeof fakeBridge>;
beforeEach(() => {
  bucket = fakeBucket();
  cache = fakeCache();
  bridge = fakeBridge(captureOf(hourSpots()));
  (globalThis as { caches?: unknown }).caches = { default: cache };
  env = { ARCHIVE: bucket, CARDS: fakeBucket(), BRIDGE: { getByName: () => bridge } } as unknown as Env;
});
const tiny = { features: [...B.FEATURES], cut: "2026-12-10T00:00:00Z", cells: [], trees: [{ f: [], t: [], l: [], r: [], v: [0] }] };
const run = (at = END + 1_000, b = bucket, capture = bridge) => N.refreshBands(at, { bucket: b, capture, model: tiny });
const stored = (key = "reach/now.json") => JSON.parse(bucket.held.get(key)!) as ReachDoc;
/** The route with the fixture trees, at a minute past END. */
const ask = (query: string, init?: RequestInit, now = END + 60_000) =>
  R.reachRoute(new Request(`https://api.openspotting.org/v0/reach${query}`, init), { bucket, cache, now, models: async () => models });
const json = async (r: Response) => (await r.json()) as ReachReply & { why?: string };

describe("the request: only a square, a band and an offset are read", () => {
  beforeEach(async () => {
    storeWindows(bucket, END, [[B.cellOf(b20, EN, JO), 3]]);
    await run();
  });

  it.each([["EN", "EN"], ["en", "EN"], ["EN52", "EN52"], ["en52", "EN52"], ["eN52", "EN52"]])("accepts %s and echoes it as %s", async (q, want) => {
    const r = await ask(`?square=${q}&band=20m`);
    expect(r.status).toBe(200);
    expect((await json(r)).square).toBe(want);
  });

  it.each(["EN52ab", "EN52AB", "EN52ab12", "EN5", "E", "", "ZZ", "EN5Z", "S1", "%20EN", "ıO", "ıo91"])("refuses square=%s with 400, never shortening it", async (q) => {
    const r = await ask(`?square=${q}&band=20m`);
    expect(r.status).toBe(400);
    expect((await json(r)).why).toBe("square: must be a Maidenhead field or four-character locator, such as EN or EN52");
    expect(cache.held.size).toBe(0);
  });

  it.each(["?square=EN", "?square=EN&band=2m", "?square=EN&band=20M", "?square=EN&band="])("refuses a missing or unknown band (%s) with the list of bands", async (q) => {
    const r = await ask(q);
    expect(r.status).toBe(400);
    expect((await json(r)).why).toBe(`band: must be one of ${B.NOW_BANDS.join(", ")}`);
  });

  it.each([["3", 3], ["3.4", 3], ["-2.6", -3], ["2.5", 3], ["-2.5", -2], ["30", 30], ["-30", -30], ["0", 0], ["none", "none"]])("takes offset=%s and echoes %s", async (q, want) => {
    expect((await json(await ask(`?square=EN52&band=20m&offset=${q}`))).offset).toBe(want);
  });

  it("echoes offset as null when none was sent", async () => {
    expect((await json(await ask("?square=EN52&band=20m"))).offset).toBeNull();
  });

  it.each(["abc", "31", "-31", "30.1", "NaN", "Infinity", "", "3.45", "1e1", "0x3", "NONE", " 3"])("refuses offset=%s with 400", async (q) => {
    const r = await ask(`?square=EN52&band=20m&offset=${encodeURIComponent(q)}`);
    expect(r.status).toBe(400);
    expect((await json(r)).why).toBe("offset: must be a number from -30 to 30 (dB), or none");
  });

  it.each(["call=Q0TEST", "callsign=Q0TEST", "x=1", "square=EN", "band=40m", "offset=3&offset=4", "grid=EN52"])("refuses any other or repeated parameter (%s) with 400", async (extra) => {
    const base = extra.startsWith("offset") ? "?square=EN52&band=20m" : "?square=EN52&band=20m&offset=3";
    const r = await ask(`${base}&${extra}`);
    expect(r.status).toBe(400);
    expect((await json(r)).why).toBe("only square, band and offset are read, each once");
  });

  it("is a public GET with the CORS headers bands/now has; POST is 405 with allow: GET", async () => {
    expect(PUBLIC["/v0/reach"]).toBe("GET");
    const post = await worker.fetch(new Request("https://api.openspotting.org/v0/reach?square=EN&band=20m", { method: "POST" }), env);
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET");
    const pre = await worker.fetch(new Request("https://api.openspotting.org/v0/reach", { method: "OPTIONS" }), env);
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    vi.useFakeTimers({ now: END + 60_000, toFake: ["Date"] });
    try {
      const got = await worker.fetch(new Request("https://api.openspotting.org/v0/reach?square=EN52&band=20m"), env);
      expect(got.status).toBe(200);
      expect(got.headers.get("access-control-allow-origin")).toBe("*");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the reply: areas and counts only", () => {
  beforeEach(async () => {
    storeWindows(bucket, END, [[B.cellOf(b20, EN, JO), 3]]);
    await run();
  });

  it("lists one entry per receiving field with a receiver on the band last hour, alphabetically", async () => {
    const body = await json(await ask("?square=EN52&band=20m"));
    expect(body.fields.map((f) => f.field)).toEqual(["FN", "JO"]);
    expect((await json(await ask("?square=EN52&band=40m"))).fields).toEqual([]);
  });

  it("gives the distinct receivers, null under the floor, and nothing callsign- or locator-like", async () => {
    const text = await (await ask("?square=EN52&band=20m")).text();
    const body = JSON.parse(text) as ReachReply;
    expect(body.floor).toBe(FLOOR);
    expect(body.fields.find((f) => f.field === "JO")!.receivers).toBe(6);
    expect(body.fields.find((f) => f.field === "FN")!.receivers).toBeNull(); // 3 < 5
    const { square, attribution, ...rest } = body;
    expect(square).toBe("EN52");
    expect(attribution).toBe(ATTRIBUTION);
    const swept = JSON.stringify(rest);
    expect(swept).not.toMatch(/Q0/);
    expect(swept).not.toMatch(/\b[A-Z0-9]{1,3}[0-9][A-Z]{1,4}\b/);
    expect(swept).not.toMatch(/[A-Ra-r]{2}[0-9]{2}/);
  });

  it("gives each chance in hundredths from 0 to 1", async () => {
    for (const q of ["", "&offset=3", "&offset=none"]) {
      for (const f of (await json(await ask(`?square=EN52&band=20m${q}`))).fields) {
        expect(f.chance).not.toBeNull();
        expect(f.chance!).toBeGreaterThanOrEqual(0);
        expect(f.chance!).toBeLessThanOrEqual(1);
        expect(Math.round(f.chance! * 100) / 100).toBe(f.chance);
      }
    }
  });

  it("gives no chance and no count when the hour has a hole in the capture", async () => {
    bucket = fakeBucket();
    storeWindows(bucket, END, [[B.cellOf(b20, EN, JO), 3]]);
    const holed = captureOf(hourSpots()).filter((r) => r.at < END - 40 * 60_000 || r.at > END - 30 * 60_000);
    await run(END + 1_000, bucket, fakeBridge(holed));
    const body = await json(await ask("?square=EN52&band=20m"));
    expect(body.fields.length).toBeGreaterThan(0);
    for (const f of body.fields) expect([f.chance, f.receivers]).toEqual([null, null]);
  });

  it("gives no chance while yesterday's hour is not held, and still gives the counts", async () => {
    bucket = fakeBucket();
    storeWindows(bucket, END, [], [END + H - DAY]);
    // The window yesterday is missing and cannot be built: the capture holds only this hour.
    await run(END + 1_000, bucket);
    const body = await json(await ask("?square=EN52&band=20m"));
    expect(body.fields.map((f) => f.chance)).toEqual([null, null]);
    expect(body.fields.find((f) => f.field === "JO")!.receivers).toBe(6);
  });

  describe("with yesterday's hour not held: the reduced forecast, marked", () => {
    const flat = (features: readonly string[], p: number): ReachModel => ({ features: [...features], cut: "2026-12-12T00:00:00Z", trees: [{ f: [], t: [], l: [], r: [], v: [logit(p)] }] });
    const load = vi.fn(async () => ({ ...R.reachModels(flat(R.FIELD_FEATURES, 0.15), flat(R.OFFSET_FEATURES, 0.45)), reduced: true as const }));
    const live = vi.fn(async () => models);
    const asked = async (query: string, reduced: () => ReturnType<typeof load> = load) =>
      R.reachRoute(new Request(`https://api.openspotting.org/v0/reach${query}`), { bucket, cache, now: END + 60_000, models: live, reduced });
    const line1 = () => JSON.parse(gunzipSync(bucket.held.get([...bucket.held.keys()].find((k) => k.startsWith("issued/v1/reach/"))!) as unknown as Uint8Array).toString("utf8").split("\n")[0]!);
    beforeEach(() => void (load.mockClear(), live.mockClear(), (cache = fakeCache()), (bucket = fakeBucket())));

    it("gives the reduced trees' chance and says so, with and without an offset; the copy kept says which trees", async () => {
      storeWindows(bucket, END, [], [END + H - DAY]);
      await run(END + 1_000, bucket);
      for (const [query, chance] of [["", 0.15], ["&offset=none", 0.45], ["&offset=3", 0.45]] as const) {
        const body = await json(await asked(`?square=EN52&band=20m${query}`));
        expect(body.reduced).toBe(true);
        expect(body.fields.map((f) => f.chance)).toEqual([chance, chance]);
        expect(body.fields.find((f) => f.field === "JO")!.receivers).toBe(6);
      }
      expect(live).not.toHaveBeenCalled();
      expect(line1()).toEqual({ cuts: R.REACH_CUTS, reduced: true });
    });

    it("with it held, or a hole in the hour itself, the reply is as without it, byte for byte, and its trees are never loaded", async () => {
      const holed = fakeBridge(captureOf(hourSpots()).filter((r) => r.at < END - 40 * 60_000 || r.at > END - 30 * 60_000));
      for (const [skip, capture] of [[[], bridge], [[END + H - DAY], holed]] as [number[], typeof bridge][]) {
        bucket = fakeBucket();
        storeWindows(bucket, END, [[B.cellOf(b20, EN, JO), 3]], skip);
        await run(END + 1_000, bucket, capture);
        cache = fakeCache();
        const text = await (await asked("?square=EN52&band=20m&offset=3")).text();
        cache = fakeCache();
        expect(text).toBe(await (await ask("?square=EN52&band=20m&offset=3")).text());
        expect("reduced" in JSON.parse(text)).toBe(false);
        expect(line1()).toEqual({ cuts: R.REACH_CUTS });
      }
      expect(load).not.toHaveBeenCalled();
    });

    it("trees that cannot be loaded leave the reply as without them, byte for byte: the counts, no chance, no mark", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      storeWindows(bucket, END, [], [END + H - DAY]);
      await run(END + 1_000, bucket);
      const r = await asked("?square=EN52&band=20m", async () => { throw new Error("no trees"); });
      expect(r.status).toBe(200);
      const text = await r.text(), body = JSON.parse(text) as ReachReply;
      cache = fakeCache();
      expect(text).toBe(await (await ask("?square=EN52&band=20m")).text());
      expect(body.fields.map((f) => f.chance)).toEqual([null, null]);
      expect(body.fields.find((f) => f.field === "JO")!.receivers).toBe(6);
      expect("reduced" in body).toBe(false);
      expect(logged).toHaveBeenCalledTimes(1);
      logged.mockRestore();
      // The full trees failing too is the 503 it always was.
      cache = fakeCache();
      live.mockRejectedValueOnce(new Error("no trees"));
      const both = vi.spyOn(console, "error").mockImplementation(() => {});
      expect((await asked("?square=EN52&band=20m", async () => { throw new Error("no trees"); })).status).toBe(503);
      both.mockRestore();
    });
  });

  it("refuses with 503 and no-store when there is no document, or it is over 45 minutes old", async () => {
    const old = await ask("?square=EN52&band=20m", undefined, END + 46 * 60_000);
    expect(old.status).toBe(503);
    expect(old.headers.get("cache-control")).toBe("no-store");
    expect(old.headers.get("retry-after")).toBe("60");
    expect(await old.json()).toEqual({ why: "the reach figures are out of date", asOf: END / 1000 });
    bucket.held.delete("reach/now.json");
    const none = await ask("?square=EN52&band=20m");
    expect(none.status).toBe(503);
    expect(none.headers.get("cache-control")).toBe("no-store");
    expect(await none.json()).toEqual({ why: "no reach figures yet", asOf: null });
    expect(cache.held.size).toBe(0);
  });

  it("carries the server's attribution exactly, mode FT8, v 1, window 60 and nextAsOf 15 minutes on", async () => {
    const body = await json(await ask("?square=EN&band=20m"));
    expect(body).toMatchObject({ v: 1, mode: "FT8", window: 60, asOf: END / 1000, nextAsOf: END / 1000 + 900, band: "20m", attribution: ATTRIBUTION });
    expect(Object.keys(body).sort()).toEqual(["asOf", "attribution", "band", "fields", "floor", "mode", "nextAsOf", "offset", "square", "v", "window"]);
    expect(valid(schema, body)).toBe(true);
  });

  it("the example matches the schema; the schema refuses an extra key, a call key and a count under the floor", () => {
    const ex = example as ReachReply;
    expect(valid(schema, ex)).toBe(true);
    expect(valid(schema, { ...ex, extra: 1 })).toBe(false);
    expect(valid(schema, { ...ex, call: "Q0TEST" })).toBe(false);
    expect(valid(schema, { ...ex, fields: [{ ...ex.fields[0], call: "Q0TEST" }] })).toBe(false);
    expect(valid(schema, { ...ex, square: "EN52AB" })).toBe(false);
    expect(valid(schema, { ...ex, offset: 3.4 })).toBe(false);
    // The schema cannot tie receivers to floor; this does, for the example and the checker.
    expect(R.countsFloored(ex)).toBe(true);
    expect(R.countsFloored({ ...ex, fields: [{ field: "JO", chance: 0.5, receivers: ex.floor - 1 }] })).toBe(false);
    expect(ex.attribution).toBe(ATTRIBUTION);
  });
});

describe("the models: what was checked is what runs", () => {
  beforeEach(async () => {
    storeWindows(bucket, END, [[B.cellOf(b20, EN, JO), 3]]);
    await run();
  });

  it("answers with the field model without an offset, and the offset model with a number or none", async () => {
    const chances = async (q: string) => (await json(await ask(`?square=EN52&band=20m${q}`))).fields.map((f) => f.chance);
    expect(await chances("")).toEqual([0.3, 0.3]);
    expect(await chances("&offset=none")).toEqual([0.2, 0.2]);
    expect(await chances("&offset=3")).toEqual([0.6, 0.6]);
    expect(await chances("&offset=-1")).toEqual([0.4, 0.4]);
  });

  it("shares one cache key and one answer between offset=3.4 and offset=3", async () => {
    const a = await (await ask("?square=en52&band=20m&offset=3.4")).text();
    expect([...cache.held.keys()]).toEqual(["https://api.openspotting.org/v0/reach?square=EN52&band=20m&offset=3"]);
    const reads = bucket.reads.length;
    const b = await (await ask("?square=EN52&band=20m&offset=3")).text();
    expect(b).toBe(a);
    expect(bucket.reads.length).toBe(reads);
    expect(cache.held.size).toBe(1);
  });

  it("throws at load when a model's features are not the code's", () => {
    expect(() => R.reachModels({ ...fixtureField, features: [...R.FIELD_FEATURES].reverse() }, fixtureOffset)).toThrow(/features/);
    expect(() => R.reachModels(fixtureField, { ...fixtureOffset, features: [...R.FIELD_FEATURES] })).toThrow(/features/);
    expect(() => R.reachModels(fieldModel as ReachModel, offsetModel as ReachModel)).not.toThrow();
  });

  it("the server's trees give LightGBM's own chances on the golden rows, both models, with and without a figure", () => {
    const m = R.reachModels(fieldModel as ReachModel, offsetModel as ReachModel);
    const g = golden as { field: { x: number[]; p: number }[]; offset: { x: number[]; p: number }[] };
    expect(g.field.length).toBeGreaterThanOrEqual(20);
    const has = R.OFFSET_FEATURES.indexOf("has");
    expect(g.offset.filter((r) => r.x[has] === 1).length).toBeGreaterThanOrEqual(10);
    expect(g.offset.filter((r) => r.x[has] === 0).length).toBeGreaterThanOrEqual(10);
    for (const r of g.field) expect(Math.abs(B.chance(m.field, r.x) - r.p)).toBeLessThan(1e-9);
    for (const r of g.offset) expect(Math.abs(B.chance(m.offset, r.x) - r.p)).toBeLessThan(1e-9);
  });

  it("gives, through the Worker with the shipped trees, the recorded replies byte for byte", async () => {
    const g = replyGolden as Record<string, string>;
    expect(Object.keys(g).length).toBeGreaterThanOrEqual(8);
    vi.useFakeTimers({ now: END + 60_000, toFake: ["Date"] });
    try {
      for (const [query, body] of Object.entries(g)) {
        const r = await worker.fetch(new Request(`https://api.openspotting.org/v0/reach${query}`), env);
        expect(r.status, query).toBe(200);
        expect(await r.text(), query).toBe(body);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("builds the offset model's row as the field model's with the offset and whether there is one", () => {
    const doc = stored();
    const plain = R.reachRows(doc, "20m", "EN52", null), with3 = R.reachRows(doc, "20m", "EN52", 3), none = R.reachRows(doc, "20m", "EN52", "none");
    plain.forEach((p, i) => {
      expect(p.x).toHaveLength(R.FIELD_FEATURES.length);
      expect(with3[i]!.x).toEqual([...p.x, 3, 1]);
      expect(none[i]!.x).toEqual([...p.x, 0, 0]);
    });
  });
});

describe("the cron step: bands/now is never put at risk", () => {
  it("stores reach/now.json and reach/in/<asOf>.json after bands/now.json", async () => {
    storeWindows(bucket, END);
    const order: string[] = [];
    const put = bucket.put.bind(bucket);
    bucket.put = async (k: string, v: string) => (order.push(k), put(k, v));
    await run();
    const i = order.indexOf("bands/now.json");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("reach/now.json")).toBeGreaterThan(i);
    expect(order.indexOf(`reach/in/${END / 1000}.json`)).toBeGreaterThan(i);
    expect(stored().asOf).toBe(END / 1000);
    expect(stored(`reach/in/${END / 1000}.json`)).toEqual(stored());
  });

  it("counts a station once however many cells and quarters it appears in", async () => {
    storeWindows(bucket, END);
    await run();
    const d = stored().bands["20m"]!;
    const pairs = (a: number[], k: number) => new Map(Array.from({ length: a.length / k }, (_, i) => [B.fieldCode(a[i * k]!), a.slice(i * k + 1, i * k + k)]));
    // EN: 4 senders in two cells (to JO and FN), over four quarters; FN: 3.
    expect(pairs(d.senders, 3).get("EN")![0]).toBe(4);
    expect(pairs(d.senders, 3).get("FN")![0]).toBe(3);
    // JO: the same 6 receivers hear EN and FN.
    expect(pairs(d.receivers, 3).get("JO")![0]).toBe(6);
    expect(pairs(d.receivers, 3).get("FN")![0]).toBe(3);
    const cells = pairs(d.cells, 5);
    expect(d.cells.length % 5).toBe(0);
    expect([...cells.keys()].length).toBeGreaterThan(0);
  });

  it("counts no FT4 spot, no band off the list and no spot without both locators", async () => {
    storeWindows(bucket, END);
    await run();
    const doc = stored();
    expect(Object.keys(doc.bands)).toEqual(["20m"]);
    const fields = (a: number[], k: number) => Array.from({ length: a.length / k }, (_, i) => B.fieldCode(a[i * k]!));
    expect(fields(doc.bands["20m"]!.receivers, 3)).not.toContain("PM");
  });

  it("leaves bands/now.json written and fails the scheduled run when the reach step fails", async () => {
    storeWindows(bucket, END);
    bucket.fail = /^reach\//;
    await expect(run()).rejects.toThrow();
    expect(bucket.held.has("bands/now.json")).toBe(true);
    bucket.held.delete("bands/now.json");
    await expect(worker.scheduled({ scheduledTime: END + 1_000 } as ScheduledController, env)).rejects.toThrow();
    expect(bucket.held.has("bands/now.json")).toBe(true);
  });

  it("deletes reach/in/ documents over 8 days old and touches nothing else", async () => {
    storeWindows(bucket, END);
    const old = (END - 8 * DAY - Q) / 1000, kept = (END - 8 * DAY) / 1000;
    bucket.held.set(`reach/in/${old}.json`, "{}");
    bucket.held.set(`reach/in/${kept}.json`, "{}");
    await run();
    expect(bucket.held.has(`reach/in/${old}.json`)).toBe(false);
    expect(bucket.held.has(`reach/in/${kept}.json`)).toBe(true);
    expect(bucket.deleted.filter((k) => k.startsWith("reach/"))).toEqual([`reach/in/${old}.json`]);
  });

  it("holds no station hash, only fields and counts", async () => {
    storeWindows(bucket, END);
    await run();
    const text = bucket.held.get("reach/now.json")!;
    const hashes = new Set(hourSpots().flatMap((s) => [B.stationId(s.senderCall), B.stationId(s.receiverCall)]));
    const numbers = (text.match(/\d+/g) ?? []).map(Number);
    expect(numbers.filter((n) => hashes.has(n))).toEqual([]);
    expect(text).not.toMatch(/Q0/);
    for (const [, b] of Object.entries(stored().bands)) for (const a of [b.senders, b.receivers, b.cells]) for (const n of a) expect(n).toBeLessThan(400);
  });

  it("leaves a newer reach/now.json alone when an older run finishes after it", async () => {
    storeWindows(bucket, END);
    bucket.held.set("reach/now.json", JSON.stringify({ v: 1, asOf: END / 1000 + 900, measured: true, held: true, bands: {} }));
    await run();
    expect(stored().asOf).toBe(END / 1000 + 900);
    expect(bucket.held.has(`reach/in/${END / 1000}.json`)).toBe(true);
  });

  it("is kept at the edge: a second identical request reads no bucket, max-age 60 to 900", async () => {
    storeWindows(bucket, END);
    await run();
    const r = await ask("?square=EN52&band=20m");
    const age = Number(/public, max-age=(\d+)/.exec(r.headers.get("cache-control") ?? "")?.[1]);
    expect(age).toBeGreaterThanOrEqual(60);
    expect(age).toBeLessThanOrEqual(900);
    const reads = bucket.reads.length;
    expect((await ask("?square=EN52&band=20m")).status).toBe(200);
    expect(bucket.reads.length).toBe(reads);
  });
});

describe("positions", () => {
  it("reads a square from its centre and a field from the field's centre", () => {
    expect(R.squareCentre("EN52")).toEqual({ lat: 42.5, lon: -89 });
    expect(R.squareCentre("EN")).toEqual({ lat: 45, lon: -90 });
  });
});

describe("kept as issued (decision 203)", () => {
  it("the cuts kept with each issued document are the shipped models' own", async () => {
    const [field, offset] = await Promise.all([import("../src/reach-model.json"), import("../src/reach-offset-model.json")]);
    expect(R.REACH_CUTS).toEqual({ field: field.default.cut, offset: offset.default.cut });
  });

  it("each inputs document made the served one is kept byte for byte under the day it was written; one superseded is not", async () => {
    vi.useFakeTimers({ now: END + 1_000, toFake: ["Date"] });
    try {
      storeWindows(bucket, END);
      await run();
      const issued = () => [...bucket.held.keys()].filter((k) => k.startsWith("issued/v1/reach/")).sort();
      expect(issued()).toEqual([`issued/v1/reach/2026-12-10/${END / 1000}.jsonl.gz`]);
      const [cuts, doc, end] = gunzipSync(bucket.held.get(issued()[0]!) as unknown as Uint8Array).toString("utf8").split("\n");
      expect(JSON.parse(cuts!)).toEqual({ cuts: { field: "2026-12-12T00:00:00Z", offset: "2026-12-12T00:00:00Z" } });
      expect(doc).toBe(bucket.held.get("reach/now.json"));
      expect(end).toBe("");
      storeWindows(bucket, END - Q);
      await run(END - Q + 1_000);
      expect(issued()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
