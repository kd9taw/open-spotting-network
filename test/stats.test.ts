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
    storage: { sql, getAlarm: async () => null, setAlarm: async () => {} },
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
  outcomes = new Outcomes(ctxOver(new DatabaseSync(":memory:")) as never, { CONTACT_CURVE: curve } as never);
  feedDb = new DatabaseSync(":memory:");
  feed = new FeedBridge(ctxOver(feedDb) as never, { ARCHIVE: { put: async () => {} } } as never);
  bridge = { hearsYou: async () => [], stats: () => feed.stats() };
  env = {
    OUTCOMES: { getByName: () => outcomes },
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
  me: "EN52", dx: "JA1XYZ", snr: -14, snrAge: 30, ntx: 4, init: "me", p: null, shown: null, ok: true, logged: true, ...over,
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
const ops = (k: number, prefix = "K") => Array.from({ length: k }, (_, i) => `${prefix}${i}ABC`);

describe("GET /v0/stats: records", () => {
  it("gives the totals", async () => {
    await calls(ops(5));
    await calls(["K1ABC"], { ok: false, logged: false });
    await send("POST", "/v0/station", { v: 1, call: "K2ABC", powerW: 100, antenna: null, grid: "EN52" });
    const r = (await tomorrow()).records;
    expect(r).toMatchObject({ operators: 5, calls: 6, contacts: 5, withScore: 0, stations: 1, firstDay: "2027-01-15" });
  });

  it(`withholds calls, contacts and withScore while fewer than ${FLOOR} operators sent records`, async () => {
    await calls(ops(4));
    await send("POST", "/v0/station", { v: 1, call: "K2ABC", powerW: 100, antenna: null, grid: "EN52" });
    const s = await tomorrow();
    // firstDay too: with one operator it is that person's first day on the air.
    expect(s.records).toMatchObject({ operators: 4, calls: null, contacts: null, withScore: null, stations: 1, firstDay: null });
    expect(s.gate).toMatchObject({ calls: null, operators: 0 });
  });

  it("leaves Q0TEST out everywhere", async () => {
    await calls(["Q0TEST", "Q0TEST/P", "K1ABC"]);
    await send("POST", "/v0/station", { v: 1, call: "Q0TEST", powerW: 100, antenna: null, grid: "EN52" });
    const r = (await tomorrow()).records;
    expect(r).toMatchObject({ operators: 1, calls: null, contacts: null, stations: 0 });
  });

  it("counts a base callsign once across its /P forms", async () => {
    await calls(["K1ABC", "K1ABC/P", "W9/K1ABC"]);
    expect((await tomorrow()).records.operators).toBe(1);
  });

  it("does not count a set-aside operator", async () => {
    await calls(ops(6));
    const r = await send("POST", "/v0/removal", { call: "K1ABC" }, { authorization: `Bearer ${TOKEN}` });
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
    await calls(ops(5), { band: "K9ZZQ" });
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
    await calls(["W1ABC"], { t: nowS() + 500 });
    await calls(ops(5), { t: nowS() - 86400 });
    await calls(ops(5, "N"), { t: nowS() - 60 });
    await calls(ops(5, "N"), { t: nowS() - 120 });
    // Nothing stored today is counted yet.
    expect((await stats()).records).toMatchObject({ operators: 0, calls: null });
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
    await calls(["K9ZZQ", "K9ZZQ/P"], { dx: "JA9QQZ", me: "FN31" });
    await send("POST", "/v0/station", { v: 1, call: "K9ZZQ", powerW: 100, antenna: null, grid: "FN31pr" }, { "cf-connecting-ip": "198.51.100.77" });
    nextDay();
    await (feed as any).storing;
    await (feed as any).store.add([
      { sq: 1, freqHz: 14074000, band: "20m", mode: "FT8", snrDb: -10, rxTime: nowS(), senderCall: "DL9ZZZ", senderGrid: "JO62qm", senderDxcc: 230, receiverCall: "VK9QQQ", receiverGrid: "QF56", receiverDxcc: 150 },
    ]);
    const body = await (await send("GET", "/v0/stats")).text();
    for (const secret of ["K9ZZQ", "JA9QQZ", "FN31", "198.51.100", "DL9ZZZ", "VK9QQQ", "JO62", "QF56", "Q0TEST", "nexus"]) expect(body).not.toContain(secret);
    expect(JSON.parse(body).feed.bands).toEqual([{ band: "20m", reports: 1, senders: null, receivers: null }]);
  });
});

describe("GET /v0/stats: today so far", () => {
  const HOUR = 3_600_000;
  const hourS = () => Math.floor(Date.now() / HOUR) * 3600;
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
    outcomes = new Outcomes(ctxOver(db) as never, { CONTACT_CURVE: "" } as never);
    (globalThis as { caches?: unknown }).caches = { default: fakeCache() };
  }

  it("never has an operator count for today, at any level of activity", async () => {
    for (const k of [0, 4, 5, 30]) {
      setUp();
      vi.setSystemTime(Date.UTC(2027, 0, 15, 8));
      await calls(ops(k));
      later(HOUR);
      expect(Object.keys((await stats()).records.today).sort()).toEqual(["asOf", "calls", "contacts"]);
    }
  });

  it(`withholds calls and contacts today while fewer than ${FLOOR} operators called today`, async () => {
    await calls(ops(4));
    later(HOUR);
    expect((await stats()).records.today).toEqual({ asOf: hourS(), calls: null, contacts: null });
  });

  it(`withholds today unless ${FLOOR} callsigns and ${FLOOR} sender markers made the calls`, async () => {
    // Five callsigns from four addresses: one address may hold any number of made-up callsigns.
    await callsFrom(ops(5), ["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4", "192.0.2.4"]);
    later(HOUR);
    expect((await stats()).records.today).toEqual({ asOf: hourS(), calls: null, contacts: null });
    // Five addresses, four callsigns.
    setUp();
    vi.setSystemTime(Date.UTC(2027, 0, 15, 8));
    await callsFrom(["K0ABC", "K1ABC", "K2ABC", "K3ABC", "K3ABC/P"], ["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4", "192.0.2.5"]);
    later(HOUR);
    expect((await stats()).records.today).toEqual({ asOf: hourS(), calls: null, contacts: null });
    // Five of each.
    setUp();
    vi.setSystemTime(Date.UTC(2027, 0, 15, 8));
    await callsFrom(ops(5), ["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4", "192.0.2.5"]);
    later(HOUR);
    expect((await stats()).records.today).toEqual({ asOf: hourS(), calls: 10, contacts: 10 });
  });

  it("gives calls and contacts today to the nearest 10, a 5 rounding up", async () => {
    for (const [k, ok, want] of [[5, 5, [10, 10]], [14, 4, [10, 0]], [15, 15, [20, 20]], [24, 15, [20, 20]], [25, 14, [30, 10]]] as const) {
      setUp();
      vi.setSystemTime(Date.UTC(2027, 0, 15, 8));
      await callsToday(k, ok);
      later(HOUR);
      expect((await stats()).records.today).toEqual({ asOf: hourS(), calls: want[0], contacts: want[1] });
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
      await calls([`N${i}ABC`], { t: Math.floor(Date.UTC(2027, 0, 15, 8, 59) / 1000) });
      await calls([`L${i}ABC`], { t: nowS() + 590 });
      const s = await stats();
      expect({ records: s.records, gate: s.gate }).toEqual({ records: first.records, gate: first.gate });
    }
    // 09:59:30, then into the next hour.
    later(4 * MINUTE);
    expect((await stats()).records).toEqual(first.records);
    later(60_000);
    const next = (await stats()).records;
    // 60 calls by K0-K4, 11 by N1-N11 and 9 by L1-L9 (L10 and L11 are dated after 10:00): 80.
    expect(next.today).toEqual({ asOf: hourS(), calls: 80, contacts: 80 });
    // The all-time count stays at midnight: nobody had called before today.
    expect(next.operators).toBe(0);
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
    await calls(["K9PRB"], { t: Math.floor(Date.UTC(2027, 0, 15, 0, 0, 5) / 1000) });
    for (let i = 0; i < 7; i++) (later(5 * MINUTE), expect(await stats()).toMatchObject({ records: before.records, gate: before.gate }));
    vi.setSystemTime(Date.UTC(2027, 0, 15, 10, 0, 30));
    const after = (await stats()).records;
    const { today: t0, ...rest0 } = before.records;
    const { today: t1, ...rest1 } = after;
    expect(rest1).toEqual(rest0);
    expect(Object.keys(t1).sort()).toEqual(["asOf", "calls", "contacts"]);
    // Calls rise with any record, whoever sent it, so the rise says nothing about K9PRB.
    expect(t1).toEqual({ asOf: t0.asOf + 3600, calls: 20, contacts: 10 });
  });

  it("keeps the all-time operators at the midnight cut, as main has it", async () => {
    vi.setSystemTime(Date.UTC(2027, 0, 14, 8));
    await calls(ops(5, "W"));
    vi.setSystemTime(Date.UTC(2027, 0, 15, 8, 10));
    await calls(["N0ABC", "N1ABC", "W0ABC"]);
    // Yesterday's call sent today.
    await calls(["L0ABC"], { t: Math.floor(Date.UTC(2027, 0, 14, 23) / 1000) });
    later(20 * MINUTE);
    expect((await stats()).records).toMatchObject({ operators: 5, calls: 5, today: { calls: null, contacts: null } });
    vi.setSystemTime(Date.UTC(2027, 0, 15, 9, 0, 30));
    expect((await stats()).records).toMatchObject({ operators: 5, calls: 5, contacts: 5 });
    vi.setSystemTime(Date.UTC(2027, 0, 15, 23, 59));
    expect((await stats()).records.operators).toBe(5);
    // Past the five-minute memo and the edge cache.
    vi.setSystemTime(Date.UTC(2027, 0, 16, 0, 5));
    expect((await stats()).records.operators).toBe(8);
  });

  it("leaves Q0TEST and a set-aside operator out of today", async () => {
    await callsToday(13, 13);
    await calls(["Q0TEST", "Q0TEST/P"]);
    later(HOUR);
    // 13 calls: 10. With Q0TEST's two it would be 20.
    expect((await stats()).records.today).toMatchObject({ calls: 10 });
    expect((await send("POST", "/v0/removal", { call: "K0ABC" }, { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    later(HOUR);
    expect((await stats()).records.today).toMatchObject({ calls: null, contacts: null });
  });

  it("keeps today's reply through a removal, an undo and a restart in the same hour", async () => {
    const db = new DatabaseSync(":memory:");
    restartOn(db);
    await callsToday(5, 5);
    vi.setSystemTime(Date.UTC(2027, 0, 15, 9, 0, 30));
    const first = await stats();
    expect(first.records.today).toEqual({ asOf: hourS(), calls: 10, contacts: 10 });
    // 09:20 a removal leaves four operators today; 09:40 the object restarts.
    vi.setSystemTime(Date.UTC(2027, 0, 15, 9, 20));
    expect((await send("POST", "/v0/removal", { call: "K0ABC" }, { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    vi.setSystemTime(Date.UTC(2027, 0, 15, 9, 40));
    restartOn(db);
    expect((await stats()).records).toEqual(first.records);
    // The next hour shows it.
    vi.setSystemTime(Date.UTC(2027, 0, 15, 10, 0, 30));
    const held = await stats();
    expect(held.records.today).toEqual({ asOf: hourS(), calls: null, contacts: null });
    // 10:20 the removal is undone; 10:40 a restart. The reply stays until 11:00.
    vi.setSystemTime(Date.UTC(2027, 0, 15, 10, 20));
    expect((await send("DELETE", "/v0/removal", { call: "K0ABC" }, { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    vi.setSystemTime(Date.UTC(2027, 0, 15, 10, 40));
    restartOn(db);
    expect((await stats()).records).toEqual(held.records);
    vi.setSystemTime(Date.UTC(2027, 0, 15, 11, 0, 30));
    expect((await stats()).records.today).toEqual({ asOf: hourS(), calls: 10, contacts: 10 });
  });

  it("names no one: no callsign, locator, address or sender marker in the reply", async () => {
    const who = ["K9ZZQ", "W9ZZQ", "N9ZZQ", "AA9ZZQ", "KB9ZZQ/P"];
    for (const [i, c] of who.entries()) await send("POST", "/v0/outcome", { records: [record(c, { dx: "JA9QQZ", me: "FN31" })] }, { "cf-connecting-ip": `192.0.2.${i + 1}` });
    // Held under the base callsign.
    const markers = who.map((c) => outcomes.exportCall(c.replace("/P", "")).outcomes[0]!.from);
    expect(new Set(markers).size).toBe(5);
    later(HOUR);
    const body = await (await send("GET", "/v0/stats")).text();
    expect(JSON.parse(body).records.today).toMatchObject({ calls: 10 });
    for (const secret of ["ZZQ", "JA9QQZ", "FN31", "192.0.2", "nexus", ...markers]) expect(body).not.toContain(secret);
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
    outcomes = new Outcomes(ctx as never, { CONTACT_CURVE: "" } as never);
    await callsToday(5, 5);
    expect((await stats()).records.today).toEqual(stored);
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
  const cell = (calls: number, operators: number) => ({ calls, contacts: Math.floor(calls / 2), who: new Set(Array.from({ length: operators }, (_, i) => `K${i}A`)) });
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
    await calls(["K1ABC"]);
    const s = await tomorrow();
    expect(s.gate).toEqual({ callsNeeded: 1000, operatorsNeeded: 25, calls: null, operators: 0, phase: "learning" });
    expect(s.score).toEqual({ state: "learning", bandsScored: ["160m", "80m", "40m", "30m", "20m", "17m", "15m", "12m", "10m"], modesScored: ["FT8"] });
  });

  async function testing(operators: string[], oldRule: string[] = []) {
    setUp(CURVE);
    // No estimate for DL1ABC, so its copy carries no score.
    bridge.hearsYou = async (q: { targets: string[] }) => q.targets.map((c) => (c === "DL1ABC" ? null : { h: 0.4, basis: "own" }));
    for (const call of operators) {
      const r = await send("POST", "/v0/score", { v: 1, call, grid: "EN52", band: "20m", mode: "FT8", targets: ["JA1XYZ", "DL1ABC"], keep: true });
      expect(r.status).toBe(200);
    }
    later(60_000);
    const t = nowS();
    await sendRecords(operators.map((c) => record(c, { t, app: oldRule.includes(c) ? "nexus/1.26.0" : "osn-companion/0.2.3" })));
    // Matched with no score; answering a CQ; no score copy before it; a disagreeing pair.
    await sendRecords([record("K2ABC", { t, dx: "DL1ABC" })]);
    await sendRecords([record("K2ABC", { t, init: "cq", dx: "OH1AAA" })]);
    await sendRecords([record("K3ABC", { t, band: "40m" })]);
    await sendRecords([record("K1ABC", { t, dx: "DL1ABC" }), record("K1ABC", { t, dx: "DL1ABC", ok: false, logged: false })]);
    const owner = { authorization: `Bearer ${TOKEN}` };
    const held = await (await send("GET", "/v0/outcomes", undefined, owner)).json();
    const notes = await (await send("GET", "/v0/scores", undefined, owner)).json();
    const r = analyse(held as never, notes as never);
    return { want: r.gate, asSent: r.readings.asSent.gate, s: await tomorrow() };
  }

  it("counts only calls from programs on the new `init` rule, as the Gate 0 verdict does", async () => {
    const { want, asSent, s } = await testing(["K1ABC", "K2ABC", "K3ABC", "K4ABC", "K5ABC", "K6ABC", "K7ABC"], ["K6ABC", "K7ABC"]);
    expect(asSent.attempts).toBe(7);
    expect(want.attempts).toBe(5);
    expect(s.gate).toEqual({ callsNeeded: 1000, operatorsNeeded: 25, calls: want.attempts, operators: want.users, phase: "testing" });
    // Paired with a score copy is about records, not the gate: old-rule calls stay in it.
    expect(s.records).toMatchObject({ operators: 7, withScore: 8 });
  });

  it("while testing: counts calls and operators exactly as the Gate 0 analysis does", async () => {
    const { want, s } = await testing(["K1ABC", "K2ABC", "K3ABC", "K4ABC", "K5ABC", "Q0TEST"]);
    expect(want.attempts).toBe(5);
    expect(s.gate).toEqual({ callsNeeded: 1000, operatorsNeeded: 25, calls: want.attempts, operators: want.users, phase: "testing" });
    expect(s.score.state).toBe("testing");
    expect(s.records).toMatchObject({ operators: 5, withScore: 6 });
  });

  it("leaves today's calls out of the gate figures", async () => {
    setUp(CURVE);
    bridge.hearsYou = async (q: { targets: string[] }) => q.targets.map(() => ({ h: 0.4, basis: "own" }));
    const who = ops(5);
    for (const call of who) await send("POST", "/v0/score", { v: 1, call, grid: "EN52", band: "20m", mode: "FT8", targets: ["JA1XYZ"], keep: true });
    later(60_000);
    await sendRecords(who.map((c) => record(c, { t: nowS() })));
    expect((await stats()).gate).toMatchObject({ calls: null, operators: 0 });
  });

  /** Each of `who` asks for a kept score copy, then makes `each` calls it covers; `others` make calls with no copy. */
  async function paired(who: string[], others: string[], each = 1) {
    setUp(CURVE);
    bridge.hearsYou = async (q: { targets: string[] }) => q.targets.map(() => ({ h: 0.4, basis: "own" }));
    for (const call of who) expect((await send("POST", "/v0/score", { v: 1, call, grid: "EN52", band: "20m", mode: "FT8", targets: ["JA1XYZ"], keep: true })).status).toBe(200);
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
    const r = await send("POST", "/v0/removal", { call: "K0ABC" }, { authorization: `Bearer ${TOKEN}` });
    expect(r.status).toBe(200);
    expect((await stats()).records.withScore).toBeNull();
    expect((await tomorrow()).records).toMatchObject({ operators: 5, withScore: 10 });
  });

  it(`withholds withScore while fewer than ${FLOOR} operators made the paired calls, however many sent records`, async () => {
    await paired(ops(4), ops(5, "W"), 3);
    // 12 would be four operators' own count of calls made with a score copy.
    expect((await tomorrow()).records).toMatchObject({ operators: 9, calls: 17, withScore: null });
  });

  it(`withholds gate.calls while fewer than ${FLOOR} operators are counted`, async () => {
    const { want, s } = await testing(["K1ABC", "K2ABC", "K3ABC", "Q0TEST"]);
    expect(want.attempts).toBe(3);
    expect(s.gate).toMatchObject({ calls: null, operators: 3 });
    expect(s.records).toMatchObject({ operators: 3, calls: null, withScore: null, firstDay: null });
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
    await (feed as any).store.add([at("A1A", "B1B", "20m"), at("A1A", "B2B", "20m"), at("A2A", "B1B", "20m", "FT4"), at("A1A", "B1B", "40m"), at("A1A", "B1B", "9m")]);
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
      sq: ++n, freqHz: 1, band: "20m", mode: "FT8", snrDb: -10, rxTime: nowS(), senderCall: s, senderGrid: "FN42", senderDxcc: 1, receiverCall: "B1B", receiverGrid: "PM95", receiverDxcc: 2,
    });
    await (feed as any).store.add(["A1A", "A2A", "A3A", "A4A", "A5A"].map(at));
    expect((await stats()).feed.bands).toEqual([{ band: "20m", reports: 5, senders: 5, receivers: null }]);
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
    expect([reaches(), builds(), feedBuilds()]).toEqual([4, 2, 2]);
  });

  it("does not keep a reply with a failed section", async () => {
    bridge.stats = () => { throw new Error("bridge down"); };
    expect((await stats()).feed).toBeNull();
    bridge.stats = () => feed.stats();
    expect((await stats()).feed).not.toBeNull();
  });

  it("answers 200 with a null section when one object fails", async () => {
    await calls(["K1ABC"]);
    bridge.stats = () => { throw new Error("bridge down"); };
    const s = await tomorrow();
    expect(s.feed).toBeNull();
    expect(s.records.operators).toBe(1);
    setUp();
    env.OUTCOMES = { getByName: () => ({ stats: async () => { throw new Error("outcomes down"); } }) } as never;
    const t = await stats();
    expect([t.records, t.gate]).toEqual([null, null]);
    expect(t.feed.reportsHeld).toBe(0);
    expect(t.score.state).toBe("learning");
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

  it("has exactly the keys of examples/v0/stats-reply.json", async () => {
    await calls(ops(5));
    nextDay();
    await (feed as any).storing;
    await (feed as any).store.add([{ sq: 1, freqHz: 1, band: "20m", mode: "FT8", snrDb: -1, rxTime: nowS(), senderCall: "A1A", senderGrid: "FN42", senderDxcc: 1, receiverCall: "B1B", receiverGrid: "PM95", receiverDxcc: 2 }]);
    const keys = (v: unknown, at = ""): string[] =>
      Array.isArray(v) ? [...new Set(v.flatMap((x) => keys(x, `${at}[]`)))]
      : v !== null && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => [`${at}.${k}`, ...keys(x, `${at}.${k}`)])
      : [];
    expect(keys(await stats()).sort()).toEqual(keys(example).sort());
  });

  it("refuses other methods", async () => {
    expect((await send("POST", "/v0/stats", {})).status).toBe(405);
  });
});
