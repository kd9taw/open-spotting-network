// DXCC entities heard from a field, and the chance each is heard there in the next hour:
// the hourly tally on its own cron trigger and GET /v0/dxcc/next. Every callsign here is
// made up (Q0 prefix).
import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DxModel, FieldDoc, Hour } from "../src/dxcc";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const D = await import("../src/dxcc");
const X = await import("../src/dxcc-next");
const B = await import("../src/bands");
const { PUTS_DEADLINE_MS } = await import("../src/r2-retry");
const { default: worker } = await import("../src/index");
const { ATTRIBUTION, PUBLIC } = await import("../src/intake");
const { WITHHELD_KEY } = await import("../src/card-shape");
const { default: example } = await import("../examples/v0/dxcc-next-reply.json");
const { default: schema } = await import("../schema/v0/dxcc-next-reply.schema.json");
const { default: golden } = await import("./dxcc-golden.json");
// wrangler.jsonc ships the trees as a Text module (so they are not script source in every isolate):
// importing the file gives its text, and vitest.config.ts serves it the same way.
const { default: modelText } = (await import("../src/dxcc-model.json")) as unknown as { default: string };
const realModel = JSON.parse(modelText) as DxModel;
const { default: entities } = await import("../src/dxcc-entities.json");
const { valid } = await import("./json-schema");

const Q = B.QUARTER_MS, H = B.HOUR_MS, DAY = B.DAY_MS;
/** A whole hour on a test day: the hour the tests' figures are "as of". */
const END = Date.UTC(2026, 11, 10, 12, 0);
const DXCC_CRON = "7,22,37,52 * * * *", REBUILD_CRON = "12 * * * *";

type Spot = { band: string; mode: string; senderCall: string; receiverCall: string; senderGrid: string; receiverGrid: string; senderDxcc: number; snrDb: number; rxTime: number };
const spot = (band: string, entity: number, to: string, sender: string, receiver: string, extra: Partial<Spot> = {}): Spot =>
  ({ band, mode: "FT8", senderCall: sender, receiverCall: receiver, senderGrid: "AA00", receiverGrid: to, senderDxcc: entity, snrDb: -10, rxTime: 0, ...extra });

const EN = B.fieldIndex("EN"), JO = B.fieldIndex("JO"), FN = B.fieldIndex("FN");
const band = (b: string) => B.NOW_BANDS.indexOf(b as never);
const K = (field: number, b: string, entity: number) => D.keyOf(field, band(b), entity);

/** What one hour holds: entity 291 on 20m and 40m and entity 230 on 20m heard in EN; entity 230 in JO. */
function hourSpots(): Spot[] {
  return [
    spot("20m", 291, "EN52", "Q0AA", "Q0RA"),
    spot("20m", 291, "EN52", "Q0AA", "Q0RB"), // the same station again: one
    spot("20m", 291, "EN52", "Q0AA/P", "Q0RA"), // portable: still the same station
    spot("20m", 291, "EN61", "Q0AB", "Q0RC"),
    spot("40m", 291, "EN52", "Q0AA", "Q0RA"),
    spot("20m", 230, "EN52", "Q0DA", "Q0RA"),
    spot("20m", 230, "JO22", "Q0DA", "Q0RD"),
  ];
}

/** The bridge's capture rows: one every four minutes through [from, to), the spots spread over them. */
function captureOf(spots: Spot[], from = END - H, to = END) {
  const rows: { at: number; data: Uint8Array }[] = [];
  const times: number[] = [];
  for (let at = from + 60_000; at < to; at += 240_000) times.push(at);
  times.forEach((at, i) => {
    const part = spots.filter((_, j) => j % times.length === i);
    rows.push({ at, data: gzipSync(part.map((s) => JSON.stringify(s)).join("\n")) });
  });
  return rows;
}
/** The capture of every hour ending in (from, to]: `each(hourEnd)` spots each hour. */
const hours = (from: number, to: number, each: (e: number) => Spot[] = hourSpots, skip: (e: number) => boolean = () => false) => {
  const rows: { at: number; data: Uint8Array }[] = [];
  for (let e = from + H; e <= to; e += H) if (!skip(e)) rows.push(...captureOf(each(e), e - H, e));
  return rows;
};

/** The bridge's count of each row's spots: a busy feed, of which a row here holds only the spots a test asks about (B.QUIET_SPOTS). */
const BUSY_ROW = 20_000;
function fakeBridge(rows: { at: number; data: Uint8Array }[]) {
  const got: number[] = [];
  const calls: string[] = [];
  return {
    got, calls,
    captureList: async (after: number, limit: number) => (calls.push("captureList"), rows.filter((r) => r.at > after).sort((a, b) => a.at - b.at).slice(0, limit).map((r) => ({ at: r.at, spots: BUSY_ROW, bytes: r.data.length }))),
    captureGet: async (at: number) => (calls.push("captureGet"), got.push(at), rows.find((r) => r.at === at)?.data ?? null),
  };
}
/** Quarters a run tallied from the capture: each starts with a list from its quarter's start. */
const counting = (rows: { at: number; data: Uint8Array }[]) => {
  const b = fakeBridge(rows);
  const quarters: number[] = [];
  return {
    quarters,
    captureList: (after: number, limit: number) => ((after + 1) % Q === 0 && quarters.push(after + 1 + Q), b.captureList(after, limit)),
    captureGet: b.captureGet,
  };
};

/** The removals list as the Worker writes it. */
const removalsList = (calls: string[], at = 0) => JSON.stringify({ v: 1, at, calls });
/** A bucket as R2 serves it, holding an empty removals list unless told otherwise. */
function fakeBucket() {
  const held = new Map<string, string>([[WITHHELD_KEY, removalsList([])]]);
  const reads: string[] = [];
  const lists: { prefix: string; limit: number }[] = [];
  return {
    held, reads, lists,
    async get(key: string) {
      reads.push(key);
      const v = held.get(key);
      return v === undefined ? null : { json: async () => JSON.parse(v), text: async () => v };
    },
    async put(key: string, value: string) { held.set(key, value); },
    async delete(key: string | string[]) { for (const k of [key].flat()) held.delete(k); },
    async list(o: { prefix?: string; limit?: number; cursor?: string } = {}) {
      const prefix = o.prefix ?? "", limit = Math.min(o.limit ?? 1000, 1000);
      lists.push({ prefix, limit: o.limit ?? Infinity });
      const keys = [...held.keys()].filter((k) => k.startsWith(prefix) && (!o.cursor || k > o.cursor)).sort();
      const page = keys.slice(0, limit);
      const truncated = keys.length > limit;
      return { objects: page.map((key) => ({ key })), truncated, ...(truncated ? { cursor: page.at(-1)! } : {}) };
    },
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

/** A model of one tree: heard in the last hour gives 0.88 next hour, not heard 0.12. Every field. */
const tiny = (o: Partial<DxModel> = {}): DxModel => ({
  features: [...D.INPUTS], cut: "2026-12-10T00:00:00Z", modes: ["FT8", "FT4"], fields: null,
  baseline: { coef: [0, 0, 0], intercept: 0 },
  trees: [{ f: [D.INPUTS.indexOf("n1")], t: [0.5], l: [~0], r: [~1], v: [-2, 2] }],
  ...o,
});

/** An hour as the hourly step stores it, from counts given by key. */
function hourWith(end: number, n: [number, number][], measured = true): Hour {
  const h: Hour = { end, measured, n: new Map(), r: new Map(), g: new Map(), ga: new Map(), fa: new Map() };
  if (!measured) return h;
  for (const [k, c] of n) {
    const { field, band: b, entity } = D.keyParts(k);
    h.n.set(k, c);
    h.r.set(field * 16 + b, (h.r.get(field * 16 + b) ?? 0) + 1);
    h.g.set(b * 1024 + entity, (h.g.get(b * 1024 + entity) ?? 0) + c);
    h.ga.set(entity, (h.ga.get(entity) ?? 0) + c);
    h.fa.set(field * 1024 + entity, (h.fa.get(field * 1024 + entity) ?? 0) + c);
  }
  return h;
}
/** Stores hours as earlier runs would have: the hourly files, and the run's record of them and of the cells heard. */
function storeHours(b: { held: Map<string, string> }, hs: Hour[]) {
  const state = JSON.parse(b.held.get("dxcc/state.json") ?? '{"v":1,"hours":[],"known":[]}') as { v: 1; hours: number[]; known: number[] };
  const known = new Map<number, number>();
  for (let i = 0; i < state.known.length; i += 2) known.set(state.known[i]!, state.known[i + 1]!);
  for (const h of hs) {
    b.held.set(`dxcc/h/${h.end}.json`, JSON.stringify(D.hourToJson(h)));
    state.hours.push(h.end);
    D.updateKnown(known, h);
  }
  b.held.set("dxcc/state.json", JSON.stringify({ ...state, known: [...known].flat() }));
}
/** The hours the forecast for the hour after `e` must hold: the last 24 and the one before. */
const heldHours = (e: number) => Array.from({ length: 25 }, (_, i) => e - i * H);

let bucket: ReturnType<typeof fakeBucket>, cache: ReturnType<typeof fakeCache>, bridge: ReturnType<typeof fakeBridge>, env: Env;
beforeEach(() => {
  bucket = fakeBucket();
  cache = fakeCache();
  bridge = fakeBridge(captureOf(hourSpots()));
  (globalThis as { caches?: unknown }).caches = { default: cache };
  env = { ARCHIVE: bucket, CARDS: fakeBucket(), BRIDGE: { getByName: () => bridge } } as unknown as Env;
});
const run = (at: number, model: DxModel = tiny(), capture: Parameters<typeof X.refreshDxcc>[1]["capture"] = bridge, b = bucket) =>
  X.refreshDxcc(at, { bucket: b, capture, model });
const fieldDoc = (f: string, b = bucket) => JSON.parse(b.held.get(`dxcc/next/${f}.json`) ?? "null") as FieldDoc | null;
const row = (doc: FieldDoc | null, b: string, entity: number) => doc?.rows.find((r) => r[0] === b && r[1] === entity);
const get = (query: string) => worker.fetch(new Request(`https://api.openspotting.org/v0/dxcc/next${query}`), env);

describe("its own cron trigger, hourly, never in the way of bands (owner's answer 2)", () => {
  const tick = (at: number, cron: string) => worker.scheduled!({ scheduledTime: at, cron, noRetry() {} } as never, env);

  it("the published configuration has the crons, the DXCC one 7 minutes after each quarter, its rebuild once an hour, the kept forecasts' fingerprint once a day, the front page's 5 minutes before each quarter, and names nothing secret", () => {
    const text = readFileSync("wrangler.jsonc", "utf8");
    const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")) as { triggers?: { crons?: string[] }; vars: Record<string, string> };
    expect(config.triggers?.crons).toEqual(["*/15 * * * *", DXCC_CRON, REBUILD_CRON, "40 0 * * *", "10,25,40,55 * * * *"]);
    expect(X.DXCC_CRON).toBe(DXCC_CRON);
    expect(X.REBUILD_CRON).toBe(REBUILD_CRON);
    expect(config.vars).not.toHaveProperty("CLIENT_CONTACT");
  });

  it("the scheduled handler runs the DXCC run on its cron and the bands run on the other, neither on the other's", async () => {
    await tick(END + 7 * 60_000, DXCC_CRON);
    const keys = [...bucket.held.keys()];
    expect(keys.some((k) => k.startsWith("dxcc/"))).toBe(true);
    expect(keys.some((k) => k.startsWith("bands/"))).toBe(false);
    const other = fakeBucket();
    env = { ...env, ARCHIVE: other } as unknown as Env;
    await tick(END + 2_000, "*/15 * * * *");
    expect([...other.held.keys()].some((k) => k.startsWith("dxcc/"))).toBe(false);
    expect([...other.held.keys()].some((k) => k.startsWith("bands/"))).toBe(true);
  });

  it("the scheduled handler runs the rebuild, and nothing else, on the hourly trigger", async () => {
    await tick(END + 12 * 60_000, REBUILD_CRON);
    expect([...bucket.held.keys()].filter((k) => k !== WITHHELD_KEY)).toEqual([`dxcc/b/${END}.json`]);
  });

  it("a DXCC run that throws is an exception in the cron's outcome and changes nothing under bands/", async () => {
    bucket.held.set("bands/now.json", "{\"kept\":1}");
    const put = bucket.put;
    bucket.put = async (k: string, v: string) => { if (k.startsWith("dxcc/")) throw new Error("bucket down"); return put(k, v); };
    await expect(tick(END + 7 * 60_000, DXCC_CRON)).rejects.toThrow("bucket down");
    expect([...bucket.held.keys()].filter((k) => k !== WITHHELD_KEY)).toEqual(["bands/now.json"]);
    expect(bucket.held.get("bands/now.json")).toBe("{\"kept\":1}");
  });

  it("reads the capture through captureList and captureGet only, and no more than QUARTERS_PER_RUN quarters a run, the first after a long gap included", async () => {
    const rows = hours(END - 30 * H, END + 2 * H);
    for (const t of [END, END + Q, END + 2 * Q, END + 30 * H]) {
      const capture = counting(rows);
      await run(t + 7 * 60_000, tiny(), capture);
      expect(capture.quarters.length, new Date(t).toISOString()).toBeLessThanOrEqual(X.QUARTERS_PER_RUN);
      expect(capture.quarters.length).toBeGreaterThan(0);
    }
    const b = fakeBridge(rows);
    await run(END + 7 * 60_000, tiny(), b, fakeBucket());
    expect(new Set(b.calls)).toEqual(new Set(["captureList", "captureGet"]));
  });

  it("builds the figures once an hour, on the clock hour: asOf is a whole hour and nextAsOf an hour later; a run at :22 leaves them be", async () => {
    await run(END + 7 * 60_000);
    const doc = fieldDoc("EN")!;
    expect(doc.asOf).toBe(END / 1000);
    expect(doc.asOf % 3600).toBe(0);
    const written: string[] = [];
    const put = bucket.put;
    bucket.put = async (k: string, v: string) => (written.push(k), put(k, v));
    await run(END + 22 * 60_000);
    expect(written.filter((k) => k.startsWith("dxcc/next"))).toEqual([]);
    vi.useFakeTimers({ now: END + 9 * 60_000, toFake: ["Date"] });
    try {
      const body = (await (await get("?field=EN")).json()) as { asOf: number; nextAsOf: number; window: number };
      expect(body.nextAsOf).toBe(body.asOf + 3600);
      expect(body.window).toBe(60);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the tally: distinct stations, by area and entity (owner's answers 1 and 4)", () => {
  /** The hour ending END from the given spots, through the run. */
  const tallied = async (spots: Spot[], withheld?: string[]) => {
    bucket = fakeBucket();
    if (withheld) bucket.held.set(WITHHELD_KEY, removalsList(withheld));
    bridge = fakeBridge(captureOf(spots));
    await run(END + 7 * 60_000);
    return D.hourFromJson(JSON.parse(bucket.held.get(`dxcc/h/${END}.json`)!));
  };

  it("two reports of one station in an hour count once, and the same station with a portable suffix too", async () => {
    const h = await tallied(hourSpots());
    expect(h.measured).toBe(true);
    expect(h.n.get(K(EN, "20m", 291))).toBe(2); // Q0AA (three ways) and Q0AB
    expect(h.n.get(K(EN, "40m", 291))).toBe(1);
    expect(h.r.get(EN * 16 + band("20m"))).toBe(3); // Q0RA, Q0RB, Q0RC
  });

  it("counts FT8 and FT4 together, and nothing else: no entity, a band outside the 11, another mode, no receiver locator", async () => {
    const h = await tallied([
      spot("20m", 291, "EN52", "Q0AA", "Q0RA"),
      spot("20m", 291, "EN52", "Q0FT", "Q0RA", { mode: "FT4" }), // counted
      spot("20m", 291, "EN52", "Q0NS", "Q0RA", { senderGrid: "" }), // no sender locator: counted
      spot("20m", 0, "EN52", "Q0ZE", "Q0RA"),
      spot("20m", undefined as unknown as number, "EN52", "Q0UN", "Q0RA"),
      spot("2m", 291, "EN52", "Q0VH", "Q0RA"),
      spot("20m", 291, "EN52", "Q0CW", "Q0RA", { mode: "CW" }),
      spot("20m", 291, "", "Q0NR", "Q0RA"),
      spot("20m", 291, "52", "Q0BR", "Q0RA"),
    ]);
    expect(h.n.get(K(EN, "20m", 291))).toBe(3);
    expect([...h.n.keys()]).toEqual([K(EN, "20m", 291)]);
    expect(D.DXCC_MODES).toEqual(["FT8", "FT4"]);
  });

  it("g, ga and fa count distinct stations across fields and bands, not sums of n", async () => {
    const h = await tallied(hourSpots());
    expect(h.g.get(band("20m") * 1024 + 291)).toBe(2); // Q0AA and Q0AB, both in EN
    expect(h.g.get(band("20m") * 1024 + 230)).toBe(1); // Q0DA, heard in EN and in JO
    expect(h.ga.get(291)).toBe(2); // Q0AA on two bands is one station
    expect(h.ga.get(230)).toBe(1);
    expect(h.fa.get(EN * 1024 + 291)).toBe(2);
    expect(h.fa.get(JO * 1024 + 230)).toBe(1);
  });

  it("a station on the removals list counts toward no entity, as a sender or as a receiver", async () => {
    const h = await tallied(hourSpots(), ["Q0AB", "Q0RD"]);
    expect(h.n.get(K(EN, "20m", 291))).toBe(1); // Q0AB gone
    expect(h.n.has(K(JO, "20m", 230))).toBe(false); // heard only by Q0RD
    expect(h.g.get(band("20m") * 1024 + 291)).toBe(1);
    expect(h.r.get(EN * 16 + band("20m"))).toBe(2);
    // Any form of the call is the same station.
    const p = await tallied(hourSpots(), ["Q0AA/P"]);
    expect(p.n.has(K(EN, "40m", 291))).toBe(false);
  });

  it("a removal reaches a quarter tallied before it, as sender or as receiver: the quarter is tallied again and the hour made without the station", async () => {
    // Fifteen spots, one a row: Q0AB's and Q0RD's (the tenth and eleventh) are stored in the quarter ending END - 15 min.
    const spots = Array.from({ length: 15 }, (_, j) => (j === 10 ? spot("20m", 230, "JO22", "Q0DA", "Q0RD") : spot("20m", 291, "EN52", j === 9 ? "Q0AB" : "Q0AA", "Q0RA")));
    const rows = captureOf(spots);
    await run(END - Q + 7 * 60_000, tiny(), fakeBridge(rows)); // tallies the quarter ending END - 15 min
    expect(bucket.held.has(`dxcc/q/${END - Q}.json`)).toBe(true);
    bucket.held.set(WITHHELD_KEY, removalsList(["Q0AB", "Q0RD"]));
    const capture = counting(rows);
    await run(END + 7 * 60_000, tiny(), capture);
    expect(capture.quarters).toContain(END - Q); // tallied again under the new list
    const h = D.hourFromJson(JSON.parse(bucket.held.get(`dxcc/h/${END}.json`)!));
    expect(h.n.get(K(EN, "20m", 291))).toBe(1);
    expect(h.n.has(K(JO, "20m", 230))).toBe(false);
  });

  it("a removal reaches every figure made before it: held hours are made again without the station, and nothing made with it is served meanwhile", async () => {
    const c = K(JO, "20m", 230); // heard only by Q0RD
    // An hour on an earlier day, before the capture, made while Q0RD counted.
    storeHours(bucket, [hourWith(END - 10 * DAY, [[c, 1], [K(EN, "20m", 291), 1]])]);
    const rows = hours(END - 4 * H, END + 4 * H);
    for (let t = END - 3 * H; t <= END; t += Q) await run(t + 7 * 60_000, tiny(), fakeBridge(rows));
    expect(row(fieldDoc("JO"), "20m", 230)?.[2]).toBe(true);
    expect(row(fieldDoc("EN"), "20m", 291)?.[5]).toBe(1); // the earlier day counts in days
    bucket.held.set(WITHHELD_KEY, removalsList(["Q0RD"], 1));
    const withIt = () => [...bucket.held].filter(([k, v]) => k.startsWith("dxcc/") && !k.startsWith("dxcc/q/") && !k.startsWith("dxcc/grade/") && (
      k.startsWith("dxcc/h/") ? D.hourFromJson(JSON.parse(v) as never).n.has(c)
      : k === "dxcc/state.json" ? (JSON.parse(v) as { known: number[] }).known.filter((_, i) => i % 2 === 0).includes(c)
      : k === "dxcc/last.json" ? (JSON.parse(v) as { keys: number[] }).keys.includes(c)
      : k === "dxcc/next/JO.json" ? !!row(JSON.parse(v) as FieldDoc, "20m", 230)
      : false)).map(([k]) => k);
    for (let t = END + Q; t <= END + 4 * H; t += Q) {
      await run(t + 7 * 60_000, tiny(), fakeBridge(rows));
      const at = new Date(t).toISOString();
      expect(withIt(), at).toEqual([]);
      vi.useFakeTimers({ now: t + 9 * 60_000, toFake: ["Date"] });
      try {
        cache.held.clear();
        if (t === END + Q) expect((await get("?field=EN")).status, "the hour made again in the first run").toBe(200);
        const r = await get("?field=JO");
        if (r.status === 200) expect(((await r.json()) as { entities: { id: number }[] }).entities.map((e) => e.id), at).not.toContain(230);
      } finally {
        vi.useRealTimers();
      }
    }
    // The hours are made again: this hour heard from EN, and the earlier day, before the capture, now not a measure.
    expect(row(fieldDoc("EN"), "20m", 291)?.[2]).toBe(true);
    const earlier = bucket.held.get(`dxcc/h/${END - 10 * DAY}.json`);
    if (earlier) expect(D.hourFromJson(JSON.parse(earlier)).measured).toBe(false);
  }, 60_000);

  it("the removals list written again unchanged, or with a station taken off it, makes nothing again", async () => {
    bucket.held.set(WITHHELD_KEY, removalsList(["Q0ZZ", "Q0RD"]));
    await run(END + 7 * 60_000);
    expect(bucket.held.has(`dxcc/h/${END}.json`)).toBe(true);
    for (const calls of [["Q0RD", "Q0ZZ"], ["Q0ZZ"]]) {
      bucket.held.set(WITHHELD_KEY, removalsList(calls, 86_400));
      const r = await run(END + 22 * 60_000);
      expect(r.made, calls.join()).not.toContain(END);
      expect(bucket.held.has(`dxcc/h/${END}.json`)).toBe(true);
      expect(bucket.held.has("dxcc/next.json")).toBe(true);
    }
  });

  it("a run that fails after forgetting for a removal leaves no state behind it", async () => {
    await run(END + 7 * 60_000);
    expect(bucket.held.has("dxcc/state.json")).toBe(true);
    bucket.held.set(WITHHELD_KEY, removalsList(["Q0RD"], 86_400));
    const put = bucket.put;
    bucket.put = async () => { throw new Error("the bucket is down"); };
    try {
      await expect(run(END + 22 * 60_000)).rejects.toThrow("the bucket is down");
    } finally {
      bucket.put = put;
    }
    expect(bucket.held.has(`dxcc/h/${END}.json`)).toBe(false);
    expect(bucket.held.has("dxcc/state.json")).toBe(false);
  });

  it("with no removals list the run counts nothing and changes nothing, as with an unreadable one", async () => {
    await run(END + 7 * 60_000);
    const before = new Map(bucket.held);
    for (const list of [null, "{\"v\":1}", "{\"v\":1,\"calls\":[3]}"]) {
      if (list === null) bucket.held.delete(WITHHELD_KEY);
      else bucket.held.set(WITHHELD_KEY, list);
      await expect(run(END + 22 * 60_000), String(list)).rejects.toThrow(/removals/);
      const after = new Map(bucket.held);
      after.delete(WITHHELD_KEY);
      const was = new Map(before);
      was.delete(WITHHELD_KEY);
      expect(after).toEqual(was);
    }
  });

  it("the eight neighbours wrap in longitude and stop at the poles", () => {
    const f = (c: string) => B.fieldIndex(c);
    expect(D.neighbours(f("EN")).map(B.fieldCode).sort()).toEqual(["DM", "DN", "DO", "EM", "EO", "FM", "FN", "FO"]);
    expect(D.neighbours(f("AJ")).map(B.fieldCode).sort()).toEqual(["AI", "AK", "BI", "BJ", "BK", "RI", "RJ", "RK"]);
    expect(D.neighbours(f("JR")).map(B.fieldCode).sort()).toEqual(["IQ", "IR", "JQ", "KQ", "KR"]);
    expect(D.neighbours(f("JA")).map(B.fieldCode).sort()).toEqual(["IA", "IB", "JB", "KA", "KB"]);
  });

  it("no hourly file holds a station hash; quarter files over 2 hours old and hourly files over 35 days old are deleted", async () => {
    storeHours(bucket, [hourWith(END - 35 * DAY - H, [[K(EN, "20m", 291), 1]])]);
    bridge = fakeBridge(hours(END - 4 * H, END + 3 * H));
    for (let t = END - 3 * H; t <= END + 3 * H; t += Q) await run(t + 7 * 60_000);
    const hashes = ["Q0AA", "Q0AB", "Q0DA", "Q0RA", "Q0RB", "Q0RC", "Q0RD"].map(B.stationId);
    for (const [k, v] of bucket.held) {
      if (!k.startsWith("dxcc/h/")) continue;
      const nums = JSON.stringify(JSON.parse(v)).match(/\d+/g)!.map(Number);
      for (const h of hashes) expect(nums, k).not.toContain(h);
    }
    // A quarter is kept 2 hours, or until its hour is made (a cold start's catch-up may leave one hour part-way).
    const last = END + 3 * H;
    for (const k of bucket.held.keys()) {
      const q = /^dxcc\/q\/(\d+)\.json$/.exec(k);
      if (!q || Number(q[1]) > last - 2 * H) continue;
      const hourEnd = Math.ceil(Number(q[1]) / H) * H;
      expect(bucket.held.has(`dxcc/h/${hourEnd}.json`), k).toBe(false);
    }
    expect(bucket.held.has(`dxcc/h/${END - 35 * DAY - H}.json`)).toBe(false);
  }, 30_000);

  it("every run sweeps the quarter files over 2 hours old whose hour is made or no longer read, after the runs stopped for hours too, in one bounded listing", async () => {
    const rows = hours(END - 4 * H, END + 6 * H);
    for (let t = END - Q; t <= END; t += Q) await run(t + 7 * 60_000, tiny(), fakeBridge(rows));
    expect(bucket.held.has(`dxcc/q/${END}.json`)).toBe(true);
    bucket.held.set(`dxcc/q/${END - 30 * DAY}.json`, JSON.stringify({ end: END - 30 * DAY, rows: [], s: [], r: [] })); // left by an outage long ago
    // The runs stop for five hours.
    const now = END + 5 * H;
    bucket.lists.length = 0;
    await run(now + 7 * 60_000, tiny(), fakeBridge(rows));
    const state = JSON.parse(bucket.held.get("dxcc/state.json")!) as { hours: number[] };
    const wanted = new Set([...D.inputHours(now), ...D.usualHours(now)]);
    for (const k of bucket.held.keys()) {
      const q = /^dxcc\/q\/(\d+)\.json$/.exec(k);
      if (!q || Number(q[1]) > now - 2 * H) continue;
      const hourEnd = Math.ceil(Number(q[1]) / H) * H;
      expect(state.hours.includes(hourEnd) || !wanted.has(hourEnd), k).toBe(false);
    }
    expect(bucket.held.has(`dxcc/q/${END}.json`)).toBe(false);
    expect(bucket.held.has(`dxcc/q/${END - 30 * DAY}.json`)).toBe(false);
    const qLists = bucket.lists.filter((l) => l.prefix === "dxcc/q/");
    expect(qLists).toHaveLength(1);
    expect(qLists[0]!.limit).toBeLessThanOrEqual(1000);
  });
});

describe("measured and null: a hole is never \"not heard\"", () => {
  it("an hour with a gap in the capture is stored unmeasured, and the reply says measured false and lists nothing as heard or not", async () => {
    // No row in the hour's third quarter.
    bridge = fakeBridge(captureOf(hourSpots()).filter((r) => r.at < END - 2 * Q || r.at >= END - Q));
    await run(END + 7 * 60_000);
    expect(D.hourFromJson(JSON.parse(bucket.held.get(`dxcc/h/${END}.json`)!)).measured).toBe(false);
    const doc = fieldDoc("EN");
    expect(doc?.measured ?? false).toBe(false);
    for (const r of doc?.rows ?? []) {
      expect(r[2]).toBeNull();
      expect(r[3]).toBeNull();
    }
    vi.useFakeTimers({ now: END + 9 * 60_000, toFake: ["Date"] });
    try {
      const body = (await (await get("?field=EN")).json()) as { measured: boolean; entities: { bands: { heard: unknown; next: unknown }[] }[] };
      expect(body.measured).toBe(false);
      for (const e of body.entities) for (const b of e.bands) expect([b.heard, b.next]).toEqual([null, null]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("next is null while any of the hours the forecast reads is not held or not a measure, and comes back when they are", async () => {
    const c = K(EN, "20m", 291);
    const all = heldHours(END).map((e) => hourWith(e, [[c, 1]]));
    storeHours(bucket, all.slice(1));
    await run(END + 7 * 60_000, tiny());
    expect(row(fieldDoc("EN"), "20m", 291)?.[3]).toBeCloseTo(0.88, 2);
    for (const missing of [END - H, END - 2 * H, END - 22 * H, END - 23 * H, END - 24 * H]) {
      const b = fakeBucket();
      storeHours(b, all.slice(1).filter((h) => h.end !== missing));
      if (missing === END - 2 * H) storeHours(b, [hourWith(missing, [], false)]); // held but not a measure
      await run(END + 7 * 60_000, tiny(), fakeBridge(captureOf(hourSpots())), b);
      const r = row(fieldDoc("EN", b), "20m", 291);
      expect(r?.[2], new Date(missing).toISOString()).toBe(true);
      expect(r?.[3], new Date(missing).toISOString()).toBeNull();
    }
  });

  describe("with one of yesterday's three missing: the reduced forecast, marked", () => {
    const c = K(EN, "20m", 291), yesterday = [END - 22 * H, END - 23 * H, END - 24 * H];
    /** A model of one tree on one input: above a half gives 0.6 next hour, else 0.4. */
    const on = (input: (typeof D.INPUTS)[number], o: Partial<DxModel> = {}) => tiny({ trees: [{ f: [D.INPUTS.indexOf(input)], t: [0.5], l: [~0], r: [~1], v: [Math.log(0.4 / 0.6), Math.log(0.6 / 0.4)] }], ...o });
    const all = () => heldHours(END).slice(1).map((e) => hourWith(e, [[c, 1]]));
    const start = (missing: number[], hs = all()) => {
      const b = fakeBucket();
      storeHours(b, hs.filter((h) => !missing.includes(h.end)));
      return b;
    };
    const refresh = (b: ReturnType<typeof fakeBucket>, reduced?: () => Promise<DxModel>, capture = bridge) =>
      X.refreshDxcc(END + 7 * 60_000, { bucket: b, capture, model: tiny(), ...(reduced && { reduced }) });
    const replied = (b: ReturnType<typeof fakeBucket>, f = "EN") => X.dxccReply(fieldDoc(f, b)!, f, null);

    it("gives the reduced model's chance and says so, in the field's document and the reply", async () => {
      for (const missing of [...yesterday.map((e) => [e]), yesterday]) {
        const b = start(missing);
        const done = await refresh(b, async () => on("n1"));
        expect(row(fieldDoc("EN", b), "20m", 291)?.slice(2, 4), missing.join()).toEqual([true, 0.6]);
        expect(done.chances).toBeGreaterThan(0);
        expect(replied(b).reduced).toBe(true);
      }
      // An hour held but not a measure is as one missing.
      const b = start([END - 23 * H]);
      storeHours(b, [hourWith(END - 23 * H, [], false)]);
      await refresh(b, async () => on("n1"));
      expect(replied(b).reduced).toBe(true);
    });

    it("reads none of yesterday's three, one still held included, as in its fit; usual and days still count it", async () => {
      for (const input of ["yd", "ydn", "ydp", "gyd", "gayd", "nd", "share"] as const) {
        const b = start([END - 22 * H]);
        await refresh(b, async () => on(input));
        expect(row(fieldDoc("EN", b), "20m", 291)?.slice(2), input).toEqual([true, 0.4, 1, 1]);
      }
      // The day before yesterday still counts in the share.
      const b = start([END - 22 * H], [...all(), hourWith(END + H - 2 * DAY, [[c, 1]])]);
      await refresh(b, async () => on("share"));
      expect(row(fieldDoc("EN", b), "20m", 291)?.[3]).toBe(0.6);
    });

    it("with only the hour 24 back missing, the hour 23 back is out of the shares too, though it is the newer", async () => {
      for (const input of ["nd", "share", "nbshare", "fashare"] as const) {
        const b = start([END - 24 * H], heldHours(END).slice(1).map((e) => hourWith(e, [[c, 1], [K(FN, "20m", 291), 1]])));
        await refresh(b, async () => on(input));
        expect(row(fieldDoc("EN", b), "20m", 291)?.[3], input).toBe(0.4);
        expect(replied(b).reduced).toBe(true);
      }
    });

    it("with yesterday's three held, or a last hour missing, or too few of the last day's, or a hole in the hour itself, all is as without it, byte for byte, and its trees are never loaded", async () => {
      const load = vi.fn(async () => on("n1"));
      const holed = fakeBridge(captureOf(hourSpots()).filter((r) => r.at < END - 40 * 60_000 || r.at > END - 30 * 60_000));
      const few = [...yesterday, ...Array.from({ length: 5 }, (_, i) => END - (10 + i) * H)]; // 17 of the last 24 left
      for (const [missing, capture] of [[[], bridge], [[END - H, END - 23 * H], bridge], [[END - 2 * H, END - 23 * H], bridge], [few, bridge], [yesterday, holed]] as [number[], typeof bridge][]) {
        const [a, b] = [start(missing), start(missing)];
        await refresh(a, load, capture);
        await refresh(b, undefined, capture);
        const texts = (x: typeof a) => [...x.held].filter(([k]) => !k.startsWith("issued/"));
        expect(texts(a)).toEqual(texts(b));
        expect("reduced" in replied(a)).toBe(false);
      }
      expect(load).not.toHaveBeenCalled();
    });

    it("is not in the live grade, which is the full forecast's, and is withheld when that one is", async () => {
      const b = start(yesterday), without = start(yesterday);
      await refresh(b, async () => on("n1"));
      await refresh(without);
      expect(b.held.get("dxcc/last.json")).toBe(without.held.get("dxcc/last.json"));
      const worse = start(yesterday);
      worse.held.set("dxcc/grade/2026-12-10.json", JSON.stringify({ v: 1, cuts: { [tiny().cut]: { hours: [END / 1000 - 7200], cells: 100, heard: 50, model: 30, base: 20, bins: [] } } }));
      await refresh(worse, async () => on("n1"));
      expect(replied(worse).nextWhy).toBe(X.TEXT.nextWithheld);
      expect(row(fieldDoc("EN", worse), "20m", 291)?.[3]).toBeNull();
      expect("reduced" in replied(worse)).toBe(false);
    });

    it("a field the model was not tested in has no chance and no mark", async () => {
      const b = start(yesterday);
      await X.refreshDxcc(END + 7 * 60_000, { bucket: b, capture: bridge, model: tiny({ fields: ["JO"] }), reduced: async () => on("n1") });
      expect(row(fieldDoc("EN", b), "20m", 291)?.[3]).toBeNull();
      expect("reduced" in replied(b)).toBe(false);
      expect(replied(b, "JO").reduced).toBe(true);
    });

    it("trees that cannot be loaded, or that read other inputs, cost the run nothing: no chance and no mark, as before", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      for (const load of [async () => { throw new Error("no trees"); }, async () => on("n1", { features: ["n1"] })]) {
        const b = start(yesterday);
        expect((await refresh(b, load)).chances).toBe(0);
        expect(row(fieldDoc("EN", b), "20m", 291)?.slice(2, 4)).toEqual([true, null]);
        expect("reduced" in replied(b)).toBe(false);
      }
      expect(logged).toHaveBeenCalledTimes(2);
      logged.mockRestore();
    });
  });

  it("with one earlier day held, share is that day's and nd is 1; a day held and not heard counts as not heard; a day with a hole is out of usual and days", async () => {
    const c = K(EN, "20m", 291);
    const read = (hs: Hour[]) => async (e: number) => hs.find((h) => h.end === e);
    const base = heldHours(END).map((e) => hourWith(e, e === END - 23 * H ? [[c, 1]] : []));
    const t = await D.buildTable([c], read(base), END, { fields: null });
    const x = (name: string) => t.X[D.INPUTS.indexOf(name as never)];
    expect(t.held).toBe(true);
    expect(x("nd")).toBe(1);
    expect(x("share")).toBe(1);
    const quiet = await D.buildTable([c], read(base.map((h) => (h.end === END - 23 * H ? hourWith(h.end, []) : h))), END, { fields: null });
    expect(quiet.X[D.INPUTS.indexOf("share")]).toBe(0);
    expect(quiet.X[D.INPUTS.indexOf("nd")]).toBe(1);
    // usual: the hour ending END on earlier days; the day before has a hole, the one before that heard it.
    const u = await D.buildTable([c], read([...base.filter((h) => h.end !== END - DAY), hourWith(END - DAY, [], false), hourWith(END - 2 * DAY, [[c, 1]])]), END, { fields: null });
    expect(u.days).toBe(1);
    expect(u.usual[0]).toBe(1);
  });

  it("from a fresh bucket and a capture holding the last 27 hours, next appears within the stated runs and equals what a server that ran all along gives", async () => {
    const rows = hours(END - 27 * H, END + 12 * H);
    const along = fakeBucket();
    for (let t = END - 26 * H; t < END; t += Q) await run(t + 7 * 60_000, tiny(), fakeBridge(rows), along);
    let first: number | null = null;
    for (let k = 0; k < X.RUNS_TO_NEXT + 8; k++) {
      const t = END + k * Q + 7 * 60_000;
      await run(t, tiny(), fakeBridge(rows), bucket);
      await run(t, tiny(), fakeBridge(rows), along);
      const fresh = fieldDoc("EN"), ran = fieldDoc("EN", along);
      if (row(fresh, "20m", 291)?.[3] == null) continue;
      first ??= k + 1;
      expect(fresh, `run ${k + 1}`).toEqual(ran);
    }
    expect(first).toBe(X.RUNS_TO_NEXT);
  }, 60_000);

  it("from a fresh bucket the figures come every hour from the first run, and days counts every day the capture could give within 32 hours", async () => {
    const rows = hours(END - 8 * DAY, END + 2 * DAY);
    const days: number[] = [];
    for (let t = END; t <= END + 32 * H; t += Q) {
      // The capture holds 7 days, to the minute.
      const r = await run(t + 7 * 60_000, tiny(), fakeBridge(rows.filter((x) => x.at >= t + 7 * 60_000 - 7 * DAY && x.at < t + 7 * 60_000)));
      expect(r.asOf, new Date(t).toISOString()).toBe(t % H === 0 ? t / 1000 : null);
      if (r.asOf) days.push(row(fieldDoc("EN"), "20m", 291)![5]);
    }
    expect(days[0]).toBe(0);
    // The last 6 whole days the capture held at the start, and the one since.
    expect(days.at(-1)).toBe(7);
  }, 60_000);
});

describe("lighter runs: the hour's figures first, the catch-up small, and any run may be stopped", () => {
  /** Everything stored but the quarters, the known cells in order. */
  const stored = (b: ReturnType<typeof fakeBucket>) => Object.fromEntries([...b.held].filter(([k]) => k.startsWith("dxcc/") && !k.startsWith("dxcc/q/")).sort().map(([k, v]) => {
    if (k !== "dxcc/state.json") return [k, v];
    const s = JSON.parse(v) as { known: number[] };
    const pairs = s.known.flatMap((x, i) => (i % 2 ? [] : [[x, s.known[i + 1]!]])).sort((a, b) => a[0]! - b[0]!);
    return [k, JSON.stringify({ ...s, known: pairs })];
  }));
  const c = K(EN, "20m", 291);
  /** A bucket holding the hours given, and the three quarters before END. */
  const ready = async (ends: number[], rows: { at: number; data: Uint8Array }[]) => {
    const b = fakeBucket();
    for (let q = END - 3 * Q; q < END; q += Q) {
      const t = D.newDxQuarter(q);
      for (const r of rows.filter((r) => r.at >= q - Q && r.at < q)) D.addDxRow(t, r.at, (await B.rowSpots(r.data)) as never, new Set());
      b.held.set(`dxcc/q/${q}.json`, JSON.stringify(D.dxQuarterToJson(t)));
    }
    storeHours(b, ends.map((e) => hourWith(e, [[c, 1]])));
    return b;
  };

  it("on the clock hour the figures are written before any earlier hour is read, and that run reads none after", async () => {
    const rows = hours(END - 30 * H, END + H);
    const b = await ready([END - H], rows);
    const capture = counting(rows);
    let before = -1;
    const put = b.put;
    b.put = async (k: string, v: string) => { if (k === "dxcc/next.json") before = capture.quarters.length; return put(k, v); };
    const r = await run(END + 7 * 60_000, tiny(), capture, b);
    expect(r.asOf).toBe(END / 1000);
    expect(before).toBe(1);
    expect(capture.quarters).toEqual([END]);
    // The next run goes on with the earlier hours.
    expect((await run(END + 22 * 60_000, tiny(), counting(rows), b)).made).toEqual([END - 2 * H]);
  });

  it("the one earlier hour a chance needs, missed in a short outage, is made before the figures; with more missing than the run can make, the figures go first", async () => {
    const rows = hours(END - 30 * H, END + H);
    const all = heldHours(END).slice(1);
    const one = await ready(all.filter((e) => e !== END - H), rows);
    expect((await run(END + 7 * 60_000, tiny(), fakeBridge(rows), one)).made).toEqual([END, END - H]);
    expect(row(fieldDoc("EN", one), "20m", 291)?.[3]).toBeCloseTo(0.88, 2);
    const two = await ready(all.filter((e) => e !== END - H && e !== END - 2 * H), rows);
    expect((await run(END + 7 * 60_000, tiny(), fakeBridge(rows), two)).made).toEqual([END]);
    expect(row(fieldDoc("EN", two), "20m", 291)?.slice(2, 4)).toEqual([true, null]);
    // Too few of the last 24 for a chance even with it: nothing is made first.
    const few = await ready(D.requiredHours(END).slice(1).filter((e) => e !== END - H), rows);
    expect((await run(END + 7 * 60_000, tiny(), fakeBridge(rows), few)).made).toEqual([END]);
  });

  it("no quarter is spent on an hour the capture cannot make a measure; the days it still holds are made, the oldest first", async () => {
    // The capture starts 6 minutes into the hour ending END + H - 4 days.
    const from = END - 4 * DAY + 6 * 60_000;
    const rows = hours(END - 5 * DAY, END + H).filter((r) => r.at >= from);
    const b = await ready(heldHours(END), rows);
    const capture = counting(rows);
    const made: number[] = [];
    await run(END + 7 * 60_000, tiny(), capture, b); // the hour's figures
    for (let k = 1; k <= 3; k++) made.push(...(await run(END + k * Q + 7 * 60_000, tiny(), capture, b)).made);
    expect(made).toEqual([END + H - 3 * DAY, END + H - 2 * DAY, END - 2 * DAY]);
    expect(Math.min(...capture.quarters)).toBeGreaterThan(END - 3 * DAY);
    // Starting 5 minutes in it can be a measure, and is.
    const b2 = await ready(heldHours(END), rows);
    await run(END + 7 * 60_000, tiny(), fakeBridge(rows), b2);
    const edge = [{ ...captureOf([])[0]!, at: END - 4 * DAY + B.MAX_GAP_MS }, ...rows];
    expect((await run(END + Q + 7 * 60_000, tiny(), fakeBridge(edge), b2)).made).toEqual([END + H - 4 * DAY]);
    expect(D.hourFromJson(JSON.parse(b2.held.get(`dxcc/h/${END + H - 4 * DAY}.json`)!)).measured).toBe(true);
  });

  /** A bucket and capture that stop for good at their `stop`th write or capture read together. */
  const stopping = (b: ReturnType<typeof fakeBucket>, rows: { at: number; data: Uint8Array }[], stop: number) => {
    let n = 0;
    const step = () => { if (n++ >= stop) throw new Error("stopped"); };
    const f = fakeBridge(rows);
    return {
      steps: () => n,
      bucket: { ...b, put: async (k: string, v: string) => (step(), b.put(k, v)), delete: async (k: string | string[]) => (step(), b.delete(k)) },
      capture: { captureList: f.captureList, captureGet: async (at: number) => (step(), f.captureGet(at)) },
    };
  };
  const copy = (b: ReturnType<typeof fakeBucket>) => { const x = fakeBucket(); x.held.clear(); for (const [k, v] of b.held) x.held.set(k, v); return x; };

  it.each([["the hour's figures", 0, false], ["an earlier hour", 1, false], ["a removal", 1, true]] as const)(
    "a run stopped at any step while making %s leaves a state the next runs finish from, to the same figures", async (_, k0, removal) => {
      const rows = hours(END - 27 * H, END + 12 * H);
      const start = await ready(heldHours(END).slice(1).filter((e) => e !== END - 5 * H), rows);
      // The hour before's chances, so this hour is graded.
      start.held.set("dxcc/last.json", JSON.stringify({ v: 1, asOf: (END - H) / 1000, cut: tiny().cut, keys: [c], p: [0.9], b: [0.5] }));
      if (k0) await run(END + 7 * 60_000, tiny(), fakeBridge(rows), start);
      if (removal) start.held.set(WITHHELD_KEY, removalsList(["Q0RD"]));
      const at = (k: number) => END + k * Q + 7 * 60_000;
      const last = removal ? 45 : 5;
      const finish = async (b: ReturnType<typeof fakeBucket>, from: number) => { for (let k = from; k <= last; k++) await run(at(k), tiny(), fakeBridge(rows), b); return stored(b); };
      const served = (b: ReturnType<typeof fakeBucket>) => Object.fromEntries([...b.held].filter(([k]) => k.startsWith("dxcc/next")).sort());
      const done = copy(start), whole = stopping(done, rows, Infinity);
      await run(at(k0), tiny(), whole.capture, whole.bucket as never);
      expect(whole.steps()).toBeGreaterThan(5);
      const want = await finish(copy(start), k0);
      // A removal drops the hour's chances: which later hours are graded depends on when they came back.
      const figures = (s: Record<string, unknown>) => (removal ? Object.fromEntries(Object.entries(s).filter(([k]) => k.startsWith("dxcc/next"))) : s);
      for (let stop = 0; stop < whole.steps(); stop++) {
        const b = copy(start), cut = stopping(b, rows, stop);
        await expect(run(at(k0), tiny(), cut.capture, cut.bucket as never), `step ${stop}`).rejects.toThrow("stopped");
        // The very next run has this hour's figures whole, not the next hour's.
        await run(at(k0 + 1), tiny(), fakeBridge(rows), b);
        expect(served(b), `step ${stop}`).toEqual(served(done));
        expect(figures(await finish(b, k0 + 2)), `step ${stop}`).toEqual(figures(want));
      }
    }, 240_000);

  it("after a removal, runs that are each stopped part-way still get through: the figures dropped once, the quarters tallied kept", async () => {
    const rows = hours(END - 27 * H, END + 12 * H);
    const b = fakeBucket();
    b.held.set(WITHHELD_KEY, removalsList(["Q0RD"]));
    for (let k = 0; k < 4; k++) {
      // Six reads: a quarter and a half.
      let n = 0;
      const f = fakeBridge(rows);
      const capture = { captureList: f.captureList, captureGet: async (at: number) => { if (n++ >= 6) throw new Error("stopped"); return f.captureGet(at); } };
      await run(END + 7 * 60_000, tiny(), capture, b).catch(() => {});
    }
    expect(fieldDoc("EN", b)?.asOf).toBe(END / 1000);
  });

  it("a quarter is deleted only after its hour is on record as held", async () => {
    const rows = hours(END - 30 * H, END + H);
    const b = await ready([END], rows);
    const order: string[] = [];
    const put = b.put, del = b.delete;
    b.held.set(`dxcc/q/${END - 3 * H}.json`, JSON.stringify({ end: END - 3 * H, rows: [], s: [], r: [] }));
    storeHours(b, [hourWith(END - 3 * H, [[c, 1]])]);
    b.put = async (k: string, v: string) => (order.push(k), put(k, v));
    b.delete = async (k: string | string[]) => (order.push(...[k].flat()), del(k));
    await run(END + 22 * 60_000, tiny(), fakeBridge(rows), b);
    expect(order).toContain(`dxcc/q/${END - 3 * H}.json`);
    expect(order.indexOf("dxcc/state.json")).toBeLessThan(order.indexOf(`dxcc/q/${END - 3 * H}.json`));
  });

  it("the sweep keeps the quarters, however old, of an hour still to be made, and the next run makes the hour from them", async () => {
    const rows = hours(END - 30 * H, END + H);
    // Two hours are missing and a run makes one: the other's two quarters, tallied by a run that was stopped, wait.
    const late = END - 4 * H, kept = [late, late - Q];
    const b = await ready(heldHours(END).filter((e) => e !== END - 3 * H && e !== late), rows);
    b.held.set("dxcc/next.json", JSON.stringify({ v: 1, asOf: END / 1000, fields: [] }));
    for (const q of kept) {
      const t = D.newDxQuarter(q);
      for (const r of rows.filter((r) => r.at >= q - Q && r.at < q)) D.addDxRow(t, r.at, (await B.rowSpots(r.data)) as never, new Set());
      b.held.set(`dxcc/q/${q}.json`, JSON.stringify(D.dxQuarterToJson(t)));
    }
    expect((await run(END + Q + 7 * 60_000, tiny(), fakeBridge(rows), b)).made).toEqual([END - 3 * H]);
    for (const q of kept) expect(b.held.has(`dxcc/q/${q}.json`), new Date(q).toISOString()).toBe(true);
    const capture = counting(rows);
    expect((await run(END + 2 * Q + 7 * 60_000, tiny(), capture, b)).made).toContain(late);
    for (const q of kept) expect(capture.quarters).not.toContain(q);
  });
});

describe("the hourly rebuild: earlier hours made in one run of their own, taken in by the quarter's runs", () => {
  const MIN = 60_000;
  type B = ReturnType<typeof fakeBucket>;
  type Rows = { at: number; data: Uint8Array }[];
  const rebuild = (at: number, rows: Rows, b: B) => X.rebuildDxcc(at, { bucket: b, capture: fakeBridge(rows) });
  const stateOf = (b: B) => JSON.parse(b.held.get("dxcc/state.json") ?? '{"hours":[],"known":[]}') as { hours: number[]; known: number[]; rm?: number[] };
  const under = (b: B, prefix: string) => [...b.held.keys()].filter((k) => k.startsWith(prefix)).sort();
  const copy = (b: B) => { const x = fakeBucket(); x.held.clear(); for (const [k, v] of b.held) x.held.set(k, v); return x; };
  /** Heard only by Q0RD, the station the tests remove. */
  const gone = K(JO, "20m", 230);
  /** The figures and records that hold it, whoever reads them; hours the rebuild left are read by no figure until taken in. */
  const holding = (b: B) => [...b.held].filter(([k, v]) =>
    k.startsWith("dxcc/h/") ? D.hourFromJson(JSON.parse(v) as never).n.has(gone)
    : k === "dxcc/state.json" ? stateOf(b).known.filter((_, i) => i % 2 === 0).includes(gone)
    : k === "dxcc/last.json" ? (JSON.parse(v) as { keys: number[] }).keys.includes(gone)
    : k === "dxcc/next/JO.json" ? !!row(JSON.parse(v) as FieldDoc, "20m", 230)
    : false).map(([k]) => k);
  /** A bucket that awaits `then` once, just before its `n`th call, or before that and every later one; `calls` counts them. */
  const pausing = (b: B, n: number, then: () => Promise<unknown>, onward = false) => {
    let i = 0;
    const step = async () => { const k = i++; if (k === n || (onward && k > n)) await then(); };
    return {
      calls: () => i,
      bucket: {
        ...b,
        get: async (k: string) => (await step(), b.get(k)),
        put: async (k: string, v: string) => (await step(), b.put(k, v)),
        delete: async (k: string | string[]) => (await step(), b.delete(k)),
        list: async (o: { prefix: string; limit: number }) => (await step(), b.list(o)),
      } as B,
    };
  };

  it("after a removal and from a cold start the chances come with the next clock hour, where the quarter's runs alone take RUNS_TO_NEXT", async () => {
    const rows = hours(END - 30 * H, END + 2 * H);
    for (const removal of [true, false]) {
      const b = fakeBucket();
      if (removal) {
        storeHours(b, heldHours(END).map((e) => hourWith(e, [[K(EN, "20m", 291), 1], [gone, 1]])));
        b.held.set(WITHHELD_KEY, removalsList(["Q0RD"]));
      }
      await run(END + 7 * MIN, tiny(), fakeBridge(rows), b);
      expect(row(fieldDoc("EN", b), "20m", 291)?.slice(2, 4)).toEqual([true, null]);
      await rebuild(END + 12 * MIN, rows, b);
      for (const k of [1, 2, 3]) await run(END + k * Q + 7 * MIN, tiny(), fakeBridge(rows), b);
      const capture = counting(rows);
      await run(END + H + 7 * MIN, tiny(), capture, b);
      expect(capture.quarters).toEqual([END + H]);
      expect(row(fieldDoc("EN", b), "20m", 291)?.[3]).toBeCloseTo(0.88, 2);
      expect(holding(b).length > 0).toBe(!removal);
    }
  });

  it("makes the hours the next clock hour's figures read, those a chance needs first, to the same counts as the quarter's runs, and each once", async () => {
    const rows = hours(END - 3 * DAY, END + 2 * H);
    const b = fakeBucket();
    await run(END + 7 * MIN, tiny(), fakeBridge(rows), b);
    const { made } = await rebuild(END + 12 * MIN, rows, b);
    expect(made.slice(0, 4)).toEqual([END - H, END - 21 * H, END - 22 * H, END - 23 * H]);
    // The last day, and the hours ending one and two hours after END on the earlier days the capture holds.
    const want = [...Array.from({ length: 23 }, (_, k) => END - (k + 1) * H), END + H - 2 * DAY, END + 2 * H - 2 * DAY, END + 2 * H - 3 * DAY, END + H - 3 * DAY];
    expect([...made].sort()).toEqual(want.sort());
    // Not again while they wait to be taken in.
    expect((await rebuild(END + H + 12 * MIN, rows, b)).made).not.toContain(END - H);
    expect((await run(END + Q + 7 * MIN, tiny(), fakeBridge(rows), b)).made).toEqual(expect.arrayContaining(made));
    expect(under(b, "dxcc/b/")).toEqual([]);
    const alone = fakeBucket();
    for (let k = 0; k < 24; k++) await run(END + k * Q + 7 * MIN, tiny(), fakeBridge(rows), alone);
    const both = under(alone, "dxcc/h/").filter((k) => b.held.has(k));
    expect(both.length).toBeGreaterThan(15);
    for (const k of both) expect(b.held.get(k), k).toBe(alone.held.get(k));
  });

  it("from a cold start days counts every earlier day the capture holds, 6 at the first clock hour after the rebuild and 7 at the next", async () => {
    const all = hours(END - 8 * DAY, END + 3 * H);
    const at = (t: number) => all.filter((r) => r.at >= t - 7 * DAY && r.at < t); // the capture holds 7 days
    const b = fakeBucket();
    for (const h of [0, 1, 2]) {
      for (let k = 0; k < 4; k++) {
        const t = END + h * H + k * Q + 7 * MIN;
        await run(t, tiny(), fakeBridge(at(t)), b);
        if (k === 0) {
          expect(row(fieldDoc("EN", b), "20m", 291)?.[5]).toBe([0, 6, 7][h]);
          await rebuild(t + 5 * MIN, at(t + 5 * MIN), b);
        }
      }
    }
  }, 30_000);

  it("with nothing to rebuild it reads no capture row and writes nothing, and leaves alone what the capture no longer holds", async () => {
    const rows = hours(END - 2 * H, END);
    const b = fakeBucket();
    storeHours(b, heldHours(END).map((e) => hourWith(e, [[K(EN, "20m", 291), 1]])));
    const before = new Map(b.held), capture = fakeBridge(rows);
    expect((await X.rebuildDxcc(END + 12 * MIN, { bucket: b, capture })).made).toEqual([]);
    expect(capture.got).toEqual([]);
    expect(b.held).toEqual(before);
  });

  it("an hour it made before a station was removed is never taken in, and goes; one made under the list, or a longer one, is", async () => {
    const rows = hours(END - 6 * H, END + H);
    const b = fakeBucket();
    await run(END + 7 * MIN, tiny(), fakeBridge(rows), b);
    await rebuild(END + 12 * MIN, rows, b);
    expect(under(b, "dxcc/b/")).toHaveLength(5);
    const late = new Map([...b.held].filter(([k]) => k.startsWith("dxcc/b/")));
    b.held.set(WITHHELD_KEY, removalsList(["Q0RD"]));
    await run(END + Q + 7 * MIN, tiny(), fakeBridge(rows), b);
    expect(holding(b)).toEqual([]);
    expect(under(b, "dxcc/b/")).toEqual([]);
    expect(stateOf(b).hours).toEqual([END]); // the hour itself, made again
    // Written after the figures were dropped, as by a rebuild still running: the same.
    for (const [k, v] of late) b.held.set(k, v);
    await run(END + 2 * Q + 7 * MIN, tiny(), fakeBridge(rows), b);
    expect(holding(b)).toEqual([]);
    b.held.set(WITHHELD_KEY, removalsList(["Q0RD", "Q0ZZ"]));
    await rebuild(END + H + 12 * MIN, rows, b);
    const left = under(b, "dxcc/b/").map((k) => Number(/\d+/.exec(k)![0]));
    expect(left.length).toBeGreaterThan(3);
    b.held.set(WITHHELD_KEY, removalsList(["Q0RD"]));
    await run(END + H + Q + 7 * MIN, tiny(), fakeBridge(rows), b);
    expect(stateOf(b).hours).toEqual(expect.arrayContaining(left));
    expect(holding(b)).toEqual([]);
  });

  it("a rebuild that comes first after a removal holds none of the hours made before it, and reads the list or writes nothing", async () => {
    const rows = hours(END - 6 * H, END + H);
    const b = fakeBucket();
    for (let k = 0; k < 4; k++) await run(END + k * Q + 7 * MIN, tiny(), fakeBridge(rows), b);
    expect(stateOf(b).hours).toContain(END - H);
    b.held.delete(WITHHELD_KEY);
    const before = new Map(b.held);
    await expect(rebuild(END + 12 * MIN, rows, b)).rejects.toThrow(/removals/);
    expect(b.held).toEqual(before);
    b.held.set(WITHHELD_KEY, removalsList(["Q0RD"]));
    const { made } = await rebuild(END + 12 * MIN, rows, b);
    expect(made).toContain(END - H);
    // Nor those another rebuild made before a removal, still waiting: made again at once.
    b.held.set(WITHHELD_KEY, removalsList(["Q0RD", "Q0ZZ"]));
    expect((await rebuild(END + 12 * MIN, rows, b)).made).toEqual(made);
    await run(END + H + 7 * MIN, tiny(), fakeBridge(rows), b);
    expect(stateOf(b).hours.length).toBeGreaterThanOrEqual(6);
    expect(holding(b)).toEqual([]);
  });

  it("a removal undone makes nothing again; undone, a run killed at any step, and removed again, the station is in no figure", async () => {
    const rows = hours(END - 6 * H, END + 4 * H);
    const start = fakeBucket();
    start.held.set(WITHHELD_KEY, removalsList(["Q0RD"]));
    await run(END + 7 * MIN, tiny(), fakeBridge(rows), start);
    await rebuild(END + 12 * MIN, rows, start);
    await run(END + Q + 7 * MIN, tiny(), fakeBridge(rows), start);
    const before = stateOf(start).hours;
    start.held.set(WITHHELD_KEY, removalsList([]));
    // Undone: every hour stays held, and neither job makes one again.
    const undone = pausing(copy(start), -1, async () => {});
    expect((await rebuild(END + 12 * MIN, rows, undone.bucket)).made).toEqual([]);
    const asked = undone.calls();
    const r = await run(END + 2 * Q + 7 * MIN, tiny(), fakeBridge(rows), undone.bucket);
    expect(r.quarters).toBe(1);
    expect(r.made).toEqual([]);
    expect(stateOf(undone.bucket).hours).toEqual(before);
    for (let n = 0; n < undone.calls() - asked; n++) {
      const b = copy(start), p = pausing(b, n, async () => { throw new Error("killed"); }, true);
      await expect(run(END + 2 * Q + 7 * MIN, tiny(), fakeBridge(rows), p.bucket)).rejects.toThrow("killed");
      b.held.set(WITHHELD_KEY, removalsList(["Q0RD"]));
      for (let k = 3; k <= 8; k++) {
        await run(END + k * Q + 7 * MIN, tiny(), fakeBridge(rows), b);
        sound(b, true, `step ${n}, run ${k}`);
        if (k === 4) await rebuild(END + H + 12 * MIN, rows, b);
      }
    }
  }, 60_000);

  it("a rebuild killed at any step leaves the hours it finished, and the next makes only the rest", async () => {
    const rows = hours(END - 6 * H, END + H);
    const start = fakeBucket();
    await run(END + 7 * MIN, tiny(), fakeBridge(rows), start);
    const whole = copy(start);
    const all = (await rebuild(END + 12 * MIN, rows, whole)).made;
    expect(all).toHaveLength(5);
    const reads = fakeBridge(rows);
    await X.rebuildDxcc(END + 12 * MIN, { bucket: copy(start), capture: reads });
    for (let stop = 0; stop < reads.got.length; stop += 3) {
      const b = copy(start), f = fakeBridge(rows);
      let n = 0;
      const capture = { captureList: f.captureList, captureGet: async (at: number) => { if (n++ >= stop) throw new Error("killed"); return f.captureGet(at); } };
      await expect(X.rebuildDxcc(END + 12 * MIN, { bucket: b, capture })).rejects.toThrow("killed");
      const done = Math.floor(stop / (reads.got.length / 5));
      expect(under(b, "dxcc/b/"), `read ${stop}`).toHaveLength(done);
      expect((await rebuild(END + 12 * MIN, rows, b)).made, `read ${stop}`).toEqual(all.slice(done));
      expect(b.held).toEqual(whole.held);
    }
  });

  /**
   * Both jobs at once, the one held at each of its calls on the bucket while the other runs whole:
   * what must be true after, and, two hours on, the same figures as when they never met.
   */
  const rows6 = () => hours(END - 6 * H, END + 4 * H);
  const settle = async (b: B, rows: Rows) => {
    for (let k = 2; k <= 8; k++) {
      await run(END + k * Q + 7 * MIN, tiny(), fakeBridge(rows), b);
      if (k === 4) await rebuild(END + H + 12 * MIN, rows, b);
    }
  };
  const sound = (b: B, removed: boolean, at: string) => {
    if (removed) expect(holding(b), at).toEqual([]);
    const s = stateOf(b), known = new Set(s.known.filter((_, i) => i % 2 === 0));
    for (const e of s.hours) {
      const h = b.held.get(`dxcc/h/${e}.json`);
      expect(h, `${at}: hour ${e} on record and not stored`).toBeDefined();
      for (const k of D.hourFromJson(JSON.parse(h!)).n.keys()) expect(known.has(k), at).toBe(true);
    }
  };
  const served = (b: B) => Object.fromEntries([...b.held].filter(([k]) => k.startsWith("dxcc/next") || k.startsWith("dxcc/h/")).sort());

  it.each([[false], [true]])("the quarter's run whole inside the rebuild, at each of its steps (a station removed between them: %s)", async (removal) => {
    const rows = rows6();
    const start = fakeBucket();
    await run(END + 7 * MIN, tiny(), fakeBridge(rows), start);
    const remove = (b: B) => { if (removal) b.held.set(WITHHELD_KEY, removalsList(["Q0RD"])); };
    const apart = copy(start);
    await rebuild(END + 12 * MIN, rows, apart);
    remove(apart);
    await run(END + Q + 7 * MIN, tiny(), fakeBridge(rows), apart);
    await settle(apart, rows);
    const alone = pausing(copy(start), -1, async () => {});
    await rebuild(END + 12 * MIN, rows, alone.bucket);
    expect(alone.calls()).toBeGreaterThan(7);
    for (let n = 0; n < alone.calls(); n++) {
      const b = copy(start);
      const p = pausing(b, n, async () => {
        remove(b);
        await run(END + Q + 7 * MIN, tiny(), fakeBridge(rows), b);
        sound(b, removal, `step ${n}, inside`);
      });
      await rebuild(END + 12 * MIN, rows, p.bucket);
      sound(b, removal, `step ${n}, after`);
      const before = new Map([...b.held].filter(([k]) => k.startsWith("dxcc/h/")));
      const r = await run(END + 2 * Q + 7 * MIN, tiny(), fakeBridge(rows), b);
      for (const e of r.made) expect(before.has(`dxcc/h/${e}.json`), `step ${n}: an hour made twice`).toBe(false);
      sound(b, removal, `step ${n}, the next run`);
      await settle(b, rows);
      sound(b, removal, `step ${n}, settled`);
      expect(served(b), `step ${n}`).toEqual(served(apart));
    }
  }, 120_000);

  it.each([[false, "a station already removed"], [true, "a station removed at that step"]])("the rebuild whole inside the quarter's run, at each of its steps (%s: %s)", async (during) => {
    const rows = rows6();
    const start = fakeBucket();
    await run(END + 7 * MIN, tiny(), fakeBridge(rows), start);
    await rebuild(END + 12 * MIN, rows, start); // made while the station counted, and not yet taken in
    if (!during) start.held.set(WITHHELD_KEY, removalsList(["Q0RD"]));
    let want: Record<string, string> | undefined;
    const alone = pausing(copy(start), -1, async () => {});
    await run(END + Q + 7 * MIN, tiny(), fakeBridge(rows), alone.bucket);
    expect(alone.calls()).toBeGreaterThan(10);
    for (let n = 0; n < alone.calls(); n++) {
      const b = copy(start);
      const p = pausing(b, n, async () => {
        b.held.set(WITHHELD_KEY, removalsList(["Q0RD"]));
        await rebuild(END + 12 * MIN, rows, b);
      });
      await run(END + Q + 7 * MIN, tiny(), fakeBridge(rows), p.bucket);
      // A run that read the list before the removal counts the station until the next run, as ever.
      if (!during) sound(b, true, `step ${n}, after`);
      await run(END + 2 * Q + 7 * MIN, tiny(), fakeBridge(rows), b);
      sound(b, true, `step ${n}, the next run`);
      await settle(b, rows);
      sound(b, true, `step ${n}, settled`);
      want ??= served(b);
      expect(served(b), `step ${n}`).toEqual(want);
    }
  }, 120_000);

  it("a quarter's run killed at any step while it takes the hours in takes them in again, and loses none", async () => {
    const rows = rows6();
    const start = fakeBucket();
    await run(END + 7 * MIN, tiny(), fakeBridge(rows), start);
    const { made } = await rebuild(END + 12 * MIN, rows, start);
    const whole = pausing(copy(start), -1, async () => {});
    await run(END + Q + 7 * MIN, tiny(), fakeBridge(rows), whole.bucket);
    for (let n = 0; n < whole.calls(); n++) {
      const b = copy(start);
      const p = pausing(b, n, async () => { throw new Error("killed"); }, true);
      await expect(run(END + Q + 7 * MIN, tiny(), fakeBridge(rows), p.bucket)).rejects.toThrow("killed");
      const capture = counting(rows);
      await run(END + 2 * Q + 7 * MIN, tiny(), capture, b);
      expect(stateOf(b).hours, `step ${n}`).toEqual(expect.arrayContaining(made));
      for (const e of made) for (let k = 0; k < 4; k++) expect(capture.quarters, `step ${n}`).not.toContain(e - k * Q);
      expect(under(b, "dxcc/b/"), `step ${n}`).toEqual([]);
      sound(b, false, `step ${n}`);
    }
  }, 60_000);
});

describe("the model: the server's numbers are the fitted model's", () => {
  it("every input is what the study defines, read from hours up to the one ending at asOf only", async () => {
    // EN 20m 291 is the cell; FN and DN are neighbours; JO is not.
    const c = K(EN, "20m", 291);
    const hs: Hour[] = [];
    for (const e of heldHours(END)) {
      const ago = (END - e) / H;
      const n: [number, number][] = [];
      if (ago === 0) n.push([c, 3], [K(FN, "20m", 291), 2], [B.fieldIndex("DN") * 16384 + band("20m") * 1024 + 291, 1], [K(JO, "20m", 291), 7], [K(EN, "40m", 291), 4]);
      if (ago === 1) n.push([c, 1]);
      if (ago === 2) n.push([c, 2]);
      if (ago === 22) n.push([c, 5]);
      if (ago === 23) n.push([c, 6], [K(FN, "20m", 291), 1]);
      if (ago === 24) n.push([c, 7]);
      if (ago >= 3 && ago <= 12) n.push([K(JO, "15m", 291), 1]); // 291 heard anywhere in 10 more hours, on 15m
      hs.push(hourWith(e, n));
    }
    // Day k = 2 (the hour after END, two days back) heard nothing; k = 3 heard it; k = 4 has a hole.
    hs.push(hourWith(END + H - 2 * DAY, []), hourWith(END + H - 3 * DAY, [[c, 1]]), hourWith(END + H - 4 * DAY, [], false));
    const keys = [c, K(FN, "20m", 291), B.fieldIndex("DN") * 16384 + band("20m") * 1024 + 291, K(JO, "20m", 291), K(EN, "40m", 291), K(JO, "15m", 291)].sort((a, b) => a - b);
    const t = await D.buildTable(keys, async (e) => hs.find((h) => h.end === e), END, { fields: null });
    const i = [...t.rows].indexOf(keys.indexOf(c));
    const x = Object.fromEntries(D.INPUTS.map((n, j) => [n, t.X[i * D.INPUTS.length + j]]));
    expect(x).toEqual({
      n1: 3, n2: 1, n3: 2, yd: 6, ydp: 7, ydn: 5, tr: 2,
      g1: 3 + 2 + 1 + 7, gyd: 6 + 1, gtr: 3 + 2 + 1 + 7 - 1,
      ga1: 3 + 2 + 1 + 7 + 4, gayd: 6 + 1,
      r1: 1, band: band("20m"), hod: 12,
      share: 2 / 3, nd: 3,
      nb1: 2 + 1, nbyd: 1, nbshare: 1 / 3,
      fa1: 3 + 4, fashare: 2 / 3,
      ga24: 15 / 24, gb24: 5 / 24,
    });
  });

  it("the trees load as the file's text, as the Worker gets them, and parse to the model", () => {
    expect(typeof modelText).toBe("string");
    expect(modelText).toBe(readFileSync("src/dxcc-model.json", "utf8"));
  });

  it("the server's trees give LightGBM's own chances", () => {
    const m = realModel;
    expect(m.features).toEqual([...D.INPUTS]);
    expect(golden.rows.length).toBeGreaterThan(20);
    for (const g of golden.rows) expect(B.chance(m, g.x)).toBeCloseTo(g.p, 6);
  });

  it("the shipped model says what it counted and where it was tested", () => {
    const m = realModel;
    expect(m.modes).toEqual(["FT8", "FT4"]);
    expect(Date.parse(m.cut)).toBeGreaterThan(0);
    expect(m.fields === null || m.fields.every((f) => B.FIELD_CODE.test(f))).toBe(true);
    expect(m.baseline.coef).toHaveLength(3);
  });

  it("a model whose input list differs from the code's makes the run throw", async () => {
    await expect(run(END + 7 * 60_000, tiny({ features: [...D.INPUTS].reverse() }))).rejects.toThrow(/features/);
  });

  it("a field outside the model's tested fields gets heard, usual and days, and a null next", async () => {
    storeHours(bucket, heldHours(END).slice(1).map((e) => hourWith(e, [[K(EN, "20m", 291), 1], [K(JO, "20m", 230), 1]])));
    await run(END + 7 * 60_000, tiny({ fields: ["JO"] }));
    expect(row(fieldDoc("EN"), "20m", 291)).toEqual(["20m", 291, true, null, 1, 1]);
    expect(row(fieldDoc("JO"), "20m", 230)?.[3]).toBeCloseTo(0.88, 2);
  });
});

describe("GET /v0/dxcc/next: by chance only; no station, no count, no rarity, no contact", () => {
  /** A stored hour of figures for EN, as the hourly step writes them. */
  const store = (rows: FieldDoc["rows"], asOf = END / 1000, o: Partial<FieldDoc> = {}) => {
    const doc: FieldDoc = { v: 1, asOf, measured: true, cut: "2026-12-10T00:00:00Z", modes: ["FT8", "FT4"], nextWhy: null, rows, ...o };
    bucket.held.set("dxcc/next/EN.json", JSON.stringify(doc));
    bucket.held.set("dxcc/next.json", JSON.stringify({ v: 1, asOf, measured: true, cut: doc.cut, modes: doc.modes, nextWhy: null, fields: ["EN"] }));
  };
  beforeEach(() => {
    vi.useFakeTimers({ now: END + 9 * 60_000, toFake: ["Date"] });
    return () => vi.useRealTimers();
  });
  type Reply = { entities: { id: number; name: string | null; bands: { band: string; next: number | null; heard: boolean | null }[] }[] } & Record<string, unknown>;
  const body = async (q: string) => (await (await get(q)).json()) as Reply;

  it("is a public GET, in api-changes.json with a surface hash", () => {
    expect(PUBLIC["/v0/dxcc/next"]).toBe("GET");
    const changes = JSON.parse(readFileSync("api-changes.json", "utf8")) as { entries: { applies: string[]; surface: string | null; title: string }[] };
    const e = changes.entries.find((x) => x.applies.includes("GET /v0/dxcc/next"));
    expect(e?.surface).toMatch(/^sha256:/);
    expect(e?.title).not.toMatch(/DRAFT/);
  });

  it("orders entities by their highest next, an entity with none after, ties by id; bands in wavelength order", async () => {
    store([
      ["20m", 230, true, 0.4, 1, 3], ["40m", 230, false, 0.9, 2, 3],
      ["20m", 291, true, 0.9, 3, 3], ["10m", 291, false, 0.1, 0, 3],
      ["20m", 100, true, null, 1, 3],
      ["15m", 5, false, 0.7, 0, 3],
    ]);
    const r = await body("?field=EN");
    expect(r.entities.map((e) => e.id)).toEqual([230, 291, 5, 100]);
    expect(r.entities[0]!.bands.map((b) => b.band)).toEqual(["40m", "20m"]);
    expect(r.entities[1]!.bands.map((b) => b.band)).toEqual(["20m", "10m"]);
  });

  it("with band given, lists only that band, ordered by its next", async () => {
    store([["20m", 230, true, 0.4, 1, 3], ["40m", 230, false, 0.9, 2, 3], ["20m", 291, true, 0.9, 3, 3]]);
    const r = await body("?field=EN&band=20m");
    expect(r.band).toBe("20m");
    expect(r.entities.map((e) => [e.id, e.bands.map((b) => b.band)])).toEqual([[291, ["20m"]], [230, ["20m"]]]);
  });

  it("lists a band if and only if it was heard or its next is at least the floor; an entity with no band listed is absent", async () => {
    storeHours(bucket, heldHours(END).slice(1).map((e) => hourWith(e, [[K(EN, "15m", 5), 1]])));
    await run(END + 7 * 60_000, tiny({ trees: [{ f: [D.INPUTS.indexOf("n1")], t: [0.5], l: [~0], r: [~1], v: [-3.5, 2] }] }));
    const doc = fieldDoc("EN")!;
    // 15m 5: not heard this hour, heard the hour before, chance 0.03 (< 0.05): absent.
    expect(row(doc, "15m", 5)).toBeUndefined();
    expect(row(doc, "20m", 291)?.[2]).toBe(true);
    expect(D.NEXT_FLOOR).toBe(0.05);
    const r = await body("?field=EN");
    expect(r.floor).toBe(0.05);
    expect(r.entities.some((e) => e.id === 5)).toBe(false);
  });

  it("names each entity from the ADIF enumeration, null for a number it lacks", async () => {
    store([["20m", 291, true, 0.9, 3, 3], ["20m", 1000, true, 0.5, 3, 3]]);
    const r = await body("?field=EN");
    expect(r.entities.find((e) => e.id === 291)?.name).toBe("UNITED STATES OF AMERICA");
    expect(r.entities.find((e) => e.id === 1000)?.name).toBeNull();
  });

  it("the entity names are the ADIF 3.1.8 enumeration, with its source, deleted flags and the credit note", () => {
    expect(entities.source).toMatch(/ADIF Specification 3\.1\.8/);
    expect(entities.source).toMatch(/adif\.org/);
    expect(entities.read).toBe("2026-12-15");
    expect(entities.entities.length).toBe(402);
    expect(entities.entities.filter((e) => e[2] === true).length).toBe(62);
    expect(entities.entities.find((e) => e[0] === 1)).toEqual([1, "CANADA", false]);
    expect(D.NAMES_CREDIT).toBe(
      "DXCC entity codes and names from the ADIF Specification 3.1.8 (adif.org), DXCC Entity Code Enumeration. DXCC is a programme of the American Radio Relay League (ARRL); the DXCC List is ARRL's.",
    );
  });

  it("says which modes were counted, gives attribution exactly and no credit key", async () => {
    store([["20m", 291, true, 0.9, 3, 3]]);
    const r = await body("?field=EN");
    expect(r.modes).toEqual(["FT8", "FT4"]);
    expect(r.attribution).toBe(ATTRIBUTION);
    expect(r).not.toHaveProperty("credit");
    expect(valid(schema, r)).toBe(true);
  });

  it("the example matches the schema, and the schema refuses a count, a callsign and any extra key", () => {
    expect(valid(schema, example)).toBe(true);
    const e0 = (example as Reply).entities[0]!;
    const withBand = (extra: object) => ({ ...example, entities: [{ ...e0, bands: [{ ...e0.bands[0], ...extra }] }] });
    expect(valid(schema, withBand({ senders: 2 }))).toBe(false);
    expect(valid(schema, withBand({ count: 2 }))).toBe(false);
    expect(valid(schema, { ...example, entities: [{ ...e0, call: "Q0TEST" }] })).toBe(false);
    expect(valid(schema, { ...example, stations: 3 })).toBe(false);
    expect(valid(schema, { ...example, entities: [{ ...e0, id: 0 }] })).toBe(false);
  });

  it("no key or description in the schema, and no string in the example, says rare, wanted, needed, work or QSO", () => {
    const words = /\b(rare|rarity|wanted|needed|work|workable|worked|working|QSO)\b/i;
    const strings: string[] = [];
    const walk = (v: unknown) => {
      if (typeof v === "string") strings.push(v);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) (strings.push(k), walk(x));
    };
    walk(schema);
    walk(example);
    for (const s of strings) expect(s).not.toMatch(words);
  });

  // As strict as GET /v0/reach (owner, 2026-12-15): ASCII letters only, either case, answered in capitals;
  // band exactly as listed; nothing else read, nothing read twice.
  it.each([["EN", "EN"], ["en", "EN"], ["eN", "EN"]])("takes field=%s and answers for %s", async (q, want) => {
    store([["20m", 291, true, 0.9, 3, 3]]);
    expect((await body(`?field=${q}&band=20m`)).field).toBe(want);
  });

  it.each(["", "?field=", "?field=ZZ", "?field=EN52", "?field=E", "?field=S1", "?field=%20EN", "?field=EN%20", "?field=%C4%B1O", "?field=%C4%B1o"])("refuses %s with 400 and the field why, keeping nothing", async (q) => {
    store([["20m", 291, true, 0.9, 3, 3]]);
    cache.held.clear();
    const r = await get(q);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { why: string }).why).toBe(X.TEXT.field);
    expect(cache.held.size).toBe(0);
  });

  it.each(["?field=EN&band=20M", "?field=EN&band=2m", "?field=EN&band=x", "?field=EN&band=", "?field=EN&band=%2020m"])("refuses %s with 400 and the list of bands", async (q) => {
    store([["20m", 291, true, 0.9, 3, 3]]);
    const r = await get(q);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { why: string }).why).toBe(`band: must be one of ${B.NOW_BANDS.join(", ")}`);
  });

  it.each(["call=Q0TEST", "callsign=Q0TEST", "x=1", "square=EN52", "field=JO", "band=40m", "Field=EN", "offset=3"])("refuses any other or repeated parameter (%s) with 400", async (extra) => {
    store([["20m", 291, true, 0.9, 3, 3]]);
    cache.held.clear();
    const r = await get(`?field=EN&band=20m&${extra}`);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { why: string }).why).toBe("only field and band are read, each once");
    expect(cache.held.size).toBe(0);
  });

  it("refuses a repeated field with no band", async () => {
    expect((await get("?field=EN&field=EN")).status).toBe(400);
  });

  it("is kept at the edge until the next figures are due", async () => {
    store([["20m", 291, true, 0.9, 3, 3]]);
    const r = await get("?field=EN");
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    const age = Number(/public, max-age=(\d+)/.exec(r.headers.get("cache-control") ?? "")?.[1]);
    // asOf END, now END + 9 min: due at END + 60 min, plus 9 minutes.
    expect(age).toBe(60 * 60);
    const reads = bucket.reads.length;
    expect((await get("?field=en")).status).toBe(200);
    expect(bucket.reads.length).toBe(reads);
  });

  it("a field with nothing heard in the hours held gets an empty list", async () => {
    store([["20m", 291, true, 0.9, 3, 3]]);
    const r = await body("?field=JO");
    expect(r.entities).toEqual([]);
    expect(r.field).toBe("JO");
  });

  it("503 with no-store when there are no figures, when they are over 75 minutes old, and when a field's figures are older than the hour's", async () => {
    const refused = async (why: RegExp) => {
      const r = await get("?field=EN");
      expect(r.status).toBe(503);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(((await r.json()) as { why: string }).why).toMatch(why);
    };
    await refused(/no/);
    store([["20m", 291, true, 0.9, 3, 3]], END / 1000 - 3600);
    vi.setSystemTime(END + 16 * 60_000); // asOf END - 1 h: 76 minutes old
    await refused(/out of date/);
    store([["20m", 291, true, 0.9, 3, 3]]);
    bucket.held.set("dxcc/next.json", JSON.stringify({ ...JSON.parse(bucket.held.get("dxcc/next.json")!), asOf: END / 1000 + 3600 }));
    vi.setSystemTime(END + H + 9 * 60_000);
    await refused(/.+/);
  });
});

describe("the live grade, stored privately; next withheld by itself when the stored edge is at or under zero", () => {
  const c = K(EN, "20m", 291);
  const gradeOf = (day: string) => JSON.parse(bucket.held.get(`dxcc/grade/${day}.json`) ?? "null");

  it("the last hour's stored chances and this hour's tally give the stored sums; graded once; an unmeasured hour is not graded", async () => {
    bucket.held.set("dxcc/last.json", JSON.stringify({ v: 1, asOf: (END - H) / 1000, cut: tiny().cut, keys: [c, K(EN, "40m", 291)], p: [0.9, 0.2], b: [0.6, 0.5] }));
    await run(END + 7 * 60_000);
    const g = gradeOf("2026-12-10").cuts[tiny().cut];
    // Both heard in the hour ending END.
    expect(g.cells).toBe(2);
    expect(g.heard).toBe(2);
    expect(g.model).toBeCloseTo(0.1 ** 2 + 0.8 ** 2, 9);
    expect(g.base).toBeCloseTo(0.4 ** 2 + 0.5 ** 2, 9);
    expect(g.hours).toEqual([END / 1000]);
    // The hourly step again for the same hour: nothing counted twice.
    bucket.held.delete("dxcc/next.json");
    bucket.held.set("dxcc/last.json", JSON.stringify({ v: 1, asOf: (END - H) / 1000, cut: tiny().cut, keys: [c], p: [0.9], b: [0.6] }));
    await run(END + 22 * 60_000);
    expect(gradeOf("2026-12-10").cuts[tiny().cut].cells).toBe(2);
    // An unmeasured hour.
    const b = fakeBucket();
    b.held.set("dxcc/last.json", JSON.stringify({ v: 1, asOf: (END - H) / 1000, cut: tiny().cut, keys: [c], p: [0.9], b: [0.6] }));
    await run(END + 7 * 60_000, tiny(), fakeBridge(captureOf(hourSpots()).filter((r) => r.at < END - 2 * Q)), b);
    expect(b.held.has("dxcc/grade/2026-12-10.json")).toBe(false);
  });

  it("withholds every next, saying why, when the trailing 7 days' stored edge is at or under zero, and gives it when above", async () => {
    storeHours(bucket, heldHours(END).slice(1).map((e) => hourWith(e, [[c, 1]])));
    const sums = (model: number, base: number) => JSON.stringify({ v: 1, cuts: { [tiny().cut]: { hours: [1], cells: 100, heard: 10, model, base, bins: [] } } });
    bucket.held.set("dxcc/grade/2026-12-08.json", sums(5, 5));
    await run(END + 7 * 60_000);
    let doc = fieldDoc("EN")!;
    expect(row(doc, "20m", 291)?.[3]).toBeNull();
    expect(row(doc, "20m", 291)?.[2]).toBe(true);
    expect(doc.nextWhy).toBe("withheld by the server: over the last 7 days the forecast did no better than the simple forecast it is checked against.");
    bucket.held.set("dxcc/grade/2026-12-08.json", sums(4, 5));
    bucket.held.delete("dxcc/next.json");
    await run(END + 22 * 60_000);
    doc = fieldDoc("EN")!;
    expect(row(doc, "20m", 291)?.[3]).toBeCloseTo(0.88, 2);
    expect(doc.nextWhy).toBeNull();
    // A grade of another model's cut does not count.
    bucket.held.set("dxcc/grade/2026-12-08.json", JSON.stringify({ v: 1, cuts: { "2020-01-01T00:00:00Z": { hours: [1], cells: 100, heard: 10, model: 9, base: 5, bins: [] } } }));
    bucket.held.delete("dxcc/next.json");
    await run(END + 37 * 60_000);
    expect(fieldDoc("EN")!.nextWhy).toBeNull();
  });

  it("no route serves the grade", async () => {
    for (const p of ["/v0/dxcc/check", "/v0/dxcc/grade"]) expect(PUBLIC[p]).toBeUndefined();
  });
});

describe("kept as issued (decision 203)", () => {
  it("each hour's figures are kept as one file: the index, then each field's document in the index's order, each line the exact text stored", async () => {
    vi.useFakeTimers({ now: END + 7 * 60_000, toFake: ["Date"] });
    try {
      await run(END + 7 * 60_000);
      const issued = [...bucket.held.keys()].filter((k) => k.startsWith("issued/v1/dxcc-next/"));
      expect(issued).toEqual([`issued/v1/dxcc-next/2026-12-10/${END / 1000}.jsonl.gz`]);
      const lines = gunzipSync(bucket.held.get(issued[0]!) as unknown as Uint8Array).toString("utf8").split("\n");
      expect(lines.pop()).toBe("");
      const index = JSON.parse(lines[0]!) as { fields: string[] };
      expect(lines[0]).toBe(bucket.held.get("dxcc/next.json"));
      expect(index.fields.length).toBeGreaterThan(0);
      expect(lines.slice(1)).toEqual(index.fields.map((f) => bucket.held.get(`dxcc/next/${f}.json`)));
      // Every reply is dxccReply of a line: the route serves what was kept.
      const doc = JSON.parse(lines[1 + index.fields.indexOf("EN")]!) as FieldDoc;
      expect(await (await get("?field=EN&band=20m")).text()).toBe(JSON.stringify(X.dxccReply(doc, "EN", "20m")));
    } finally {
      vi.useRealTimers();
    }
  });

  it("a run at :22 that gives no figures keeps nothing", async () => {
    await run(END + 7 * 60_000);
    const before = [...bucket.held.keys()].filter((k) => k.startsWith("issued/")).length;
    await run(END + 22 * 60_000);
    expect([...bucket.held.keys()].filter((k) => k.startsWith("issued/")).length).toBe(before);
  });
});

describe("R2's internal error (10001)", () => {
  it("on every put once, in the run and the rebuild: each is put again a second later, and the bucket ends as with no error", async () => {
    const { refuseFirstPuts, throughRetries } = await import("./r2-flaky");
    vi.useFakeTimers({ now: END + 7 * 60_000, toFake: ["Date", "setTimeout"] });
    try {
      const clean = fakeBucket();
      await run(END + 7 * 60_000, tiny(), bridge, clean);
      await X.rebuildDxcc(END + 12 * 60_000, { bucket: clean, capture: bridge });
      const { tries, refused } = refuseFirstPuts(bucket);
      await throughRetries(run(END + 7 * 60_000));
      await throughRetries(X.rebuildDxcc(END + 12 * 60_000, { bucket, capture: bridge }));
      expect(refused.size).toBeGreaterThan(3);
      for (const k of refused) expect(tries.filter((t) => t === k).length, k).toBeGreaterThanOrEqual(2);
      expect([...bucket.held].sort()).toEqual([...clean.held].sort());
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a storage fault: R2 refuses puts with its internal error (10001)", () => {
  type B = ReturnType<typeof fakeBucket>;
  const MIN = 60_000;
  const c = K(EN, "20m", 291);
  const rows = hours(END - 6 * H, END + 4 * H);
  const at = (k: number) => END + k * Q + 7 * MIN;
  const go = (b: B, k: number, capture: Parameters<typeof X.refreshDxcc>[1]["capture"] = fakeBridge(rows)) => run(at(k), tiny(), capture, b);
  const copy = (b: B) => { const x = fakeBucket(); x.held.clear(); for (const [k, v] of b.held) x.held.set(k, v); return x; };
  /** A server that ran all along to just before END's run, which grades the hour before. */
  const ready = async () => {
    const b = fakeBucket();
    storeHours(b, heldHours(END - H).map((e) => hourWith(e, [[c, 1]])));
    for (let k = -4; k < 0; k++) await go(b, k);
    return b;
  };
  const served = (b: B) => Object.fromEntries([...b.held].filter(([k]) => k.startsWith("dxcc/next")).sort());
  const index = (b: B) => JSON.parse(b.held.get("dxcc/next.json")!) as { asOf: number; fields: string[]; missing?: string[] };
  const state = (b: B) => JSON.parse(b.held.get("dxcc/state.json")!) as { hours: number[] };
  const ask = (b: B, field: string, now: number) => X.dxccNext(new URL(`https://x/v0/dxcc/next?field=${field}`), { bucket: b, cache: fakeCache() as never, now });
  /** Without the live grade: which hours are graded depends on the runs that failed. */
  const sameHours = (b: B, want: B) => {
    expect(state(b)).toEqual(state(want));
    const hs = (x: B) => [...x.held].filter(([k]) => k.startsWith("dxcc/h/")).sort();
    expect(hs(b)).toEqual(hs(want));
  };
  let logged: ReturnType<typeof vi.spyOn>, start: B, faultyPuts: typeof import("./r2-flaky").faultyPuts, through: typeof import("./r2-flaky").throughRetries;
  beforeEach(async () => {
    ({ faultyPuts, throughRetries: through } = await import("./r2-flaky"));
    start = await ready();
    vi.useFakeTimers({ now: END + 7 * MIN, toFake: ["Date", "setTimeout"] });
    logged = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    logged.mockRestore();
    vi.useRealTimers();
  });

  it.each([
    ["the kept quarters", (k: string) => k.startsWith("dxcc/q/")],
    ["the hourly files", (k: string) => k.startsWith("dxcc/h/")],
    ["the last chances and the grade", (k: string) => /^dxcc\/(last|grade)/.test(k)],
    ["all of these", (k: string) => /^dxcc\/([qh]|grade)\/|last/.test(k)],
  ])("for an hour on %s: the figures are those of no fault, byte for byte, and after it all fills in", async (_, fails) => {
    const want = copy(start), b = copy(start), f = faultyPuts(b, fails);
    for (let k = 0; k < 4; k++) {
      await go(want, k);
      const capture = counting(rows);
      await through(go(b, k, capture));
      expect(capture.quarters.length).toBeLessThanOrEqual(X.QUARTERS_PER_RUN);
      expect(served(b), `run ${k}`).toEqual(served(want));
    }
    f.on = false;
    // With neither the hour nor its quarters kept, the next clock hour's run cannot make both hours
    // from the capture: its chances are null, never others, until the hour after.
    const noChance = (s: Record<string, string>) => Object.entries(s).map(([k, v]) => [k, (JSON.parse(v) as Partial<FieldDoc>).rows?.map((r) => [...r.slice(0, 3), ...r.slice(4)]) ?? v]);
    for (let k = 4; k < 9; k++) {
      await go(want, k);
      await go(b, k);
      expect(noChance(served(b)), `run ${k}`).toEqual(noChance(served(want)));
    }
    expect(served(b)).toEqual(served(want));
    sameHours(b, want);
  });

  it("one field's document refused: the others are served, that field says so, and the hour's next run writes it", async () => {
    const want = copy(start), b = copy(start), f = faultyPuts(b, (k) => k === "dxcc/next/JO.json");
    await go(want, 0);
    await through(go(b, 0));
    expect(index(b)).toEqual({ ...index(want), missing: ["JO"] });
    const now = END + 9 * MIN;
    expect(await (await ask(b, "EN", now)).text()).toBe(await (await ask(want, "EN", now)).text());
    const jo = await ask(b, "JO", now);
    expect(jo.status).toBe(503);
    expect(((await jo.json()) as { why: string }).why).toBe(X.TEXT.rebuilding);
    f.on = false;
    await go(want, 1);
    await go(b, 1);
    expect(served(b)).toEqual(served(want));
    // Written, the hour is not written again.
    const after = f.tries.length;
    await go(b, 2);
    expect(f.tries.slice(after).filter((k) => k.startsWith("dxcc/next"))).toEqual([]);
  });

  it("a field's document whose put never answers: the run ends by itself and names it, and the next run writes it before the others", async () => {
    const want = copy(start), b = copy(start);
    await go(want, 0);
    let hung = "JO", reached = () => {};
    const tried: string[] = [], put = b.put;
    b.put = async (key: string, value: string) => {
      if (key.startsWith("dxcc/next/")) tried.push(key.slice(10, 12));
      return key === `dxcc/next/${hung}.json` ? new Promise<never>(reached) : put(key, value);
    };
    /** The run, which must end by itself within 6 minutes of the put that never answers; else the test times out. */
    const ends = async (k: number) => {
      const stuck = new Promise<void>((r) => (reached = r)), work = go(b, k);
      await stuck;
      await vi.advanceTimersByTimeAsync(6 * MIN);
      await work;
    };
    await ends(0);
    expect(index(b)).toEqual({ ...index(want), missing: ["JO"] });
    expect(state(b)).toEqual(state(want));
    // Storage still slow, and stuck on the other field now: JO's turn comes first, so it is written.
    hung = "EN";
    tried.length = 0;
    await ends(1);
    expect(tried).toEqual(["JO", "EN"]);
    for (const f of ["EN", "JO"]) expect(b.held.get(`dxcc/next/${f}.json`)).toBe(want.held.get(`dxcc/next/${f}.json`));
    hung = "";
    await go(b, 2);
    expect(served(b)).toEqual(served(want));
  });

  it("the index refused: the run fails with its hour on record, and the next writes it with no quarter read again", async () => {
    const want = copy(start), b = copy(start), f = faultyPuts(b, (k) => k === "dxcc/next.json");
    await go(want, 0);
    await expect(through(go(b, 0))).rejects.toThrow("(10001)");
    expect(state(b)).toEqual(state(want));
    f.on = false;
    const capture = counting(rows);
    await go(b, 1, capture);
    expect(capture.quarters).toEqual([END + Q]);
    expect(served(b)).toEqual(served(want));
  });

  it("the record of held hours refused: the figures are out, the rebuild's hours stay for the next run", async () => {
    const want = copy(start), b = copy(start);
    b.held.set(`dxcc/b/${END - 26 * H}.json`, JSON.stringify({ v: 1, rm: [], hour: D.hourToJson(hourWith(END - 26 * H, [[c, 1]])) }));
    want.held.set(`dxcc/b/${END - 26 * H}.json`, b.held.get(`dxcc/b/${END - 26 * H}.json`)!);
    const f = faultyPuts(b, (k) => k === "dxcc/state.json");
    await go(want, 0);
    await expect(through(go(b, 0))).rejects.toThrow("(10001)");
    expect(served(b)).toEqual(served(want));
    expect(b.held.has(`dxcc/b/${END - 26 * H}.json`)).toBe(true);
    f.on = false;
    await go(want, 1);
    await go(b, 1);
    sameHours(b, want);
    expect(b.held.has(`dxcc/b/${END - 26 * H}.json`)).toBe(false);
  });

  it("an hour the rebuild made that cannot be taken in: counted in the figures, not on record, and left for the next run", async () => {
    const e = END - 12 * H, key = `dxcc/b/${e}.json`;
    const s = JSON.parse(start.held.get("dxcc/state.json")!) as { hours: number[] };
    start.held.set("dxcc/state.json", JSON.stringify({ ...s, hours: s.hours.filter((h) => h !== e) }));
    start.held.set(key, JSON.stringify({ v: 1, rm: [], hour: JSON.parse(start.held.get(`dxcc/h/${e}.json`)!) }));
    start.held.delete(`dxcc/h/${e}.json`);
    const want = copy(start), b = copy(start), f = faultyPuts(b, (k) => k === `dxcc/h/${e}.json`);
    await go(want, 0);
    await through(go(b, 0));
    expect(served(b)).toEqual(served(want));
    expect(state(b).hours).not.toContain(e);
    expect(b.held.has(key)).toBe(true);
    f.on = false;
    await go(want, 1);
    await go(b, 1);
    sameHours(b, want);
    expect(b.held.has(key)).toBe(false);
  });

  it("by chance for an hour: every reply is a whole document dated by its hour, and the next clock hour is as with no fault", async () => {
    for (let seed = 1; seed <= 12; seed++) {
      let s = seed;
      const chance = () => (s = (s * 48271) % 2147483647) / 2147483647;
      const want = copy(start), b = copy(start), f = faultyPuts(b, () => chance() < 0.5);
      const docs = new Map([...want.held]), before = copy(start);
      for (let k = 0; k < 4; k++) {
        await go(want, k);
        await through(go(b, k).catch((e: Error) => expect(e.message).toContain("(10001)")));
        for (const f of ["EN", "JO"]) {
          const got = b.held.get(`dxcc/next/${f}.json`);
          expect([docs.get(`dxcc/next/${f}.json`), want.held.get(`dxcc/next/${f}.json`)], `seed ${seed} run ${k}`).toContain(got);
          const r = await ask(b, f, at(k) + MIN);
          const now = at(k) + MIN;
          if (r.status === 200) expect([await (await ask(before, f, now)).text(), await (await ask(want, f, now)).text()]).toContain(await r.text());
        }
      }
      f.on = false;
      for (let k = 4; k < 9; k++) {
        await go(want, k);
        await go(b, k);
      }
      expect(served(b), `seed ${seed}`).toEqual(served(want));
      sameHours(b, want);
    }
  }, 60_000);

  it("on every put: the run makes few tries and waits seconds, leaves what was served, and one run after it the figures are there", async () => {
    const want = copy(start), b = copy(start), before = served(b), f = faultyPuts(b, () => true);
    const waits = vi.spyOn(globalThis, "setTimeout");
    await expect(through(go(b, 0))).rejects.toThrow("(10001)");
    expect(f.tries.length).toBeLessThan(60);
    // putEach's deadline is a timer it clears, not a wait.
    expect(waits.mock.calls.reduce((ms, [, w]) => ms + (w === PUTS_DEADLINE_MS ? 0 : w ?? 0), 0)).toBeLessThan(30_000);
    waits.mockRestore();
    expect(served(b)).toEqual(before);
    f.on = false;
    await go(want, 0);
    await go(b, 1);
    expect(served(b)).toEqual(served(want));
  });

  describe("the live grade through refusals: every hour whose chances were stored is graded, once", () => {
    const grades = (b: B) => [...b.held].filter(([k]) => k.startsWith("dxcc/grade/")).sort();
    const sums = (b: B, day = "2026-12-10") => (JSON.parse(b.held.get(`dxcc/grade/${day}.json`) ?? "null") as { cuts: Record<string, { hours: number[]; cells: number }> } | null)?.cuts[tiny().cut];
    const isGrade = (k: string) => k.startsWith("dxcc/grade/"), isLast = (k: string) => k === "dxcc/last.json";
    /** The clock hours' runs, `n` of them from END's, against a twin with no fault. */
    const hourly = async (b: B, want: B, from: number, n: number) => {
      for (let i = from; i < from + n; i++) {
        await go(want, 4 * i);
        await through(go(b, 4 * i));
        expect(served(b), `hour ${i}`).toEqual(served(want));
      }
    };

    it.each([1, 2, 3])("the grade refused for %i hours: the next hour's run stores them all, as with no fault", async (n) => {
      const want = copy(start), b = copy(start), f = faultyPuts(b, isGrade);
      await hourly(b, want, 0, n);
      expect(grades(b)).toEqual(grades(start));
      f.on = false;
      await hourly(b, want, n, 1);
      expect(sums(want)!.hours).toContain(END / 1000);
      expect(grades(b)).toEqual(grades(want));
      // Written, it is owed no more.
      expect(b.held.get("dxcc/last.json")).toBe(want.held.get("dxcc/last.json"));
    });

    it("the grade and the last chances refused in one run: the hour is graded by the next; only the chances never stored go ungraded", async () => {
      const want = copy(start), b = copy(start), f = faultyPuts(b, (k) => isGrade(k) || isLast(k));
      await hourly(b, want, 0, 1);
      f.on = false;
      await hourly(b, want, 1, 1);
      expect(sums(b)!.hours).toEqual(sums(want)!.hours.filter((h) => h !== (END + H) / 1000));
      expect(sums(b)!.hours).toContain(END / 1000);
      await hourly(b, want, 2, 1);
      expect(sums(b)!.hours).toContain((END + 2 * H) / 1000);
    });

    it("a grade owed, then stored by a run whose own last chances are refused: neither counted twice nor put back to less", async () => {
      const want = copy(start), b = copy(start);
      let fails = isGrade;
      const f = faultyPuts(b, (k) => fails(k));
      await hourly(b, want, 0, 1);
      fails = isLast;
      await hourly(b, want, 1, 1);
      expect(grades(b)).toEqual(grades(want));
      f.on = false;
      const before = grades(b);
      await hourly(b, want, 2, 1);
      expect(grades(b)).toEqual(before);
      await hourly(b, want, 3, 1);
      expect(sums(b)!.hours).toEqual(sums(want)!.hours.filter((h) => h !== (END + 2 * H) / 1000));
    });

    it("a grade owed, since stored with a later hour that no run can read again: the day keeps both hours", async () => {
      const want = copy(start), b = copy(start);
      let fails = isGrade;
      const f = faultyPuts(b, (k) => fails(k));
      await hourly(b, want, 0, 1);
      // This run grades its hour from memory: neither it, its quarters nor the last chances are kept.
      fails = (k) => isLast(k) || /^dxcc\/[qh]\//.test(k);
      await hourly(b, want, 1, 1);
      f.on = false;
      const before = grades(b);
      expect(before).toEqual(grades(want));
      await go(b, 8);
      expect(b.held.has(`dxcc/h/${END + H}.json`)).toBe(false);
      expect(grades(b)).toEqual(before);
    });

    it("a grade owed over midnight goes to its own day", async () => {
      const night = Date.UTC(2026, 11, 11), b = fakeBucket(), hour = (e: number) => hourWith(e, [[c, 1]]);
      storeHours(b, heldHours(night - H).map(hour));
      const capture = fakeBridge(hours(night - 2 * H, night + 2 * H));
      const f = faultyPuts(b, isGrade);
      await through(run(night - H + 7 * MIN, tiny(), capture, b));
      await through(run(night + 7 * MIN, tiny(), capture, b));
      f.on = false;
      await run(night + H + 7 * MIN, tiny(), capture, b);
      expect(sums(b)!.hours).toEqual([night / 1000]);
      expect(sums(b, "2026-12-11")!.hours).toEqual([(night + H) / 1000]);
    });

    it("an hour graded late is graded against its own tally, not that of the hour since", async () => {
      // 20 m is heard up to END and silent in the hour after it.
      const capture = fakeBridge(hours(END - 6 * H, END + 2 * H, (e) => hourSpots().filter((s) => e <= END || s.band !== "20m")));
      const want = copy(start), b = copy(start), f = faultyPuts(b, (k) => isGrade(k) || isLast(k));
      await go(want, 0, capture);
      await through(go(b, 0, capture));
      expect(grades(b)).toEqual(grades(start));
      f.on = false;
      await go(b, 4, capture);
      expect(sums(b)!.hours).toContain(END / 1000);
      expect(grades(b)).toEqual(grades(want));
    });

    it("the last hour of a day, graded late after midnight, goes to its own day", async () => {
      const night = Date.UTC(2026, 11, 11), b = fakeBucket();
      storeHours(b, heldHours(night - H).map((e) => hourWith(e, [[c, 1]])));
      const capture = fakeBridge(hours(night - 2 * H, night + 2 * H));
      await run(night - H + 7 * MIN, tiny(), capture, b);
      const f = faultyPuts(b, (k) => isGrade(k) || isLast(k));
      await through(run(night + 7 * MIN, tiny(), capture, b));
      f.on = false;
      await run(night + H + 7 * MIN, tiny(), capture, b);
      expect(sums(b)!.hours).toEqual([night / 1000]);
      expect(sums(b, "2026-12-11")).toBeUndefined();
    });

    it("a grade still owed counts in the edge that withholds the forecast", async () => {
      const b = copy(start), last = JSON.parse(b.held.get("dxcc/last.json")!) as object;
      const bad = { v: 1, cuts: { [tiny().cut]: { hours: [1, 2, 3], cells: 100, heard: 10, model: 9, base: 5, bins: [] } } };
      b.held.set("dxcc/last.json", JSON.stringify({ ...last, owed: { "2026-12-09": bad } }));
      faultyPuts(b, isGrade);
      for (const k of [0, 4]) {
        await through(go(b, k));
        expect(fieldDoc("EN", b)!.nextWhy, `run ${k}`).toBe(X.TEXT.nextWithheld);
      }
    });
  });

  it("the removals list unreadable: the run still counts nothing and puts nothing", async () => {
    const b = copy(start), f = faultyPuts(b, () => false);
    b.held.delete(WITHHELD_KEY);
    await expect(go(b, 0)).rejects.toThrow(/removals/);
    expect(f.tries).toEqual([]);
  });

  it("a removal whose record cannot be stored: the run stops before it counts, and no figure holds the station after", async () => {
    const b = copy(start), f = faultyPuts(b, (k) => k === "dxcc/state.json");
    b.held.set(WITHHELD_KEY, removalsList(["Q0RD"], 1));
    const capture = counting(rows);
    await expect(through(go(b, 0, capture))).rejects.toThrow("(10001)");
    expect(capture.quarters).toEqual([]);
    expect(served(b)).toEqual({});
    f.on = false;
    await go(b, 1);
    expect(index(b).asOf).toBe(END / 1000);
    expect(row(fieldDoc("JO", b), "20m", 230)).toBeUndefined();
  });

  it("the rebuild: an hour that cannot be stored is left out and the others made; with every put refused it stops after three", async () => {
    const b = fakeBucket(), want = fakeBucket();
    const rebuild = (x: B, capture: Parameters<typeof X.rebuildDxcc>[1]["capture"] = fakeBridge(rows)) => X.rebuildDxcc(END + 12 * MIN, { bucket: x, capture });
    const all = (await rebuild(want)).made;
    expect(all.length).toBeGreaterThan(4);
    const f = faultyPuts(b, (k) => k === `dxcc/b/${all[0]}.json`);
    expect((await through(rebuild(b))).made).toEqual(all.slice(1));
    f.on = false;
    expect((await rebuild(b)).made).toEqual([all[0]]);
    expect([...b.held].sort()).toEqual([...want.held].sort());
    const down = fakeBucket();
    faultyPuts(down, () => true);
    const capture = counting(rows);
    expect((await through(rebuild(down, capture))).made).toEqual([]);
    expect(capture.quarters).toHaveLength(12);
  });
});
