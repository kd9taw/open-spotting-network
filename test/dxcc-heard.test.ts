// GET /v0/dxcc/heard: how long ago each DXCC entity was last heard in a field, from the reports
// the bridge holds in memory (src/band-store.ts), through the bridge object and the route.
// Every callsign here is made up (Q0 prefix).
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Spot } from "../src/spot";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
/** The far end of the feed's socket, when a test connects: bytes pushed here reach the bridge. */
let push: ((bytes: number[]) => void) | undefined;
vi.mock("cloudflare:sockets", () => ({
  connect: () => {
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    push = (bytes) => stream.enqueue(new Uint8Array(bytes));
    return { opened: Promise.resolve(), readable: new ReadableStream({ start: (c) => void (stream = c) }), writable: new WritableStream(), close: async () => {} };
  },
}));

/** Every copy the bridge began to keep: each ends when its object is written, or given up. */
const keeping: Promise<void>[] = [];
vi.mock("../src/issued", async (original) => {
  const real = await original<typeof import("../src/issued")>();
  return { ...real, keepIssued: (...a: Parameters<typeof real.keepIssued>) => {
    const kept = real.keepIssued(...a);
    keeping.push(kept);
    return kept;
  } };
});

const { FeedBridge } = await import("../src/feed-bridge");
const { BandStore } = await import("../src/band-store");
const { default: worker } = await import("../src/index");
const { ATTRIBUTION, PUBLIC } = await import("../src/intake");
const { WITHHELD_KEY } = await import("../src/card-shape");
const { NOW_BANDS, fieldCode } = await import("../src/bands");
const { TEXT, heardReply, fieldOf } = await import("../src/dxcc-heard");
const { default: example } = await import("../examples/v0/dxcc-heard-reply.json");
const { default: schema } = await import("../schema/v0/dxcc-heard-reply.schema.json");
const { valid } = await import("./json-schema");

const START = Date.UTC(2027, 0, 15, 8);
const MINUTE = 60_000;

/** ctx.storage over one database, so a second object over it is a restart. */
function ctxOver(db: DatabaseSync) {
  const sql = {
    databaseSize: 0,
    exec(query: string, ...bindings: unknown[]) {
      const args = bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b)) as never[];
      const rows = db.prepare(query).all(...args) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const kv = new Map<string, unknown>();
  return {
    storage: { sql, kv: { get: (k: string) => kv.get(k), put: (k: string, v: unknown) => void kv.set(k, v) }, sync: async () => {}, getAlarm: async () => null, setAlarm: async () => {} },
    blockConcurrencyWhile: (f: () => Promise<void>) => f(),
  };
}
/** caches.default as the Workers runtime has it: entries live for their max-age. */
function fakeCache() {
  const held = new Map<string, { until: number; body: string; init: ResponseInit }>();
  return {
    held,
    async match(key: Request) {
      const e = held.get(key.url);
      return e && Date.now() < e.until ? new Response(e.body, e.init) : undefined;
    },
    async put(key: Request, r: Response) {
      const age = Number(/max-age=(\d+)/.exec(r.headers.get("cache-control") ?? "")?.[1] ?? 0);
      held.set(key.url, { until: Date.now() + age * 1000, body: await r.text(), init: { status: r.status, headers: [...r.headers] } });
    },
  };
}

type Feed = InstanceType<typeof FeedBridge>;
type Inside = { store: InstanceType<typeof BandStore>; storing: Promise<void>; handOn(spots: Spot[]): void; waiting: number };
let db: DatabaseSync;
let feed: Feed;
let env: Env;
let cache: ReturnType<typeof fakeCache>;
/** The removals list's text in the bucket; null for none, or a promise to answer with. */
let removals: string | null | Promise<null>;
let asked: number;
/** What the bridge wrote to the bucket, and whether its writes fail. */
let archivePuts: Map<string, Uint8Array>;
let failPuts = false;
const inside = (f: Feed = feed) => f as unknown as Inside;

/** The bridge object over `db`, its reload done. */
async function start(vars: Record<string, string> = {}) {
  const puts = archivePuts; // a copy still being written when its test ends lands in that test's own
  const ARCHIVE = {
    put: async (key: string, bytes: Uint8Array) => {
      if (failPuts) throw new Error("bucket down");
      puts.set(key, bytes);
    },
    get: async (key: string) => {
      expect(key).toBe(WITHHELD_KEY);
      const text = await removals;
      return text === null ? null : { json: async () => JSON.parse(text) };
    },
  };
  feed = new FeedBridge(ctxOver(db) as never, { ARCHIVE, ...vars } as never);
  await inside().storing;
}
const withhold = (...calls: string[]) => void (removals = JSON.stringify({ v: 1, at: 0, calls }));

beforeEach(async () => {
  vi.useFakeTimers({ now: START, toFake: ["Date"] });
  db = new DatabaseSync(":memory:");
  cache = fakeCache();
  (globalThis as { caches?: unknown }).caches = { default: cache };
  withhold();
  asked = 0;
  archivePuts = new Map();
  await start();
  env = { BRIDGE: { getByName: () => ({ dxccHeard: (f: string) => (asked++, feed.dxccHeard(f)) }) } } as unknown as Env;
});
afterEach(() => vi.useRealTimers());

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const nowS = () => Math.floor(Date.now() / 1000);
let sq = 0;
const spot = (entity: number, agoS = 0, over: Partial<Spot> = {}): Spot => ({
  sq: ++sq, freqHz: 14074000, band: "20m", mode: "FT8", snrDb: -10, rxTime: nowS() - agoS,
  senderCall: "Q0AA", senderGrid: "JN58td", senderDxcc: entity, receiverCall: "Q0RA", receiverGrid: "EN52wa", receiverDxcc: 291, ...over,
});
/** One batch, handed on as the bridge's tick hands one. */
async function batch(...spots: Spot[]) {
  inside().handOn(spots);
  await inside().storing;
}
/** Something on the air that no question here is about, so the feed is seen to run. */
const other = () => spot(339, 0, { receiverGrid: "PM95", receiverCall: "Q0RZ" });
/** The feed running for `ms`, a batch every 30 s. */
async function run(ms: number) {
  for (let t = 0; t < ms; t += 30_000) {
    later(30_000);
    await batch(other());
  }
}
type Band = { band: string; last: number; receivers: "one" | "several" };
type Reply = { asOf: number; nextAsOf: number; since: number; field: string; band: string | null; window: number; modes: string[]; entities: { id: number; name: string | null; bands: Band[] }[]; attribution: string };
const get = (query: string) => worker.fetch(new Request(`https://api.openspotting.org/v0/dxcc/heard${query}`), env);
const body = async (query = "?field=EN") => {
  const r = await get(query);
  expect(r.status).toBe(200);
  const b = (await r.json()) as Reply;
  expect(valid(schema, b)).toBe(true);
  return b;
};
const refused = async (why: string, query = "?field=EN") => {
  const r = await get(query);
  expect(r.status).toBe(503);
  expect(r.headers.get("cache-control")).toBe("no-store");
  expect(r.headers.get("retry-after")).toBe("60");
  expect(r.headers.get("access-control-expose-headers")).toBe("Retry-After");
  const b = (await r.json()) as { why: string; asOf: number | null };
  expect(b.why).toBe(why);
  return b;
};
/** Past the minute a reply is kept for. */
const nextMinute = () => run(MINUTE);

describe("GET /v0/dxcc/heard: what it answers", () => {
  it("gives, per entity and band, when a receiver in the field last heard it, in Unix seconds", async () => {
    await batch(spot(230, 600), spot(230, 240), spot(230, 700), spot(230, 900, { band: "40m" }), spot(291, 60));
    const r = await body();
    expect(r.entities).toEqual([
      { id: 291, name: "UNITED STATES OF AMERICA", bands: [{ band: "20m", last: nowS() - 60, receivers: "one" }] },
      { id: 230, name: "FEDERAL REPUBLIC OF GERMANY", bands: [{ band: "40m", last: nowS() - 900, receivers: "one" }, { band: "20m", last: nowS() - 240, receivers: "one" }] },
    ]);
    expect(r).toMatchObject({ v: 1, field: "EN", band: null, window: 25, modes: ["FT8", "FT4"], attribution: ATTRIBUTION });
  });

  it("orders entities by their latest report, ties by number; with band given, only that band's", async () => {
    await batch(spot(5, 30), spot(1, 30), spot(230, 10, { band: "40m" }), spot(230, 300));
    expect((await body()).entities.map((e) => e.id)).toEqual([230, 1, 5]);
    const r = await body("?field=EN&band=20m");
    expect(r.band).toBe("20m");
    expect(r.entities.map((e) => [e.id, e.bands.map((b) => b.band)])).toEqual([[1, ["20m"]], [5, ["20m"]], [230, ["20m"]]]);
  });

  it("counts receivers in the field asked for only, wherever the sender is", async () => {
    await batch(spot(230, 0, { receiverGrid: "JO22" }), spot(1, 0, { receiverGrid: "en61" }));
    expect((await body()).entities.map((e) => e.id)).toEqual([1]);
    expect((await body("?field=JO")).entities.map((e) => e.id)).toEqual([230]);
    expect((await body("?field=AA")).entities).toEqual([]);
  });

  it("counts FT8 and FT4 and nothing else: not another mode, a band off the list, a report with no entity or no locator", async () => {
    await batch(
      spot(1, 0, { mode: "FT4" }), spot(2, 0, { mode: "CW" }), spot(3, 0, { band: "2m" }), spot(0), spot(1024),
      spot(4, 0, { receiverGrid: "" }), spot(4, 0, { receiverGrid: "" }), spot(6, 0, { receiverGrid: "ZZ99" }),
    );
    expect((await body()).entities.map((e) => e.id)).toEqual([1]);
    // Nor under any other field.
    for (let f = 0; f < 324; f++) if (fieldCode(f) !== "EN") expect((await body(`?field=${fieldCode(f)}`)).entities, fieldCode(f)).toEqual([]);
  });

  it("names a number the ADIF list lacks null", async () => {
    await batch(spot(1000));
    expect((await body()).entities[0]).toMatchObject({ id: 1000, name: null });
  });

  it("a clock that runs fast puts no report after asOf", async () => {
    await batch(spot(230, -300));
    const r = await body();
    expect(r.entities[0]!.bands[0]!.last).toBe(r.asOf);
  });
});

describe("one receiver or several", () => {
  it("says one while every report came from one station, its portable and second receivers included, and several from two", async () => {
    await batch(
      spot(230, 0), spot(230, 60), spot(230, 60, { receiverCall: "Q0RA/P" }), spot(230, 60, { receiverCall: "Q0RA-2" }),
      spot(1, 0), spot(1, 1200, { receiverCall: "Q0RB" }),
      // Two receivers, but on two bands, or one of them in another field: each is one.
      spot(5, 0), spot(5, 0, { band: "40m", receiverCall: "Q0RB" }),
      spot(6, 0), spot(6, 0, { receiverCall: "Q0RD", receiverGrid: "JO22" }),
    );
    const of = new Map((await body()).entities.map((e) => [e.id, e.bands.map((b) => b.receivers)]));
    expect(of).toEqual(new Map([[230, ["one"]], [1, ["several"]], [5, ["one", "one"]], [6, ["one"]]]));
  });

  it("a second receiver whose report is out of the window no longer counts", async () => {
    await batch(spot(230, 0), spot(230, 1500, { receiverCall: "Q0RB" }));
    expect((await body()).entities[0]!.bands[0]!.receivers).toBe("one");
  });
});

describe("the window's edges", () => {
  it("holds a report under 25 minutes old at asOf and not one of 25 minutes", async () => {
    await batch(spot(1, 1499), spot(2, 1500));
    const r = await body();
    expect(r.asOf).toBe(nowS());
    expect(r.entities.map((e) => e.id)).toEqual([1]);
  });

  it("goes by when the receiver heard it, not by when the report came, and lets go as time passes", async () => {
    await batch(spot(230, 1200));
    expect((await body()).entities).toHaveLength(1);
    await run(4.5 * MINUTE);
    expect((await body()).entities).toHaveLength(1);
    await run(MINUTE);
    expect((await body()).entities).toEqual([]);
  });
});

describe("stations under a removal", () => {
  it("count neither as sender nor as receiver, in any form of the callsign", async () => {
    withhold("Q0GONE");
    await batch(
      spot(1, 0, { senderCall: "Q0GONE" }), spot(2, 0, { senderCall: "Q0GONE/P" }),
      spot(3, 0, { receiverCall: "Q0GONE" }), spot(4, 0, { receiverCall: "Q0GONE-1" }),
      // Heard by the removed receiver and later by none other; and by one other: that one alone is left.
      spot(5, 0, { receiverCall: "Q0GONE" }), spot(5, 600), spot(6, 0),
    );
    const r = await body();
    expect(r.entities.map((e) => e.id)).toEqual([6, 5]);
    expect(r.entities[1]!.bands).toEqual([{ band: "20m", last: nowS() - 600, receivers: "one" }]);
  });

  it("a removal made since is in the next minute's figures", async () => {
    await batch(spot(1, 0, { senderCall: "Q0GONE" }));
    expect((await body()).entities).toHaveLength(1);
    withhold("Q0GONE");
    await nextMinute();
    expect((await body()).entities).toEqual([]);
  });

  it.each([["missing", null], ["not a list", `{"v":1,"calls":"Q0GONE"}`]])("with the removals list %s there are no figures, and nothing is kept", async (_, text) => {
    removals = text;
    await batch(spot(1));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await refused(TEXT.failed);
    withhold();
    expect((await body()).entities).toHaveLength(1);
  });
});

describe("what is not known is said", () => {
  it("since is the window's start once the record is whole over it", async () => {
    await batch(other());
    const first = nowS();
    expect((await body()).since).toBe(first); // a fresh server: from its first batch
    await run(10 * MINUTE);
    expect((await body()).since).toBe(first);
    await run(20 * MINUTE);
    const r = await body();
    expect(r.since).toBe(r.asOf - 25 * 60);
  });

  it("after a hole in the record, since is the first batch after it, and what was heard before it still shows", async () => {
    await run(30 * MINUTE);
    await batch(spot(230, 0));
    later(5 * MINUTE);
    await batch(other());
    const back = nowS();
    await run(MINUTE);
    const r = await body();
    expect(r.since).toBe(back);
    expect(r.entities.map((e) => e.id)).toEqual([230]);
  });

  it("no hole is seen in batches up to 90 seconds apart", async () => {
    await run(30 * MINUTE);
    later(90_000);
    await batch(other());
    const r = await body();
    expect(r.since).toBe(r.asOf - 25 * 60);
  });

  it("a batch dropped because the store was behind is a hole", async () => {
    await run(30 * MINUTE);
    for (let i = 0; i < 5; i++) inside().handOn([other()]); // four may wait
    const at = nowS();
    await inside().storing;
    await run(MINUTE);
    expect((await body()).since).toBe(at);
  });

  it("a batch the store failed to keep is a hole", async () => {
    await run(30 * MINUTE);
    vi.spyOn(inside().store, "add").mockRejectedValueOnce(new Error("disk full"));
    later(30_000);
    await batch(spot(230));
    const at = nowS();
    await run(MINUTE);
    const r = await body();
    expect(r.entities).toEqual([]); // the lost batch's
    expect(r.since).toBe(at);
  });

  it("a restart forgets no earlier loss: until the feed is connected again nothing is called whole, then only from there", async () => {
    await run(30 * MINUTE);
    for (let i = 0; i < 5; i++) inside().handOn([other()]); // the fifth is dropped
    await inside().storing;
    await run(5 * MINUTE);
    later(10_000);
    await start();
    const r = await body();
    expect(r.entities).toEqual([]);
    expect(r.since).toBe(r.asOf);
    inside().store.missed(); // as a connection does
    const back = nowS();
    await run(MINUTE);
    expect((await body()).since).toBe(back);
  });

  it("reports the memory had no room for are a hole", async () => {
    let now = START;
    const rows = { insert: (at: number) => at, oldest: () => undefined, delete: () => {}, totalBytes: () => 0, after: () => undefined };
    const store = new BandStore({ now: () => now, rows, maxBytes: 1e9, maxHotSpots: 3, onEvent: () => {} });
    for (let i = 0; i < 60; i++) {
      now += 30_000;
      await store.add([spot(1)]);
    }
    const t = await store.dxccHeard(new Set());
    if (t.state !== "ready") throw new Error(t.state);
    expect(t.since).toBe((now - 3 * 30_000) / 1000 + 1); // three held; the one before them dropped
  });

  it("after a restart the reports come back from the capture, and since is when the feed was connected again", async () => {
    await run(30 * MINUTE);
    await batch(spot(230, 0));
    later(20_000); // under the 90 s a hole between batches is seen at
    await start({ CLIENT_CONTACT: "TEST", FEED_HOST: "127.0.0.1", FEED_PORT: "9", FEED_TLS: "off", FEED_TOPICS: "t/#" });
    await feed.alarm(); // the first tick dials
    push!([0x20, 2, 0, 0]); // CONNACK
    push!([0x90, 3, 0, 1, 0]); // SUBACK
    while (feed.status().live!.state !== "connected") await new Promise((r) => setTimeout(r, 1));
    const back = nowS();
    await run(MINUTE);
    const r = await body();
    expect(r.entities.map((e) => e.id)).toEqual([230]);
    expect(r.since).toBe(back);
  });

  it("just after a connection, with no batch since, no part of the record is called whole", async () => {
    await run(30 * MINUTE);
    later(10_000);
    inside().store.missed();
    const r = await body();
    expect(r.since).toBe(r.asOf);
  });

  it("while the memory is being refilled there are no figures", async () => {
    await batch(spot(230));
    let done!: () => void;
    const store = inside().store as unknown as { ready: Promise<void> };
    store.ready = new Promise((r) => (done = r));
    expect((await refused(TEXT.loading)).asOf).toBeNull();
    done();
    expect((await body()).entities).toHaveLength(1);
  });

  it("a server that has taken nothing has no figures, and one whose feed stopped over 90 seconds ago says so", async () => {
    expect((await refused(TEXT.loading)).asOf).toBeNull();
    await batch(spot(230));
    const at = nowS();
    later(90_000);
    expect((await body()).asOf).toBe(at);
    later(61_000);
    expect((await refused(TEXT.stopped)).asOf).toBe(at);
  });

  it("after a reload that failed, nothing is whole before the next batch", async () => {
    await run(30 * MINUTE);
    db.prepare("INSERT INTO capture (at, spots, data) VALUES (?, 1, x'00')").all(Date.now() + 1); // not gzip
    later(10_000);
    await start();
    await refused(TEXT.loading);
    later(10_000);
    await batch(other());
    expect((await body()).since).toBe(nowS());
  });

  it("asOf is when the batch was handed on, not when a slow store got to it", async () => {
    await batch(other());
    later(30_000);
    const handed = Date.now();
    later(20_000);
    await inside().store.add([spot(230, 20)], handed);
    expect((await body()).asOf).toBe(handed / 1000);
  });
});

describe("the work: one pass a minute, whoever asks", () => {
  it("every field asked at once costs one pass and one read of the removals list; the next minute, one more", async () => {
    await batch(spot(230));
    const pass = vi.spyOn(inside().store, "dxccHeard");
    const fields = Array.from({ length: 324 }, (_, f) => fieldCode(f));
    await Promise.all(fields.map((f) => body(`?field=${f}`)));
    await Promise.all(fields.map((f) => body(`?field=${f}&band=20m`)));
    expect(asked).toBe(648);
    expect(pass).toHaveBeenCalledTimes(1);
    later(59_000);
    await batch(other());
    await body("?field=EN&band=40m");
    expect(pass).toHaveBeenCalledTimes(1);
    later(1_000);
    await body();
    await body("?field=JO");
    expect(pass).toHaveBeenCalledTimes(2);
  });

  it("a reply is kept at the edge until nextAsOf, a minute after the figures were made, under the field and band alone", async () => {
    await batch(spot(230));
    const first = await get("?field=EN");
    expect(first.headers.get("cache-control")).toBe("public, max-age=60");
    expect(first.headers.get("access-control-allow-origin")).toBe("*");
    const made = (await first.json()) as Reply;
    expect(made.nextAsOf).toBe(nowS() + 60);
    later(40_000);
    await batch(spot(1));
    expect(await body("?field=en")).toEqual(made);
    expect(asked).toBe(1);
    // Another field, asked later in the same minute: the same figures' time, kept only for what is left of it.
    const jo = await get("?field=JO");
    expect(jo.headers.get("cache-control")).toBe("public, max-age=20");
    expect(((await jo.json()) as Reply).nextAsOf).toBe(made.nextAsOf);
    later(20_000);
    expect((await body()).entities.map((e) => e.id)).toEqual([1, 230]);
    expect(asked).toBe(3);
  });

  it("a score request is answered while the pass waits for the removals list", async () => {
    await batch(spot(230));
    removals = new Promise(() => {});
    void feed.dxccHeard("EN");
    expect(await feed.hearsYou({ call: "Q0AA", grid: "JN58", band: "20m", mode: "FT8", targets: ["Q0RA"] })).toHaveLength(1);
  });

  it("a bridge that fails is a 503, not an exception", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    (env as { BRIDGE: unknown }).BRIDGE = { getByName: () => ({ dxccHeard: async () => { throw new Error("gone"); } }) };
    expect((await refused(TEXT.failed)).asOf).toBeNull();
  });
});

describe("the request", () => {
  it("is a public GET, in api-changes.json with no draft mark, in effect from 2026-12-16", async () => {
    expect(PUBLIC["/v0/dxcc/heard"]).toBe("GET");
    const { entries } = JSON.parse(readFileSync("api-changes.json", "utf8")) as { entries: { applies: string[]; title: string; effective: string | null }[] };
    expect(entries.find((e) => e.applies.includes("GET /v0/dxcc/heard"))).toMatchObject({ title: expect.not.stringContaining("DRAFT"), effective: "2026-12-16" });
    expect(schema.description).not.toContain("DRAFT");
    const r = await worker.fetch(new Request("https://api.openspotting.org/v0/dxcc/heard?field=EN", { method: "POST" }), env);
    expect(r.status).toBe(405);
  });

  it.each([
    "", "?field=", "?field=ZZ", "?field=EN52", "?field=E", "?field=%20EN", "?field=%C4%B1O",
    "?field=EN&band=20M", "?field=EN&band=2m", "?field=EN&band=",
    "?field=EN&call=Q0TEST", "?field=EN&minutes=5", "?Field=EN", "?field=EN&field=EN", "?field=EN&field=JO", "?field=EN&band=20m&band=20m",
  ])("refuses %s with 400 and a why, and asks the bridge nothing", async (query) => {
    await batch(spot(230));
    const r = await get(query);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { why: string }).why.length).toBeGreaterThan(0);
    expect(asked).toBe(0);
    expect(cache.held.size).toBe(0);
  });
});

describe("areas and entities only", () => {
  it("a reply as large as the busiest field's holds no callsign, no locator past the field, and no count", async () => {
    const calls = new Set<string>(), grids = new Set<string>();
    const spots: Spot[] = [];
    const L = (n: number) => String.fromCharCode(65 + (n % 26));
    for (let i = 0; i < 40_000; i++) {
      const s = spot(1 + (i % 290), i % 1400, {
        band: NOW_BANDS[(i * 7) % 11]!, senderCall: `Q0${L(i)}${L(i / 26)}${L(i / 676)}`, senderGrid: `JN${i % 10}${(i >> 3) % 10}ab`,
        receiverCall: `Q0R${L(i * 3)}${L(i / 100)}`, receiverGrid: `EN${(i >> 2) % 10}${i % 10}xy`,
      });
      calls.add(s.senderCall).add(s.receiverCall);
      for (const g of [s.senderGrid, s.receiverGrid]) grids.add(g).add(g.slice(0, 4));
      spots.push(s);
    }
    await batch(...spots);
    const text = await (await get("?field=EN")).text();
    const r = JSON.parse(text) as Reply;
    expect(r.entities.reduce((n, e) => n + e.bands.length, 0)).toBeGreaterThan(500);
    expect(valid(schema, r)).toBe(true);
    // The reply's own words, less the credit (which names the feed's maintainer) and the ADIF names.
    const said = JSON.stringify({ ...r, attribution: "", entities: r.entities.map((e) => ({ ...e, name: "" })) });
    for (const c of calls) if (said.includes(c)) expect.fail(`holds ${c}`);
    for (const g of grids) if (said.includes(g)) expect.fail(`holds ${g}`);
    expect(text).not.toMatch(/Q0/);
    // Every number is a time, an entity's number, the version or the window.
    const numbers = (said.match(/(?<=:)\d+/g) ?? []).map(Number);
    expect(numbers.filter((n) => n > 1023 && (n < r.asOf - 1500 || n > r.nextAsOf))).toEqual([]);
    for (const e of r.entities) for (const b of e.bands) expect(Object.keys(b)).toEqual(["band", "last", "receivers"]);
  });

  it("the example matches the schema, and the schema refuses a callsign, a count, a dB and any extra key", () => {
    expect(valid(schema, example)).toBe(true);
    expect(example.attribution).toBe(ATTRIBUTION);
    const e0 = example.entities[0]!;
    const withBand = (extra: object) => ({ ...example, entities: [{ ...e0, bands: [{ ...e0.bands[0], ...extra }] }] });
    expect(valid(schema, withBand({}))).toBe(true);
    for (const extra of [{ receivers: 2 }, { stations: 2 }, { call: "Q0TEST" }, { snr: -3 }]) expect(valid(schema, withBand(extra)), JSON.stringify(extra)).toBe(false);
    expect(valid(schema, { ...example, entities: [{ ...e0, call: "Q0TEST" }] })).toBe(false);
    expect(valid(schema, { ...example, stations: 3 })).toBe(false);
  });
});

describe("kept as issued (decision 203): one object a pass, written by the bridge, never by a request", () => {
  /** The copies begun are written: a pass begins its copy before the reply it answers is given. */
  const settle = () => Promise.all(keeping);
  const kept = () => [...archivePuts.keys()].filter((k) => k.startsWith("issued/v1/dxcc-heard/")).sort();
  const unzip = (key: string) => new Response(new Blob([archivePuts.get(key)!]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
  /** A request from a data centre of its own: its own empty edge cache. */
  const fromElsewhere = async (query: string) => {
    (globalThis as { caches?: unknown }).caches = { default: fakeCache() };
    try {
      return await (await get(query)).text();
    } finally {
      (globalThis as { caches?: unknown }).caches = { default: cache };
    }
  };

  it("many requests in one pass, same and different fields and bands, from many data centres, write one object; every reply is heardReply of it", async () => {
    await batch(spot(230, 600), spot(291, 60, { band: "40m" }), spot(1, 30, { receiverGrid: "JO22", receiverCall: "Q0RB" }));
    const replies = new Map<string, string>();
    for (const q of ["?field=EN", "?field=EN&band=40m", "?field=JO", "?field=FN", "?field=EN&band=20m"]) {
      for (let k = 0; k < 20; k++) replies.set(q, await fromElsewhere(q));
      replies.set(q, await (await get(q)).text());
    }
    await settle();
    const { nextAsOf } = JSON.parse(replies.get("?field=EN")!) as Reply;
    const day = new Date(Date.now()).toISOString().slice(0, 10);
    expect(kept()).toEqual([`issued/v1/dxcc-heard/${day}/${nextAsOf}.json.gz`]);
    const snapshot = await unzip(kept()[0]!);
    for (const [q, text] of replies) {
      const u = new URLSearchParams(q.slice(1));
      expect(text, q).toBe(JSON.stringify(heardReply(fieldOf(snapshot, u.get("field")!), u.get("field")!, u.get("band"))));
    }
  });

  it("one more object only when the next pass is made, however many ask", async () => {
    await batch(spot(230, 600));
    for (let k = 0; k < 10; k++) await fromElsewhere(`?field=${["EN", "FN", "JO"][k % 3]}`);
    await nextMinute();
    for (let k = 0; k < 10; k++) await fromElsewhere(`?field=${["EN", "FN", "JO"][k % 3]}`);
    await settle();
    expect(kept()).toHaveLength(2);
  });

  it("no figures, nothing kept; a bucket that fails costs the reply nothing", async () => {
    await start();
    await fromElsewhere("?field=EN");
    await settle();
    expect(kept()).toEqual([]);
    await batch(spot(230, 600));
    failPuts = true;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((JSON.parse(await fromElsewhere("?field=EN")) as Reply).entities.map((e) => e.id)).toEqual([230]);
      await settle();
    } finally {
      errors.mockRestore();
      failPuts = false;
    }
    expect(kept()).toEqual([]);
  });
});
