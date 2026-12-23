// GET /v0/stats, the public figures for the network's progress page, through the routes
// against a real SQLite: totals only, small groups hidden, nothing that names anyone.

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Outcomes } = await import("../src/outcomes");
const { FeedBridge } = await import("../src/feed-bridge");
const { FLOOR, floored } = await import("../src/stats");
const { analyse } = await import("../src/gate0");
const { default: worker } = await import("../src/index");
const { default: example } = await import("../examples/v0/stats-reply.json");
const { default: schema } = await import("../schema/v0/stats-reply.schema.json");
const { valid } = await import("./json-schema");

const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const DAY = 86_400_000;
const MINUTE = 60_000;
const TOKEN = "owner-token";
const CURVE = JSON.stringify({ own: [0, 1], area: [-0.5, 1] });
let queries: string[];
let outcomes: InstanceType<typeof Outcomes>;
let feed: InstanceType<typeof FeedBridge>;
let feedDb: DatabaseSync;
let bridge: Record<string, unknown>;
let env: Env;

/** ctx.storage.sql over one database, noting each query. */
function ctxOver(db: DatabaseSync) {
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      queries.push(query);
      const args = bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b)) as never[];
      const rows = db.prepare(query).all(...args) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  return {
    storage: { sql, transactionSync: <T>(f: () => T) => f(), sync: async () => {}, getAlarm: async () => null, setAlarm: async () => {} },
    blockConcurrencyWhile: (f: () => Promise<void>) => f(),
  };
}

/** caches.default, as the Workers runtime has it: entries live for their max-age. */
function fakeCache() {
  const held = new Map<string, { until: number; body: string; init: ResponseInit }>();
  return {
    async match(key: Request | string) {
      const e = held.get(typeof key === "string" ? key : key.url);
      return e && Date.now() < e.until ? new Response(e.body, e.init) : undefined;
    },
    async put(key: Request | string, r: Response) {
      const age = Number(/max-age=(\d+)/.exec(r.headers.get("cache-control") ?? "")?.[1] ?? 0);
      held.set(typeof key === "string" ? key : key.url, { until: Date.now() + age * 1000, body: await r.text(), init: { status: r.status, headers: [...r.headers] } });
    },
  };
}

function setUp(curve = "") {
  queries = [];
  (globalThis as { caches?: unknown }).caches = { default: fakeCache() };
  outcomes = new Outcomes(ctxOver(new DatabaseSync(":memory:")) as never, { CONTACT_CURVE: curve, ARCHIVE: { put: async () => {} } /* a removal also writes the report cards' withheld list (test/cards-withheld.test.ts) */ } as never);
  feedDb = new DatabaseSync(":memory:");
  feed = new FeedBridge(ctxOver(feedDb) as never, { ARCHIVE: { put: async () => {} } } as never);
  bridge = { hearsYou: async () => [], stats: () => feed.stats(), status: (hours: number) => feed.status(hours) };
  env = {
    OUTCOMES: { getByName: () => outcomes },
    HEARD: { getByName: () => ({ setHistoryAside: async () => 0, undoHistoryAside: async () => 0 }) },
    BRIDGE: { getByName: () => bridge },
    QUERY_TOKEN: TOKEN,
    CONTACT_CURVE: curve,
  } as unknown as Env;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // 2027-01-15T08:00:00Z.
  vi.setSystemTime(Date.UTC(2027, 0, 15, 8));
  setUp();
});

afterEach(() => vi.useRealTimers());

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const nowS = () => Math.floor(Date.now() / 1000);
let n = 0;
const record = (call: string, over: Record<string, unknown> = {}) => ({
  v: 1, kind: "call", call, app: "osn-companion/0.2.3", t: nowS() - 60 - (++n % 1000), band: "20m", mode: "FT8",
  me: "EN52", dx: "QA1XYJ", snr: -14, snrAge: 30, ntx: 4, init: "me", p: null, shown: null, ok: true, logged: true, ...over,
});

function send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return worker.fetch(
    new Request(`https://api.example${path}`, {
      method,
      headers: { "cf-connecting-ip": "203.0.113.7", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
  );
}
/** Each operator from its own address, so no limit is reached. */
let ip = 0;
async function sendRecords(records: unknown[]) {
  const r = await send("POST", "/v0/outcome", { records }, { "cf-connecting-ip": `198.51.100.${++ip % 250}` });
  expect(r.status).toBe(200);
  expect(((await r.json()) as { accepted: number }).accepted).toBe(records.length);
}
const stats = async () => {
  const r = await send("GET", "/v0/stats");
  expect(r.status).toBe(200);
  return r.json() as Promise<any>;
};
/** Record figures are as of the end of yesterday UTC: move to 08:00 the next day. */
const nextDay = () => vi.setSystemTime(Math.floor(Date.now() / DAY) * DAY + DAY + 8 * 3600_000);
const tomorrow = () => (nextDay(), stats());
const calls = (who: string[], over: Record<string, unknown> = {}) => sendRecords(who.map((c) => record(c, over)));
/** A station description from each of `who`. */
const stationsOf = async (who: string[]) => {
  for (const call of who) expect((await send("POST", "/v0/station", { v: 1, call, powerW: 100, antenna: null, grid: "EN52" })).status).toBe(204);
};
const ops = (k: number, prefix = "K") => Array.from({ length: k }, (_, i) => `Q${i}AB${prefix}`);

describe("GET /v0/stats: records", () => {
  it("gives the totals", async () => {
    await calls(ops(5));
    await calls(["Q1ABK"], { ok: false, logged: false });
    await stationsOf(ops(5));
    const r = (await tomorrow()).records;
    expect(r).toMatchObject({ operators: 5, calls: 6, contacts: 5, withScore: 0, stations: 5, firstDay: "2027-01-15" });
  });

  it(`withholds stations while fewer than ${FLOOR} operators described their station, Q0TEST not counted`, async () => {
    await calls(ops(5));
    await stationsOf([...ops(4), "Q0TEST", "Q1ABK/P"]);
    expect((await tomorrow()).records).toMatchObject({ calls: 5, stations: null });
  });

  it(`withholds calls, contacts and withScore while fewer than ${FLOOR} operators sent records`, async () => {
    await calls(ops(4));
    await send("POST", "/v0/station", { v: 1, call: "Q2ABK", powerW: 100, antenna: null, grid: "EN52" });
    const s = await tomorrow();
    // firstDay too: with one operator it is that person's first day on the air.
    expect(s.records).toMatchObject({ operators: null, calls: null, contacts: null, withScore: null, stations: null, firstDay: null });
    expect(s.gate).toMatchObject({ calls: null, operators: null });
  });

  it("leaves Q0TEST out everywhere", async () => {
    await calls(["Q0TEST", "Q0TEST/P", "Q1ABK"]);
    await send("POST", "/v0/station", { v: 1, call: "Q0TEST", powerW: 100, antenna: null, grid: "EN52" });
    const r = (await tomorrow()).records;
    expect(r).toMatchObject({ operators: null, calls: null, contacts: null, stations: null });
  });

  it("counts a base callsign once across its /P forms", async () => {
    // Four operators, not six: the totals stay under the floor.
    await calls([...ops(4), "Q1ABK/P", "W9/Q1ABK"]);
    expect((await tomorrow()).records).toMatchObject({ calls: null, contacts: null });
  });

  it("does not count a set-aside operator", async () => {
    await calls(ops(6));
    const r = await send("POST", "/v0/removal", { call: "Q1ABK" }, { authorization: `Bearer ${TOKEN}` });
    expect(r.status).toBe(200);
    expect((await tomorrow()).records).toMatchObject({ operators: 5, calls: 5 });
  });

  it(`gives a band's figures only when ${FLOOR} operators made them`, async () => {
    expect(FLOOR).toBe(5);
    await calls(ops(4), { band: "40m" });
    await calls(ops(5, "W"), { band: "20m" });
    await calls(ops(5, "W"), { band: "20m", ok: false, logged: false });
    await calls(ops(5, "N"), { band: "10m" });
    const { byBand } = (await tomorrow()).records;
    // 40m is under the floor, so 10m, the smallest shown, is withheld too (see floored).
    expect(byBand).toEqual([
      { band: "40m", calls: null, contacts: null },
      { band: "20m", calls: 10, contacts: 5 },
      { band: "10m", calls: null, contacts: null },
    ]);
  });

  it("puts bands in wavelength order and any unknown band name under other", async () => {
    await calls(ops(5), { band: "6m" });
    await calls(ops(5), { band: "160m" });
    await calls(ops(5), { band: "Q9ZZK" });
    await calls(ops(5), { band: "10m" });
    expect((await tomorrow()).records.byBand.map((b: { band: string }) => b.band)).toEqual(["160m", "10m", "6m", "other"]);
  });

  it("counts records from before the 30 days as a hidden cell, so the total cannot give them away", async () => {
    await calls(ops(2, "W"));
    later(40 * DAY);
    await calls(ops(5), { t: nowS() - 86400 });
    await calls(ops(5, "N"), { t: nowS() - 60 });
    await calls(ops(5, "N"), { t: nowS() - 120 });
    const r = (await tomorrow()).records;
    expect(r.calls).toBe(17);
    // Without the older records' cell, both days would be shown and 17 - 5 - 10 = 2 would
    // be the two older operators' own count. Yesterday, the smaller shown day, goes too.
    expect(r.byDay.at(-1)).toEqual({ day: "2027-02-24", calls: 10, contacts: 10 });
    expect(r.byDay.at(-2)).toEqual({ day: "2027-02-23", calls: null, contacts: null });
  });

  it("counts only calls made, and records stored, before the current UTC midnight", async () => {
    vi.setSystemTime(Date.UTC(2027, 0, 15, 23, 55));
    // A clock running fast: the call is dated after midnight, so it waits for the next day.
    await calls(["Q1ABW"], { t: nowS() + 500 });
    await calls(ops(5), { t: nowS() - 86400 });
    await calls(ops(5, "N"), { t: nowS() - 60 });
    await calls(ops(5, "N"), { t: nowS() - 120 });
    // Nothing stored today is counted yet.
    expect((await stats()).records).toMatchObject({ operators: null, calls: null });
    // Past midnight: yesterday's records count; one of yesterday's calls stored after
    // midnight waits for the next day, as does the call dated after midnight.
    later(10 * 60_000);
    await calls(ops(5, "L"), { t: nowS() - 900 });
    const r = (await stats()).records;
    expect(r).toMatchObject({ operators: 10, calls: 15 });
    expect(r.byDay.at(-1)).toEqual({ day: "2027-01-15", calls: 10, contacts: 10 });
    expect(r.byDay.at(-2)).toEqual({ day: "2027-01-14", calls: 5, contacts: 5 });
  });

  it(`gives a day's figures only when ${FLOOR} operators made them, and every one of the last 30 days`, async () => {
    const day = (ago: number) => nowS() - ago * 86400;
    await calls(ops(5), { t: day(2) });
    await calls(ops(4, "W"), { t: day(1) });
    await calls(ops(5, "N"), { mode: "FT4" });
    const { byDay, byMode, firstDay } = (await tomorrow()).records;
    expect(byDay).toHaveLength(30);
    expect(byDay[0].day).toBe("2026-12-17");
    // The 14th is under the floor; of the two shown days with 5 calls, the earlier is withheld with it.
    expect(byDay.at(-1)).toEqual({ day: "2027-01-15", calls: 5, contacts: 5 });
    expect(byDay.at(-2)).toEqual({ day: "2027-01-14", calls: null, contacts: null });
    expect(byDay.at(-3)).toEqual({ day: "2027-01-13", calls: null, contacts: null });
    expect(byDay[0]).toEqual({ day: "2026-12-17", calls: 0, contacts: 0 });
    expect(firstDay).toBe("2027-01-13");
    expect(byMode).toEqual([
      { mode: "FT8", calls: 9, contacts: 9 },
      { mode: "FT4", calls: 5, contacts: 5 },
    ]);
  });

  it("names no one: no callsign, locator or address in the reply", async () => {
    await calls(["Q9ZZK", "Q9ZZK/P"], { dx: "QA9QQJ", me: "FN31" });
    await send("POST", "/v0/station", { v: 1, call: "Q9ZZK", powerW: 100, antenna: null, grid: "FN31pr" }, { "cf-connecting-ip": "198.51.100.77" });
    nextDay();
    await (feed as any).storing;
    await (feed as any).store.add([
      { sq: 1, freqHz: 14074000, band: "20m", mode: "FT8", snrDb: -10, rxTime: nowS(), senderCall: "QL9ZZD", senderGrid: "JO62qm", senderDxcc: 230, receiverCall: "QK9QQV", receiverGrid: "QF56", receiverDxcc: 150 },
    ]);
    const body = await (await send("GET", "/v0/stats")).text();
    for (const secret of ["Q9ZZK", "QA9QQJ", "FN31", "198.51.100", "QL9ZZD", "QK9QQV", "JO62", "QF56", "Q0TEST", "nexus"]) expect(body).not.toContain(secret);
    expect(JSON.parse(body).feed.bands).toEqual([{ band: "20m", reports: 1, senders: null, receivers: null }]);
  });
});

describe("GET /v0/stats: today so far", () => {
  const HOUR = 3_600_000;
  const hourS = () => Math.floor(Date.now() / HOUR) * 3600;
  /** today without its series. */
  const todayNow = async () => {
    const { cumulative: _, ...now } = (await stats()).records.today;
    return now;
  };
  /** `k` calls today spread over ops(5), the first `ok` of them contacts, each operator from its own address. */
  async function callsToday(k: number, ok: number) {
    const all = Array.from({ length: k }, (_, i) => record(ops(5)[i % 5]!, { t: nowS() - 60 - i, ok: i < ok, logged: i < ok }));
    for (const who of ops(5)) {
      const mine = all.filter((r) => r.call === who);
      if (mine.length > 0) await sendRecords(mine);
    }
  }
  /** One call each by `who`, the i-th from the address `addresses[i]`. */
  async function callsFrom(who: string[], addresses: string[]) {
    for (const [i, c] of who.entries()) {
      const r = await send("POST", "/v0/outcome", { records: [record(c)] }, { "cf-connecting-ip": addresses[i]! });
      expect(r.status).toBe(200);
    }
  }
  /** A fresh Outcomes object on `db`, as the runtime makes after an eviction, behind a fresh edge cache. */
  function restartOn(db: DatabaseSync) {
    outcomes = new Outcomes(ctxOver(db) as never, { CONTACT_CURVE: "", ARCHIVE: { put: async () => {} } /* a removal also writes the report cards' withheld list (test/cards-withheld.test.ts) */ } as never);
    (globalThis as { caches?: unknown }).caches = { default: fakeCache() };
  }

  it("never has an operator count for today, at any level of activity", async () => {
    for (const k of [0, 4, 5, 30]) {
      setUp();
      vi.setSystemTime(Date.UTC(2027, 0, 15, 8));
      await calls(ops(k));
      later(HOUR);
      const today = (await stats()).records.today;
      expect(Object.keys(today).sort()).toEqual(["asOf", "calls", "contacts", "cumulative"]);
      for (const e of today.cumulative) expect(Object.keys(e).sort()).toEqual(["asOf", "calls", "contacts"]);
    }
  });

  it(`withholds calls and contacts today while fewer than ${FLOOR} operators called today`, async () => {
    await calls(ops(4));
    later(HOUR);
    expect(await todayNow()).toEqual({ asOf: hourS(), calls: null, contacts: null });
  });

  it(`withholds today unless ${FLOOR} callsigns and ${FLOOR} sender markers made the calls`, async () => {
    // Five callsigns from four addresses: one address may hold any number of made-up callsigns.
    await callsFrom(ops(5), ["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4", "192.0.2.4"]);
    later(HOUR);
    expect(await todayNow()).toEqual({ asOf: hourS(), calls: null, contacts: null });
    // Five addresses, four callsigns.
    setUp();
    vi.setSystemTime(Date.UTC(2027, 0, 15, 8));
    await callsFrom(["Q0ABK", "Q1ABK", "Q2ABK", "Q3ABK", "Q3ABK/P"], ["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4", "192.0.2.5"]);
    later(HOUR);
    expect(await todayNow()).toEqual({ asOf: hourS(), calls: null, contacts: null });
    // Five of each.
    setUp();
    vi.setSystemTime(Date.UTC(2027, 0, 15, 8));
    await callsFrom(ops(5), ["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4", "192.0.2.5"]);
    later(HOUR);
    expect(await todayNow()).toEqual({ asOf: hourS(), calls: 10, contacts: 10 });
  });

  it("gives calls and contacts today to the nearest 10, a 5 rounding up", async () => {
    for (const [k, ok, want] of [[5, 5, [10, 10]], [14, 4, [10, 0]], [15, 15, [20, 20]], [24, 15, [20, 20]], [25, 14, [30, 10]]] as const) {
      setUp();
      vi.setSystemTime(Date.UTC(2027, 0, 15, 8));
      await callsToday(k, ok);
      later(HOUR);
      expect(await todayNow()).toEqual({ asOf: hourS(), calls: want[0], contacts: want[1] });
    }
  });

  it("changes nothing within the hour: a record stored, or a call made, after the hour began waits for the next hour", async () => {
    vi.setSystemTime(Date.UTC(2027, 0, 15, 8, 10));
    await callsToday(5, 5);
    vi.setSystemTime(Date.UTC(2027, 0, 15, 9, 0, 30));
    const first = await stats();
    expect(first.records.today).toMatchObject({ calls: 10 });
    // Every five minutes, past the edge cache and the objects' memo, someone new calls;
    // one stores a call made before the hour began, one a call dated almost 10 minutes ahead.
    for (let i = 1; i <= 11; i++) {
      later(5 * MINUTE);
      await callsToday(5, 5);
      await calls([`Q${i}ABN`], { t: Math.floor(Date.UTC(2027, 0, 15, 8, 59) / 1000) });
      await calls([`Q${i}ABL`], { t: nowS() + 590 });
      const s = await stats();
      expect({ records: s.records, gate: s.gate }).toEqual({ records: first.records, gate: first.gate });
    }
    // 09:59:30, then into the next hour.
    later(4 * MINUTE);
    expect((await stats()).records).toEqual(first.records);
    later(60_000);
    const next = (await stats()).records;
    // 60 calls by K0-K4, 11 by N1-N11 and 9 by L1-L9 (L10 and L11 are dated after 10:00): 80.
    expect(next.today).toMatchObject({ asOf: hourS(), calls: 80, contacts: 80 });
    // The all-time count stays at midnight: nobody had called before today.
    expect(next.operators).toBeNull();
  });

  it("lets one more callsign change nothing within the hour, and no operator figure at the next", async () => {
    vi.setSystemTime(Date.UTC(2027, 0, 14, 8));
    await calls(ops(5, "W"));
    vi.setSystemTime(Date.UTC(2027, 0, 15, 8));
    // 14 calls show as 10: the probe's one more would show as 20.
    await callsToday(14, 5);
    vi.setSystemTime(Date.UTC(2027, 0, 15, 9, 0, 30));
    const before = await stats();
    expect(before.records).toMatchObject({ operators: 5, today: { calls: 10, contacts: 10 } });
    // The probe: a call under a new callsign, dated just after midnight.
    later(20 * MINUTE);
    await calls(["Q9PRK"], { t: Math.floor(Date.UTC(2027, 0, 15, 0, 0, 5) / 1000) });
    for (let i = 0; i < 7; i++) (later(5 * MINUTE), expect(await stats()).toMatchObject({ records: before.records, gate: before.gate }));
    vi.setSystemTime(Date.UTC(2027, 0, 15, 10, 0, 30));
    const after = (await stats()).records;
    const { today: t0, ...rest0 } = before.records;
    const { today: t1, ...rest1 } = after;
    expect(rest1).toEqual(rest0);
    expect(Object.keys(t1).sort()).toEqual(["asOf", "calls", "contacts", "cumulative"]);
    // Calls rise with any record, whoever sent it, so the rise says nothing about Q9PRK.
    expect(t1).toMatchObject({ asOf: t0.asOf + 3600, calls: 20, contacts: 10 });
  });

  it("gives as operators the midnight count, as calls and contacts are, not the weekly figure", async () => {
    vi.setSystemTime(Date.UTC(2027, 0, 14, 8));
    await calls(ops(5, "W"));
    vi.setSystemTime(Date.UTC(2027, 0, 15, 8, 10));
    await calls(["Q0ABN", "Q1ABN", "Q0ABW"]);
    // Yesterday's call sent today.
    await calls(["Q0ABL"], { t: Math.floor(Date.UTC(2027, 0, 14, 23) / 1000) });
    later(20 * MINUTE);
    // Operators, like calls, is as of midnight; the weekly figure, as of Monday the 11th, is null.
    expect((await stats()).records).toMatchObject({ operators: 5, calls: 5, today: { calls: null, contacts: null }, operatorsByWeek: [{ operators: null }] });
    vi.setSystemTime(Date.UTC(2027, 0, 15, 9, 0, 30));
    expect((await stats()).records).toMatchObject({ operators: 5, calls: 5, contacts: 5 });
    // Past the five-minute memo and the edge cache, after midnight: the new midnight count
    // (Q0ABW called on both days, so eight callsigns made nine calls).
    vi.setSystemTime(Date.UTC(2027, 0, 16, 0, 5));
    expect((await stats()).records).toMatchObject({ operators: 8, calls: 9 });
    vi.setSystemTime(Date.UTC(2027, 0, 18, 0, 5));
    const r = (await stats()).records;
    expect(r.operators).toBe(8);
    expect(r.operatorsByWeek.at(-1).operators).toBe(8);
  });

  it("leaves Q0TEST and a set-aside operator out of today", async () => {
    await callsToday(13, 13);
    await calls(["Q0TEST", "Q0TEST/P"]);
    later(HOUR);
    // 13 calls: 10. With Q0TEST's two it would be 20.
    expect((await stats()).records.today).toMatchObject({ calls: 10 });
    expect((await send("POST", "/v0/removal", { call: "Q0ABK" }, { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    later(HOUR);
    expect((await stats()).records.today).toMatchObject({ calls: null, contacts: null });
  });

  it("keeps today's reply through a removal, an undo and a restart in the same hour", async () => {
    const db = new DatabaseSync(":memory:");
    restartOn(db);
    await callsToday(5, 5);
    vi.setSystemTime(Date.UTC(2027, 0, 15, 9, 0, 30));
    const first = await stats();
    expect(first.records.today).toMatchObject({ asOf: hourS(), calls: 10, contacts: 10 });
    // 09:20 a removal leaves four operators today; 09:40 the object restarts.
    vi.setSystemTime(Date.UTC(2027, 0, 15, 9, 20));
    expect((await send("POST", "/v0/removal", { call: "Q0ABK" }, { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    vi.setSystemTime(Date.UTC(2027, 0, 15, 9, 40));
    restartOn(db);
    expect((await stats()).records).toEqual(first.records);
    // The next hour shows it.
    vi.setSystemTime(Date.UTC(2027, 0, 15, 10, 0, 30));
    const held = await stats();
    expect(held.records.today).toMatchObject({ asOf: hourS(), calls: null, contacts: null });
    // 10:20 the removal is undone; 10:40 a restart. The reply stays until 11:00.
    vi.setSystemTime(Date.UTC(2027, 0, 15, 10, 20));
    expect((await send("DELETE", "/v0/removal", { call: "Q0ABK" }, { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    vi.setSystemTime(Date.UTC(2027, 0, 15, 10, 40));
    restartOn(db);
    expect((await stats()).records).toEqual(held.records);
    vi.setSystemTime(Date.UTC(2027, 0, 15, 11, 0, 30));
    const { cumulative, ...now } = (await stats()).records.today;
    expect(now).toEqual({ asOf: hourS(), calls: 10, contacts: 10 });
    // Each hour as it was served: the removal shows only from the hour after it.
    expect(cumulative).toEqual([first.records.today.cumulative[0], { asOf: hourS() - 3600, calls: null, contacts: null }, now]);
    expect(cumulative[0]).toEqual({ asOf: hourS() - 7200, calls: 10, contacts: 10 });
  });

  it("keeps each hour's figures as served until midnight, the last being today's own", async () => {
    const db = new DatabaseSync(":memory:");
    restartOn(db);
    await callsToday(5, 5);
    vi.setSystemTime(Date.UTC(2027, 0, 15, 9, 0, 30));
    // No hour before 09:00 was built, so none is listed.
    const r1 = (await stats()).records.today;
    expect(r1.cumulative).toEqual([{ asOf: hourS(), calls: 10, contacts: 10 }]);
    await callsToday(10, 0);
    // A call made at 07:00, stored now: it counts only from the next hour.
    vi.setSystemTime(Date.UTC(2027, 0, 15, 9, 20));
    await calls(["Q1ABN"], { t: Date.UTC(2027, 0, 15, 7) / 1000 });
    vi.setSystemTime(Date.UTC(2027, 0, 15, 10, 0, 30));
    const r2 = await todayNow();
    expect(r2).toEqual({ asOf: hourS(), calls: 20, contacts: 10 });
    await callsToday(5, 5);
    vi.setSystemTime(Date.UTC(2027, 0, 15, 11, 0, 30));
    const r3 = (await stats()).records.today;
    const { cumulative, ...now } = r3;
    expect(cumulative).toEqual([{ asOf: r1.asOf, calls: r1.calls, contacts: r1.contacts }, r2, now]);
    expect(now).toEqual({ asOf: hourS(), calls: 20, contacts: 10 });
  });

  it("keeps an hour withheld while under the floor withheld after the floor is met", async () => {
    await callsFrom(ops(4), ["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4"]);
    vi.setSystemTime(Date.UTC(2027, 0, 15, 9, 0, 30));
    await stats();
    await callsFrom(["Q9ABW"], ["192.0.2.5"]);
    vi.setSystemTime(Date.UTC(2027, 0, 15, 10, 0, 30));
    expect((await stats()).records.today.cumulative).toEqual([
      { asOf: Date.UTC(2027, 0, 15, 9) / 1000, calls: null, contacts: null },
      { asOf: Date.UTC(2027, 0, 15, 10) / 1000, calls: 10, contacts: 10 },
    ]);
  });

  it("stores each hour's figures from the hourly alarm, so a request later in the hour builds nothing", async () => {
    const builds = () => queries.filter((q) => q.includes("FROM outcome_rows") && q.includes("(record ->> 't') >= ?")).length;
    await callsToday(5, 5);
    vi.setSystemTime(Date.UTC(2027, 0, 15, 9));
    await outcomes.alarm();
    vi.setSystemTime(Date.UTC(2027, 0, 15, 10));
    await outcomes.alarm();
    expect(builds()).toBe(2);
    vi.setSystemTime(Date.UTC(2027, 0, 15, 10, 30));
    expect((await stats()).records.today.cumulative.map((e: { asOf: number }) => e.asOf)).toEqual([Date.UTC(2027, 0, 15, 9) / 1000, Date.UTC(2027, 0, 15, 10) / 1000]);
    expect(builds()).toBe(2);
  });

  it("starts again at midnight and never holds more than 24 hours", async () => {
    const db = new DatabaseSync(":memory:");
    restartOn(db);
    await callsToday(5, 5);
    for (let h = 9; h < 48; h++) {
      vi.setSystemTime(Date.UTC(2027, 0, 15, h));
      await outcomes.alarm();
      expect((db.prepare("SELECT COUNT(*) AS n FROM stats_today").get() as { n: number }).n).toBeLessThanOrEqual(24);
    }
    vi.setSystemTime(Date.UTC(2027, 0, 16, 23, 30));
    expect((await stats()).records.today.cumulative).toHaveLength(24);
    vi.setSystemTime(Date.UTC(2027, 0, 17, 0, 30));
    expect((await stats()).records.today.cumulative).toEqual([{ asOf: Date.UTC(2027, 0, 17) / 1000, calls: null, contacts: null }]);
    expect((db.prepare("SELECT COUNT(*) AS n FROM stats_today").get() as { n: number }).n).toBe(1);
  });

  it("names no one: no callsign, locator, address or sender marker in the reply", async () => {
    const who = ["Q9ZZK", "Q9ZZW", "Q9ZZN", "QA9ZZA", "QB9ZZK/P"];
    for (const [i, c] of who.entries()) await send("POST", "/v0/outcome", { records: [record(c, { dx: "QA9QQJ", me: "FN31" })] }, { "cf-connecting-ip": `192.0.2.${i + 1}` });
    // Held under the base callsign.
    const markers = who.map((c) => JSON.parse(outcomes.exportRows("outcomes", c.replace("/P", ""), 0).texts[0]!).from);
    expect(new Set(markers).size).toBe(5);
    later(HOUR);
    const body = await (await send("GET", "/v0/stats")).text();
    expect(JSON.parse(body).records.today).toMatchObject({ calls: 10 });
    for (const secret of ["ZZQ", "QA9QQJ", "FN31", "192.0.2", "nexus", ...markers]) expect(body).not.toContain(secret);
  });

  it("serves the reply stored for the hour, even when a second build in it got there first", async () => {
    await callsToday(5, 5);
    later(HOUR);
    // Another build for this hour stores its reply between this build's read and its write.
    const db = new DatabaseSync(":memory:");
    const ctx = ctxOver(db);
    const exec = ctx.storage.sql.exec;
    const stored = { asOf: hourS(), calls: 990, contacts: 990 };
    ctx.storage.sql.exec = (query: string, ...bindings: unknown[]) => {
      if (query.startsWith("INSERT OR IGNORE INTO stats_today")) exec("INSERT INTO stats_today (hour, reply) VALUES (?, ?)", bindings[0], JSON.stringify(stored));
      return exec(query, ...bindings);
    };
    outcomes = new Outcomes(ctx as never, { CONTACT_CURVE: "", ARCHIVE: { put: async () => {} } /* a removal also writes the report cards' withheld list (test/cards-withheld.test.ts) */ } as never);
    await callsToday(5, 5);
    expect(await todayNow()).toEqual(stored);
  });

  it("builds today's figures at most once an hour, a restart included", async () => {
    const builds = () => queries.filter((q) => q.includes("FROM outcome_rows") && q.includes("(record ->> 't') >= ?")).length;
    const db = new DatabaseSync(":memory:");
    restartOn(db);
    await callsToday(5, 5);
    later(HOUR);
    await stats();
    for (let i = 0; i < 11; i++) (later(5 * MINUTE), i === 5 && restartOn(db), await stats());
    expect(builds()).toBe(1);
    later(5 * MINUTE);
    await stats();
    expect(builds()).toBe(2);
  });
});

describe("floored: small cells and the one-hidden rule", () => {
  const cell = (calls: number, operators: number) => ({ calls, contacts: Math.floor(calls / 2), who: new Set(Array.from({ length: operators }, (_, i) => `Q${i}K`)) });
  it("shows every cell when none is under the floor, and an empty one as zeros", () => {
    expect(floored([cell(10, 5), cell(7, 6), undefined])).toEqual([{ calls: 10, contacts: 5 }, { calls: 7, contacts: 3 }, { calls: 0, contacts: 0 }]);
  });
  it("with one of three hidden, also hides the shown cell with the fewest calls", () => {
    expect(floored([cell(20, 5), cell(3, 2), cell(8, 5), undefined])).toEqual([
      { calls: 20, contacts: 10 }, { calls: null, contacts: null }, { calls: null, contacts: null }, { calls: 0, contacts: 0 },
    ]);
  });
  it("with two hidden, hides nothing more", () => {
    expect(floored([cell(20, 5), cell(3, 2), cell(4, 4)])).toEqual([{ calls: 20, contacts: 10 }, { calls: null, contacts: null }, { calls: null, contacts: null }]);
  });
  it("with one hidden and one shown, hides both", () => {
    expect(floored([cell(20, 5), cell(3, 2)])).toEqual([{ calls: null, contacts: null }, { calls: null, contacts: null }]);
  });
});

describe("GET /v0/stats: the gate and the score", () => {
  it("while learning: no call counts for the gate, and the phase says so", async () => {
    await calls(["Q1ABK"]);
    const s = await tomorrow();
    expect(s.gate).toEqual({ callsNeeded: 3000, operatorsNeeded: 150, calls: null, operators: null, phase: "learning" });
    expect(s.score).toEqual({ state: "learning", bandsScored: ["160m", "80m", "40m", "30m", "20m", "17m", "15m", "12m", "10m"], modesScored: ["FT8"] });
  });

  async function testing(operators: string[], oldRule: string[] = []) {
    setUp(CURVE);
    // No estimate for QL1ABD, so its copy carries no score.
    bridge.hearsYou = async (q: { targets: string[] }) => q.targets.map((c) => (c === "QL1ABD" ? null : { h: 0.4, basis: "own" }));
    for (const call of operators) {
      const r = await send("POST", "/v0/score", { v: 1, call, grid: "EN52", band: "20m", mode: "FT8", targets: ["QA1XYJ", "QL1ABD"], keep: true });
      expect(r.status).toBe(200);
    }
    later(60_000);
    const t = nowS();
    await sendRecords(operators.map((c) => record(c, { t, app: oldRule.includes(c) ? "nexus/1.26.0" : "osn-companion/0.2.3" })));
    // Matched with no score; answering a CQ; no score copy before it; a disagreeing pair.
    await sendRecords([record("Q2ABK", { t, dx: "QL1ABD" })]);
    await sendRecords([record("Q2ABK", { t, init: "cq", dx: "QH1AAO" })]);
    await sendRecords([record("Q3ABK", { t, band: "40m" })]);
    await sendRecords([record("Q1ABK", { t, dx: "QL1ABD" }), record("Q1ABK", { t, dx: "QL1ABD", ok: false, logged: false })]);
    const owner = { authorization: `Bearer ${TOKEN}` };
    const held = await (await send("GET", "/v0/outcomes", undefined, owner)).json();
    const notes = await (await send("GET", "/v0/scores", undefined, owner)).json();
    const r = analyse(held as never, notes as never);
    return { want: r.gate, asSent: r.readings.asSent.gate, s: await tomorrow() };
  }

  it("counts only calls from programs on the new `init` rule, as the Gate 0 verdict does", async () => {
    const { want, asSent, s } = await testing(["Q1ABK", "Q2ABK", "Q3ABK", "Q4ABK", "Q5ABK", "Q6ABK", "Q7ABK"], ["Q6ABK", "Q7ABK"]);
    expect(asSent.attempts).toBe(7);
    expect(want.attempts).toBe(5);
    expect(s.gate).toEqual({ callsNeeded: 3000, operatorsNeeded: 150, calls: want.attempts, operators: want.users, phase: "testing" });
    // Paired with a score copy is about records, not the gate: old-rule calls stay in it.
    expect(s.records).toMatchObject({ operators: 7, withScore: 8 });
  });

  it("while testing: counts calls and operators exactly as the Gate 0 analysis does", async () => {
    const { want, s } = await testing(["Q1ABK", "Q2ABK", "Q3ABK", "Q4ABK", "Q5ABK", "Q0TEST"]);
    expect(want.attempts).toBe(5);
    expect(s.gate).toEqual({ callsNeeded: 3000, operatorsNeeded: 150, calls: want.attempts, operators: want.users, phase: "testing" });
    expect(s.score.state).toBe("testing");
    expect(s.records).toMatchObject({ operators: 5, withScore: 6 });
  });

  it("counts the gate's operators by base callsign, every form of Q0TEST left out (decision 116)", async () => {
    // Intake already stores Q1ABK/P as Q1ABK (the same record twice) and Q0TEST/P as Q0TEST;
    // this holds the reply to that, as src/gate0.ts now counts so for records stored before.
    const { want, s } = await testing(["Q1ABK", "Q1ABK/P", "VE3/Q2ABK", "Q3ABK", "Q4ABK", "Q5ABK", "Q0TEST/P"]);
    expect(want.users).toBe(5);
    expect(want.attempts).toBe(5);
    expect(s.gate).toMatchObject({ calls: 5, operators: 5 });
  });

  it("leaves today's calls out of the gate figures", async () => {
    setUp(CURVE);
    bridge.hearsYou = async (q: { targets: string[] }) => q.targets.map(() => ({ h: 0.4, basis: "own" }));
    const who = ops(5);
    for (const call of who) await send("POST", "/v0/score", { v: 1, call, grid: "EN52", band: "20m", mode: "FT8", targets: ["QA1XYJ"], keep: true });
    later(60_000);
    await sendRecords(who.map((c) => record(c, { t: nowS() })));
    expect((await stats()).gate).toMatchObject({ calls: null, operators: null });
  });

  /** Each of `who` asks for a kept score copy, then makes `each` calls it covers; `others` make calls with no copy. */
  async function paired(who: string[], others: string[], each = 1) {
    setUp(CURVE);
    bridge.hearsYou = async (q: { targets: string[] }) => q.targets.map(() => ({ h: 0.4, basis: "own" }));
    for (const call of who) expect((await send("POST", "/v0/score", { v: 1, call, grid: "EN52", band: "20m", mode: "FT8", targets: ["QA1XYJ"], keep: true })).status).toBe(200);
    later(60_000);
    for (const call of who) await sendRecords(Array.from({ length: each }, (_, i) => record(call, { t: nowS() - i })));
    if (others.length) await calls(others);
  }

  it("counts every paired call, several from one operator, and none without a copy", async () => {
    await paired(ops(5), ops(3, "W"), 3);
    expect((await tomorrow()).records).toMatchObject({ operators: 8, calls: 18, withScore: 15 });
  });

  it("leaves out a set-aside operator's paired calls and today's", async () => {
    await paired(ops(6), [], 2);
    const r = await send("POST", "/v0/removal", { call: "Q0ABK" }, { authorization: `Bearer ${TOKEN}` });
    expect(r.status).toBe(200);
    expect((await stats()).records.withScore).toBeNull();
    expect((await tomorrow()).records).toMatchObject({ operators: 5, withScore: 10 });
  });

  it(`withholds withScore while fewer than ${FLOOR} operators made the paired calls, however many sent records`, async () => {
    await paired(ops(4), ops(5, "W"), 3);
    // 12 would be four operators' own count of calls made with a score copy.
    expect((await tomorrow()).records).toMatchObject({ operators: 9, calls: 17, withScore: null });
  });

  it(`withholds gate.calls and gate.operators while fewer than ${FLOOR} operators are counted`, async () => {
    const { want, s } = await testing(["Q1ABK", "Q2ABK", "Q3ABK", "Q4ABK", "Q0TEST"]);
    expect([want.attempts, want.users]).toEqual([4, 4]);
    expect(s.gate).toMatchObject({ calls: null, operators: null });
    expect(s.records).toMatchObject({ operators: null, calls: null, withScore: null, firstDay: null });
  });
});

describe("GET /v0/stats: the feed", () => {
  it("gives the last 60 whole minutes, the reports held and the bands, from the bridge", async () => {
    const thisMinute = Date.now() - (Date.now() % MINUTE);
    const insert = feedDb.prepare("INSERT INTO minutes (minute, spots, duplicates, malformed, connected_ms, lag) VALUES (?, ?, 0, 0, 60000, '[]')");
    for (let m = 1; m <= 70; m++) if (m !== 5) insert.all(thisMinute - m * MINUTE, 1000 + m);
    await (feed as any).storing;
    later(-10 * MINUTE);
    const at = (s: string, r: string, band: string, mode = "FT8") => ({
      sq: ++n, freqHz: 1, band, mode, snrDb: -10, rxTime: nowS(), senderCall: s, senderGrid: "FN42", senderDxcc: 1, receiverCall: r, receiverGrid: "PM95", receiverDxcc: 2,
    });
    await (feed as any).store.add([at("Q1A", "Q1B", "20m"), at("Q1A", "Q2B", "20m"), at("Q2A", "Q1B", "20m", "FT4"), at("Q1A", "Q1B", "40m"), at("Q1A", "Q1B", "9m")]);
    later(10 * MINUTE);
    const f = (await stats()).feed;
    expect(f.connected).toBe(false);
    expect(f.connectedSince).toBeNull();
    expect(f.reportsHeld).toBe(5);
    expect(f.windowMinutes).toBe(10);
    expect(f.perMinute).toHaveLength(60);
    // The minute in progress, and the one just ended (written at the next tick), are not whole yet.
    expect(f.perMinute.at(-1)).toEqual({ minute: new Date(thisMinute - 2 * MINUTE).toISOString().slice(0, 16) + "Z", reports: 1002 });
    expect(f.perMinute[0].minute).toBe(new Date(thisMinute - 61 * MINUTE).toISOString().slice(0, 16) + "Z");
    expect(f.perMinute.at(-4)).toEqual({ minute: new Date(thisMinute - 5 * MINUTE).toISOString().slice(0, 16) + "Z", reports: null });
    expect(f.bands).toEqual([
      { band: "20m", reports: 3, senders: null, receivers: null },
      { band: "40m", reports: 1, senders: null, receivers: null },
      { band: "other", reports: 1, senders: null, receivers: null },
    ]);
  });

  it(`gives a band's senders or receivers only when there are ${FLOOR} of them`, async () => {
    await (feed as any).storing;
    const at = (s: string) => ({
      sq: ++n, freqHz: 1, band: "20m", mode: "FT8", snrDb: -10, rxTime: nowS(), senderCall: s, senderGrid: "FN42", senderDxcc: 1, receiverCall: "Q1B", receiverGrid: "PM95", receiverDxcc: 2,
    });
    await (feed as any).store.add(["Q1A", "Q2A", "Q3A", "Q4A", "Q5A"].map(at));
    expect((await stats()).feed.bands).toEqual([{ band: "20m", reports: 5, senders: 5, receivers: null }]);
  });
});

describe("GET /v0/stats: the feed by hour", () => {
  const HOUR = 3_600_000;
  const spot = (band: string, mode = "FT8", sender = `Q${++n}A`) => ({
    sq: ++n, freqHz: 1, band, mode, snrDb: -10, rxTime: nowS(), senderCall: sender, senderGrid: "FN42", senderDxcc: 1, receiverCall: "Q1B", receiverGrid: "PM95", receiverDxcc: 2,
  });
  /** One batch, as the bridge hands one on each tick. */
  const handOn = (spots: unknown[]) => (feed as any).handOn(spots);
  const at = (h: number, m = 0, s = 0, day = 15) => vi.setSystemTime(Date.UTC(2027, 0, day, h, m, s));
  const hourText = (ms: number) => `${new Date(ms).toISOString().slice(0, 13)}:00Z`;
  const rows = () => feedDb.prepare("SELECT hour, reports FROM band_hours ORDER BY hour").all() as { hour: number; reports: string }[];
  const connected = (from: number, minutes: number) => {
    const insert = feedDb.prepare("INSERT OR REPLACE INTO minutes (minute, spots, duplicates, malformed, connected_ms, lag) VALUES (?, 1, 0, 0, 60000, '[]')");
    for (let m = 0; m < minutes; m++) insert.all(from + m * MINUTE);
  };

  it("gives the last 24 whole UTC hours, oldest first, by band, and never the hour in progress", async () => {
    // The table is empty at 08:00, so counting starts at 09:00.
    at(9, 10);
    handOn([spot("20m"), spot("20m", "FT4"), spot("40m"), spot("9m"), spot("20m")]);
    at(10, 10);
    handOn([spot("40m")]);
    connected(Date.UTC(2027, 0, 15, 9), 60);
    connected(Date.UTC(2027, 0, 15, 10), 30);
    at(11, 0, 10);
    handOn([spot("20m")]);
    // At 11:00:20 the last tick of 10:00 may not have landed: the newest hour is 09:00.
    at(11, 0, 20);
    let p = (await stats()).feed.perHour;
    expect(p.hours).toHaveLength(24);
    expect(p.hours.at(-1)).toEqual({ hour: hourText(Date.UTC(2027, 0, 15, 9)), connectedMinutes: 60 });
    // Past the five-minute memo and the edge cache.
    at(11, 5, 40);
    p = (await stats()).feed.perHour;
    expect(p.hours.map((h: { hour: string }) => h.hour)).toEqual(Array.from({ length: 24 }, (_, i) => hourText(Date.UTC(2027, 0, 14, 11 + i))));
    expect(p.hours.at(-1)).toEqual({ hour: hourText(Date.UTC(2027, 0, 15, 10)), connectedMinutes: 30 });
    expect(p.hours.at(-2)).toEqual({ hour: hourText(Date.UTC(2027, 0, 15, 9)), connectedMinutes: 60 });
    // An hour not recorded is null, never 0.
    expect(p.hours[0]).toEqual({ hour: hourText(Date.UTC(2027, 0, 14, 11)), connectedMinutes: null });
    const nulls = Array(22).fill(null);
    // FT8 and FT4 together; 9m is not on the list; a recorded hour with none is 0.
    expect(p.bands).toEqual([
      { band: "40m", reports: [...nulls, 1, 1] },
      { band: "20m", reports: [...nulls, 3, 0] },
      { band: "other", reports: [...nulls, 1, 0] },
    ]);
    for (const b of p.bands) expect(b.reports).toHaveLength(p.hours.length);
  });

  it("rolls over at each hour and at midnight", async () => {
    at(22, 50, 0, 14);
    setUp();
    at(23, 10, 0, 14);
    handOn([spot("20m")]);
    at(23, 59, 50, 14);
    handOn([spot("20m"), spot("20m")]);
    at(0, 0, 10);
    handOn([spot("40m")]);
    at(1, 5, 40);
    const p = (await stats()).feed.perHour;
    expect(p.hours.slice(-2).map((h: { hour: string }) => h.hour)).toEqual([hourText(Date.UTC(2027, 0, 14, 23)), hourText(Date.UTC(2027, 0, 15, 0))]);
    expect(p.bands.map((b: { band: string; reports: unknown[] }) => [b.band, b.reports.slice(-2)])).toEqual([["40m", [0, 1]], ["20m", [3, 0]]]);
  });

  it("carries the hour's count across a restart of the object; reloading the store adds nothing", async () => {
    at(9, 10);
    handOn([spot("20m"), spot("20m")]);
    await (feed as any).storing;
    at(9, 20);
    feed = new FeedBridge(ctxOver(feedDb) as never, { ARCHIVE: { put: async () => {} } } as never);
    await (feed as any).storing;
    handOn([spot("20m")]);
    await (feed as any).storing;
    at(10, 5, 40);
    expect((await stats()).feed.perHour.bands).toEqual([{ band: "20m", reports: [...Array(23).fill(null), 3] }]);
  });

  it("gives an hour with the feed down and no batches as 0 connected minutes, not null", async () => {
    at(9, 10);
    handOn([spot("20m")]);
    // 10:00 to 11:00: the object ticks every minute, the feed is down, no batch is handed on.
    for (let m = 0; m < 60; m++) {
      at(10, m, 30);
      (feed as any).minute({ minute: Date.UTC(2027, 0, 15, 10, m), spots: 0, duplicates: 0, malformed: 0, connectedMs: 0, lag: [] });
    }
    at(11, 5, 40);
    const p = (await stats()).feed.perHour;
    expect(p.hours.at(-1)).toEqual({ hour: hourText(Date.UTC(2027, 0, 15, 10)), connectedMinutes: 0 });
    expect(p.bands).toEqual([{ band: "20m", reports: [...Array(22).fill(null), 1, 0] }]);
  });

  it("counts nothing until the next hour begins when the table is empty", () => {
    at(8, 30);
    handOn([spot("20m")]);
    expect(rows()).toEqual([]);
    at(9, 0, 10);
    handOn([spot("20m")]);
    expect(rows()).toEqual([{ hour: Date.UTC(2027, 0, 15, 9), reports: JSON.stringify({ "20m": 1 }) }]);
  });

  it("counts a batch the store is too far behind to take", () => {
    at(9, 10);
    (feed as any).waiting = 4;
    handOn([spot("20m"), spot("20m")]);
    expect(JSON.parse(rows()[0]!.reports)).toEqual({ "20m": 2 });
  });

  it("keeps 8 days of hours and no more", () => {
    at(9);
    for (let h = 0; h < 200; h++) {
      vi.setSystemTime(Date.UTC(2027, 0, 15, 9) + h * HOUR);
      (feed as any).waiting = 4;
      handOn([spot("20m")]);
      expect(rows().length).toBeLessThanOrEqual(193);
    }
    const kept = rows();
    expect(kept).toHaveLength(193);
    expect(kept[0]!.hour).toBe(Date.UTC(2027, 0, 15, 9) + 199 * HOUR - 8 * 24 * HOUR);
  });

  it("holds at most one count per listed band, whatever the feed sends", () => {
    at(9, 10);
    (feed as any).waiting = 4;
    const texts = Array.from({ length: 40 }, (_, i) => (i < 17 ? ["2200m", "630m", "160m", "80m", "60m", "40m", "30m", "20m", "17m", "15m", "12m", "10m", "6m", "4m", "2m", "70cm", "23cm"][i]! : `x${i}`));
    handOn(Array.from({ length: 100_000 }, (_, i) => spot(texts[i % 40]!, "FT8", `Q${i}Z`)));
    expect((feed as any).hourly.counts.size).toBeLessThanOrEqual(18);
    const stored = JSON.parse(rows()[0]!.reports) as Record<string, number>;
    expect(Object.keys(stored).length).toBe(18);
    expect(Object.keys(stored).every((k) => texts.slice(0, 17).includes(k) || k === "other")).toBe(true);
    expect(Object.values(stored).every(Number.isInteger)).toBe(true);
    expect(Object.values(stored).reduce((a, b) => a + b, 0)).toBe(100_000);
  });

  it("names no one", async () => {
    at(9, 10);
    handOn([{ ...spot("20m"), senderCall: "QL9ZZD", senderGrid: "JO62qm", receiverCall: "QK9QQV", receiverGrid: "QF56" }]);
    at(10, 5, 40);
    const body = await (await send("GET", "/v0/stats")).text();
    expect(JSON.parse(body).feed.perHour.bands).toHaveLength(1);
    for (const secret of ["QL9ZZD", "QK9QQV", "JO62", "QF56", "14074"]) expect(body).not.toContain(secret);
  });
});

describe("GET /v0/stats: operators by week", () => {
  // 2027-01-15 is a Friday; the Mondays around it are the 11th, 18th and 25th.
  const at = (day: number, h = 8, month = 0) => vi.setSystemTime(Date.UTC(2027, month, day, h));
  let db: DatabaseSync;
  const restart = () => {
    outcomes = new Outcomes(ctxOver(db) as never, { CONTACT_CURVE: "", ARCHIVE: { put: async () => {} } /* a removal also writes the report cards' withheld list (test/cards-withheld.test.ts) */ } as never);
    (globalThis as { caches?: unknown }).caches = { default: fakeCache() };
  };
  const weekRows = () => db.prepare("SELECT week, operators FROM stats_weeks ORDER BY week").all();
  const removal = (method: string, call: string) => send(method, "/v0/removal", { call }, { authorization: `Bearer ${TOKEN}` });
  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    restart();
  });

  it("stores the count as of Monday 00:00 UTC", async () => {
    await calls(ops(6));
    at(18);
    const r = (await stats()).records;
    expect(r.operatorsByWeek.at(-1)).toEqual({ week: "2027-01-18", operators: 6 });
    expect(r.operators).toBe(6);
  });

  it("first built on a Wednesday, counts as of that Monday", async () => {
    await calls(ops(5));
    at(19, 10);
    // Stored on Tuesday: one call made that day, one dated the Sunday before.
    await calls(["Q0ABW"]);
    await calls(["Q1ABW"], { t: Date.UTC(2027, 0, 17, 12) / 1000 });
    at(20);
    const r = (await stats()).records;
    expect(r.operatorsByWeek).toEqual([{ week: "2027-01-18", operators: 5 }]);
    // The midnight count takes both.
    expect(r.operators).toBe(7);
  });

  it("stores each week's figure once: a late record, a removal, an undo and a restart leave it as it was", async () => {
    await calls(ops(6));
    at(18);
    const first = (await stats()).records;
    expect(first.operatorsByWeek).toEqual([{ week: "2027-01-18", operators: 6 }]);
    at(18, 10);
    await calls(["Q0ABW"], { t: Date.UTC(2027, 0, 17, 12) / 1000 });
    expect((await removal("POST", "Q0ABK")).status).toBe(200);
    at(19);
    expect((await stats()).records).toMatchObject({ operatorsByWeek: [{ week: "2027-01-18", operators: 6 }] });
    expect((await removal("POST", "Q1ABK")).status).toBe(200);
    expect((await removal("DELETE", "Q1ABK")).status).toBe(200);
    at(21);
    restart();
    expect((await stats()).records).toMatchObject({ operatorsByWeek: [{ week: "2027-01-18", operators: 6 }] });
    // The next Monday counts Q0ABW and leaves out the set-aside Q0ABK.
    at(25);
    const r = (await stats()).records;
    expect(r.operatorsByWeek).toEqual([{ week: "2027-01-18", operators: 6 }, { week: "2027-01-25", operators: 6 }]);
    expect(weekRows()).toHaveLength(2);
  });

  it(`is null under ${FLOOR}, counted by base callsign, without Q0TEST or a set-aside operator`, async () => {
    await calls([...ops(4), "Q0ABK/P", "W9/Q1ABK", "Q0TEST"]);
    at(18);
    expect((await stats()).records).toMatchObject({ operators: null, operatorsByWeek: [{ week: "2027-01-18", operators: null }] });
    // The midnight count has the same floor.
    at(19, 0);
    expect((await stats()).records.operators).toBeNull();
    at(19);
    await calls(["Q5ABW", "Q6ABN"]);
    expect((await removal("POST", "Q6ABN")).status).toBe(200);
    at(25);
    expect((await stats()).records).toMatchObject({ operators: 5, operatorsByWeek: [{ week: "2027-01-18", operators: null }, { week: "2027-01-25", operators: 5 }] });
  });

  it("makes one row a week however often it is asked, none for an earlier Monday, and leaves a week with no build out", async () => {
    await calls(ops(5));
    for (let h = 0; h < 30; h++) (vi.setSystemTime(Date.UTC(2027, 0, 15, 8) + h * 3_600_000), restart(), await stats(), await outcomes.alarm());
    expect(weekRows()).toEqual([{ week: Date.UTC(2027, 0, 11), operators: null }]);
    // Nothing is built in the week of the 18th.
    at(1, 8, 1);
    const r = (await stats()).records;
    expect(r.operatorsByWeek).toEqual([{ week: "2027-01-11", operators: null }, { week: "2027-02-01", operators: 5 }]);
  });

  it("gives at most the last 52 weeks, oldest first", async () => {
    for (let w = 0; w < 60; w++) (vi.setSystemTime(Date.UTC(2027, 0, 18) + w * 7 * DAY), await outcomes.alarm());
    const weeks = (await stats()).records.operatorsByWeek.map((e: { week: string }) => e.week);
    expect(weeks).toHaveLength(52);
    expect(weeks[0]).toBe(new Date(Date.UTC(2027, 0, 18) + 8 * 7 * DAY).toISOString().slice(0, 10));
    expect(weeks).toEqual([...weeks].sort());
  }, 30_000); // each of the 60 alarms also hashes 168 hours of decision 118's chain

  it("is stored by the hourly alarm with no request made", async () => {
    await calls(ops(5));
    at(18, 0);
    await outcomes.alarm();
    expect(weekRows()).toEqual([{ week: Date.UTC(2027, 0, 18), operators: 5 }]);
  });
});

describe("GET /v0/stats: serving", () => {
  it("is built at most once in five minutes, and a repeat reaches neither object", async () => {
    await calls(ops(5));
    nextDay();
    const builds = () => queries.filter((q) => q.includes("FROM station_rows") && q.includes("DISTINCT")).length;
    const feedBuilds = () => queries.filter((q) => q.startsWith("SELECT minute, spots FROM minutes")).length;
    // Calls on either object, whether or not it then builds anything.
    const [o, f] = [vi.spyOn(outcomes, "stats"), vi.spyOn(feed, "stats")];
    const reaches = () => o.mock.calls.length + f.mock.calls.length;
    const first = await send("GET", "/v0/stats");
    expect(first.headers.get("cache-control")).toBe("public, max-age=300");
    const a = await first.json();
    expect(reaches()).toBe(2);
    later(299_000);
    const b = await (await send("GET", "/v0/stats?x=1")).json();
    expect(b).toEqual(a);
    expect([reaches(), builds(), feedBuilds()]).toEqual([2, 1, 1]);
    later(1_000);
    await stats();
    // The records and gate are stored for the day (test/stats-daily.test.ts): taken again, not built.
    expect([reaches(), builds(), feedBuilds()]).toEqual([4, 1, 2]);
  });

  it("does not keep a reply with a failed section", async () => {
    bridge.stats = () => { throw new Error("bridge down"); };
    expect((await stats()).feed).toBeNull();
    bridge.stats = () => feed.stats();
    expect((await stats()).feed).not.toBeNull();
  });

  it("answers 200 with a null section when one object fails", async () => {
    await calls(["Q1ABK"]);
    bridge.stats = () => { throw new Error("bridge down"); };
    const s = await tomorrow();
    expect(s.feed).toBeNull();
    expect(s.records).toMatchObject({ operators: null, calls: null });
    setUp();
    env.OUTCOMES = { getByName: () => ({ stats: async () => { throw new Error("outcomes down"); } }) } as never;
    const t = await stats();
    expect([t.records, t.gate]).toEqual([null, null]);
    expect(t.feed.reportsHeld).toBe(0);
    expect(t.score.state).toBe("learning");
  });

  it("gives null for the records and gate while the midnight's figures are being built, does not keep that reply, and gives them once built", async () => {
    await calls(ops(5));
    nextDay();
    (outcomes as any).callsPerPage = 1;
    const s = await stats();
    expect([s.records, s.gate]).toEqual([null, null]);
    expect(s.feed).not.toBeNull();
    expect(valid(schema, s)).toBe(true);
    for (let i = 0; i < 6; i++) await outcomes.alarm();
    const t = await stats();
    expect(t.records).toMatchObject({ operators: 5, calls: 5 });
    expect(t.gate).not.toBeNull();
  });

  it("carries the CORS header, and an owner-only route still has none", async () => {
    const r = await send("GET", "/v0/stats", undefined, { origin: "https://example.org" });
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    const pre = await send("OPTIONS", "/v0/stats");
    expect(pre.headers.get("access-control-allow-methods")).toBe("GET");
    const owner = await send("GET", "/v0/outcomes", undefined, { authorization: `Bearer ${TOKEN}` });
    expect(owner.status).toBe(200);
    expect(owner.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("has exactly the keys of examples/v0/stats-reply.json, and is valid against its schema", async () => {
    await calls(ops(5));
    vi.setSystemTime(Date.UTC(2027, 0, 15, 9, 10));
    (feed as any).handOn([{ sq: 2, freqHz: 1, band: "40m", mode: "FT8", snrDb: -1, rxTime: nowS(), senderCall: "Q1A", senderGrid: "FN42", senderDxcc: 1, receiverCall: "Q1B", receiverGrid: "PM95", receiverDxcc: 2 }]);
    nextDay();
    await (feed as any).storing;
    await (feed as any).store.add([{ sq: 1, freqHz: 1, band: "20m", mode: "FT8", snrDb: -1, rxTime: nowS(), senderCall: "Q1A", senderGrid: "FN42", senderDxcc: 1, receiverCall: "Q1B", receiverGrid: "PM95", receiverDxcc: 2 }]);
    const keys = (v: unknown, at = ""): string[] =>
      Array.isArray(v) ? [...new Set(v.flatMap((x) => keys(x, `${at}[]`)))]
      : v !== null && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => [`${at}.${k}`, ...keys(x, `${at}.${k}`)])
      : [];
    const reply = await stats();
    expect(keys(reply).sort()).toEqual(keys(example).sort());
    expect(valid(schema, reply)).toBe(true);
  });

  it("refuses other methods", async () => {
    expect((await send("POST", "/v0/stats", {})).status).toBe(405);
  });

  // The feed's terms ask for one credit line where users see figures from it (decision 108 ended 2026-12-07).
  it("credits PSK Reporter with the score reply's attribution, in /v0/stats and /status, even with no feed section", async () => {
    const { default: scoreExample } = await import("../examples/v0/score-reply.json");
    expect((await stats()).attribution).toBe(scoreExample.attribution);
    const status = await send("GET", "/status");
    expect(status.status).toBe(200);
    expect(((await status.json()) as { attribution: string }).attribution).toBe(scoreExample.attribution);
    setUp();
    bridge.stats = () => { throw new Error("bridge down"); };
    const reply = await stats();
    expect(reply.feed).toBeNull();
    expect(reply.attribution).toBe(scoreExample.attribution);
  });

  it("a midnight's reply with the figures of the midnight before is kept no longer than any other, and the new ones follow", async () => {
    vi.setSystemTime(Date.UTC(2027, 0, 14, 8));
    await calls(ops(6));
    vi.setSystemTime(Date.UTC(2027, 0, 15, 8));
    const { today: _, operatorsByWeek: __, ...before } = (await stats()).records;
    expect(before).toMatchObject({ calls: 6, contacts: 6 });
    await calls(ops(7, "W"));
    // Midnight, and the build's first step.
    vi.setSystemTime(Date.UTC(2027, 0, 16));
    (outcomes as unknown as { callsPerPage: number }).callsPerPage = 1;
    await outcomes.alarm();
    later(1000);
    const during = await stats();
    expect(valid(schema, during)).toBe(true);
    expect(during.records).toMatchObject({ ...before, today: { asOf: Date.UTC(2027, 0, 16) / 1000 } });
    expect(during.asOf).toBe(nowS());
    expect(during.records.byDay.at(-1).day).toBe("2027-01-14");
    for (let k = 0; k < 20; k++) await outcomes.alarm();
    // The object gives the new ones as soon as it has them; the edge once its five minutes are over.
    expect((outcomes.stats() as any).records).toMatchObject({ calls: 13 });
    later(5 * MINUTE - 1);
    expect((await stats()).records.calls).toBe(6);
    later(1);
    const after = await stats();
    expect(after.records).toMatchObject({ calls: 13 });
    expect(after.records.byDay.at(-1)).toEqual({ day: "2027-01-15", calls: 7, contacts: 7 });
  });
});
