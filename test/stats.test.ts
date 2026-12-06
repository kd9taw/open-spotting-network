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

function setUp(curve = "") {
  queries = [];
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
  v: 1, kind: "call", call, app: "nexus/1.2.3", t: nowS() - 60 - (++n % 1000), band: "20m", mode: "FT8",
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
const calls = (who: string[], over: Record<string, unknown> = {}) => sendRecords(who.map((c) => record(c, over)));
const ops = (k: number, prefix = "K") => Array.from({ length: k }, (_, i) => `${prefix}${i}ABC`);

describe("GET /v0/stats: records", () => {
  it("gives the totals", async () => {
    await calls(ops(5));
    await calls(["K1ABC"], { ok: false, logged: false });
    await send("POST", "/v0/station", { v: 1, call: "K2ABC", powerW: 100, antenna: null, grid: "EN52" });
    const r = (await stats()).records;
    expect(r).toMatchObject({ operators: 5, calls: 6, contacts: 5, withScore: 0, stations: 1, firstDay: "2027-01-15" });
  });

  it(`withholds calls, contacts and withScore while fewer than ${FLOOR} operators sent records`, async () => {
    await calls(ops(4));
    await send("POST", "/v0/station", { v: 1, call: "K2ABC", powerW: 100, antenna: null, grid: "EN52" });
    const s = await stats();
    expect(s.records).toMatchObject({ operators: 4, calls: null, contacts: null, withScore: null, stations: 1, firstDay: "2027-01-15" });
    expect(s.gate).toMatchObject({ calls: 0, operators: 0 });
  });

  it("leaves Q0TEST out everywhere", async () => {
    await calls(["Q0TEST", "Q0TEST/P", "K1ABC"]);
    await send("POST", "/v0/station", { v: 1, call: "Q0TEST", powerW: 100, antenna: null, grid: "EN52" });
    const r = (await stats()).records;
    expect(r).toMatchObject({ operators: 1, calls: null, contacts: null, stations: 0 });
  });

  it("counts a base callsign once across its /P forms", async () => {
    await calls(["K1ABC", "K1ABC/P", "W9/K1ABC"]);
    expect((await stats()).records.operators).toBe(1);
  });

  it("does not count a set-aside operator", async () => {
    await calls(ops(6));
    const r = await send("POST", "/v0/removal", { call: "K1ABC" }, { authorization: `Bearer ${TOKEN}` });
    expect(r.status).toBe(200);
    expect((await stats()).records).toMatchObject({ operators: 5, calls: 5 });
  });

  it(`gives a band's figures only when ${FLOOR} operators made them`, async () => {
    expect(FLOOR).toBe(5);
    await calls(ops(4), { band: "40m" });
    await calls(ops(5, "W"), { band: "20m" });
    await calls(ops(5, "W"), { band: "20m", ok: false, logged: false });
    await calls(ops(5, "N"), { band: "10m" });
    const { byBand } = (await stats()).records;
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
    expect((await stats()).records.byBand.map((b: { band: string }) => b.band)).toEqual(["160m", "10m", "6m", "other"]);
  });

  it(`gives a day's figures only when ${FLOOR} operators made them, and every one of the last 30 days`, async () => {
    const day = (ago: number) => nowS() - ago * 86400;
    await calls(ops(5), { t: day(2) });
    await calls(ops(4, "W"), { t: day(1) });
    await calls(ops(5, "N"), { mode: "FT4" });
    const { byDay, byMode, firstDay } = (await stats()).records;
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
    await (feed as any).storing;
    await (feed as any).store.add([
      { sq: 1, freqHz: 14074000, band: "20m", mode: "FT8", snrDb: -10, rxTime: nowS(), senderCall: "DL9ZZZ", senderGrid: "JO62qm", senderDxcc: 230, receiverCall: "VK9QQQ", receiverGrid: "QF56", receiverDxcc: 150 },
    ]);
    const body = await (await send("GET", "/v0/stats")).text();
    for (const secret of ["K9ZZQ", "JA9QQZ", "FN31", "198.51.100", "DL9ZZZ", "VK9QQQ", "JO62", "QF56", "Q0TEST", "nexus"]) expect(body).not.toContain(secret);
    expect(JSON.parse(body).feed.bands).toEqual([{ band: "20m", reports: 1, senders: null, receivers: null }]);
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
    const s = await stats();
    expect(s.gate).toEqual({ callsNeeded: 1000, operatorsNeeded: 25, calls: 0, operators: 0, phase: "learning" });
    expect(s.score).toEqual({ state: "learning", bandsScored: ["160m", "80m", "40m", "30m", "20m", "17m", "15m", "12m", "10m"], modesScored: ["FT8"] });
  });

  it("while testing: counts calls and operators exactly as the Gate 0 analysis does", async () => {
    setUp(CURVE);
    // No estimate for DL1ABC, so its copy carries no score.
    bridge.hearsYou = async (q: { targets: string[] }) => q.targets.map((c) => (c === "DL1ABC" ? null : { h: 0.4, basis: "own" }));
    const operators = ["K1ABC", "K2ABC", "K3ABC", "Q0TEST"];
    for (const call of operators) {
      const r = await send("POST", "/v0/score", { v: 1, call, grid: "EN52", band: "20m", mode: "FT8", targets: ["JA1XYZ", "DL1ABC"], keep: true });
      expect(r.status).toBe(200);
    }
    later(60_000);
    const t = nowS();
    await sendRecords(operators.map((c) => record(c, { t })));
    // Matched with no score; answering a CQ; no score copy before it; a disagreeing pair.
    await sendRecords([record("K2ABC", { t, dx: "DL1ABC" })]);
    await sendRecords([record("K2ABC", { t, init: "cq", dx: "OH1AAA" })]);
    await sendRecords([record("K3ABC", { t, band: "40m" })]);
    await sendRecords([record("K1ABC", { t, dx: "DL1ABC" }), record("K1ABC", { t, dx: "DL1ABC", ok: false, logged: false })]);
    const owner = { authorization: `Bearer ${TOKEN}` };
    const held = await (await send("GET", "/v0/outcomes", undefined, owner)).json();
    const notes = await (await send("GET", "/v0/scores", undefined, owner)).json();
    const want = analyse(held as never, notes as never).gate;
    const s = await stats();
    expect(want.attempts).toBe(3);
    expect(s.gate).toEqual({ callsNeeded: 1000, operatorsNeeded: 25, calls: want.attempts, operators: want.users, phase: "testing" });
    expect(s.score.state).toBe("testing");
    // Three operators, under the floor: the gate's progress is given, the totals are not.
    expect(s.records).toMatchObject({ operators: 3, calls: null, withScore: null });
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
  it("is built at most once in five minutes", async () => {
    await calls(["K1ABC"]);
    const builds = () => queries.filter((q) => q.includes("FROM station_rows") && q.includes("DISTINCT")).length;
    const feedBuilds = () => queries.filter((q) => q.startsWith("SELECT minute, spots FROM minutes")).length;
    const first = await send("GET", "/v0/stats");
    expect(first.headers.get("cache-control")).toBe("public, max-age=300");
    const a = await first.json();
    await calls(["K2ABC"]);
    later(299_000);
    const b = await stats();
    expect([builds(), feedBuilds()]).toEqual([1, 1]);
    expect(b).toEqual(a);
    later(1_000);
    expect((await stats()).records.operators).toBe(2);
    expect([builds(), feedBuilds()]).toEqual([2, 2]);
  });

  it("answers 200 with a null section when one object fails", async () => {
    await calls(["K1ABC"]);
    bridge.stats = () => { throw new Error("bridge down"); };
    const s = await stats();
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
