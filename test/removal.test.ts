// Removal and copies (decision 75), through the owner-only routes, against a real SQLite.

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Outcomes } = await import("../src/outcomes");
const { default: worker } = await import("../src/index");
const { HISTORY_ASIDE_FAILED, LIVE_ASIDE_FAILED } = await import("../src/heard-object");

// Node has no crypto.subtle.timingSafeEqual; the Workers runtime does.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const DAY = 86_400_000;
const TOKEN = "owner-token";
let outcomes: InstanceType<typeof Outcomes>;
let env: Env;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_800_000_000_000);
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const ctx = {
    storage: { sql, transactionSync: <T>(f: () => T) => f(), sync: async () => {}, getAlarm: async () => null, setAlarm: async () => {} },
    blockConcurrencyWhile: (f: () => Promise<void>) => f(),
  };
  outcomes = new Outcomes(ctx as never, { ARCHIVE: { put: async () => {} } /* a removal also writes the report cards' withheld list (test/cards-withheld.test.ts) */ } as never);
  env = {
    OUTCOMES: { getByName: () => outcomes },
    BRIDGE: { getByName: () => ({ hearsYou: async () => [] }) },
    HEARD: { getByName: () => ({ setHistoryAside: async () => 0, undoHistoryAside: async () => 0, setLiveAside: async () => 0, undoLiveAside: async () => 0, pastCallsOf: async () => ({ calls: 0 }), liveDecodesOf: async () => ({ files: 0, caughtUp: true }), historyPartsOf: async () => [] }) },
    QUERY_TOKEN: TOKEN,
  } as unknown as Env;
});

afterEach(() => vi.useRealTimers());

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const nowS = () => Math.floor(Date.now() / 1000);
let n = 0;
const record = (call: string) => ({
  v: 1, kind: "call", call, app: "nexus/1.2.3", t: nowS() - 60 - ++n, band: "20m", mode: "FT8",
  me: "EN52", dx: "QA1XYZ", snr: -14, snrAge: 30, ntx: 4, init: "me", p: null, shown: null, ok: true, logged: true,
});
const station = (call: string) => ({ v: 1, call, powerW: 100, antenna: null, grid: "EN52" });
const ask = (call: string) => ({ v: 1, call, grid: "EN52", band: "20m", mode: "FT8", targets: ["QA1XYZ"], keep: true });

/** One of each kind under `call`. */
async function send(call: string) {
  expect((await outcomes.addOutcomes([record(call)], "203.0.113.7")).accepted).toBe(1);
  expect(await outcomes.setStation(station(call), "203.0.113.7")).toEqual({});
  const { request } = await outcomes.admitScore(ask(call), "203.0.113.7");
  await outcomes.answerScore(request!, []);
}

const call = (method: string, path: string, body?: unknown, token: string | null = TOKEN) =>
  worker.fetch(
    new Request(`https://api.example${path}`, {
      method,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
  );
const json = async (r: Response) => {
  expect(r.status).toBe(200);
  return r.json() as Promise<any>;
};

/** The callsigns each read-back route shows. */
async function seen() {
  const outs = await json(await call("GET", "/v0/outcomes"));
  const stations = await json(await call("GET", "/v0/stations"));
  const scores = await json(await call("GET", "/v0/scores"));
  return {
    outcomes: outs.map((o: any) => o.record.call),
    stations: stations.map((s: any) => s.record.call),
    scores: scores.map((s: any) => s.note.call),
  };
}

describe("setting aside", () => {
  it("hides one callsign from every read-back route and from its copy, and leaves others", async () => {
    await send("Q0TEST");
    await send("W9XYZ");
    expect(await json(await call("POST", "/v0/removal", { call: "Q0TEST" }))).toEqual({ outcomes: 1, stations: 1, scores: 1, counted: 0, history: 0, live: 0 });
    expect(await seen()).toEqual({ outcomes: ["W9XYZ"], stations: ["W9XYZ"], scores: ["W9XYZ"] });
    expect(await json(await call("GET", "/v0/export?call=Q0TEST"))).toEqual({ call: "Q0TEST", outcomes: { rows: 0, read: "/v0/export/outcomes?call=Q0TEST" }, stations: [], scores: { rows: 0, read: "/v0/export/scores?call=Q0TEST" }, pastCalls: { calls: 0, read: "/v0/export/past-calls?call=Q0TEST" }, decodes: { files: 0, caughtUp: true, read: "/v0/export/decodes?call=Q0TEST" }, history: [] });
    const other = await json(await call("GET", "/v0/export?call=W9XYZ"));
    expect([other.outcomes.rows, other.stations.length, other.scores.rows]).toEqual([1, 1, 1]);
  });

  it("takes the callsign in any case and with spaces around it", async () => {
    await send("Q0TEST");
    expect(await json(await call("POST", "/v0/removal", { call: " q0test " }))).toEqual({ outcomes: 1, stations: 1, scores: 1, counted: 0, history: 0, live: 0 });
    expect((await seen()).outcomes).toEqual([]);
  });

  it("does not hide what is sent in afterwards", async () => {
    await send("Q0TEST");
    await call("POST", "/v0/removal", { call: "Q0TEST" });
    later(1000);
    // The station description sent again is the same in every field as the one set aside.
    await send("Q0TEST");
    expect(await seen()).toEqual({ outcomes: ["Q0TEST"], stations: ["Q0TEST"], scores: ["Q0TEST"] });
    expect((await json(await call("GET", "/v0/export?call=Q0TEST"))).outcomes.rows).toBe(1);
  });

  it("brings back a set-aside record when it is sent in again", async () => {
    const same = record("Q0TEST");
    await outcomes.addOutcomes([same], "203.0.113.7");
    await call("POST", "/v0/removal", { call: "Q0TEST" });
    later(1000);
    expect((await outcomes.addOutcomes([same], "203.0.113.7")).accepted).toBe(1);
    expect((await seen()).outcomes).toEqual(["Q0TEST"]);
  });

  it("is listed with its time and counts while it is pending", async () => {
    await send("Q0TEST");
    const at = Date.now();
    await call("POST", "/v0/removal", { call: "Q0TEST" });
    expect(await json(await call("GET", "/v0/removals"))).toEqual([{ call: "Q0TEST", at: [at], withheld: at, outcomes: 1, stations: 1, scores: 1 }]);
  });
});

describe("undoing a set-aside", () => {
  it("brings the records back", async () => {
    await send("Q0TEST");
    await call("POST", "/v0/removal", { call: "Q0TEST" });
    later(5 * DAY);
    expect(await json(await call("DELETE", "/v0/removal", { call: "Q0TEST" }))).toEqual({ outcomes: 1, stations: 1, scores: 1, counted: 0, history: 0, live: 0 });
    expect(await seen()).toEqual({ outcomes: ["Q0TEST"], stations: ["Q0TEST"], scores: ["Q0TEST"] });
    expect(await json(await call("GET", "/v0/removals"))).toEqual([]);
  });
});

describe("the decode history's part of a removal (src/heard-object.ts)", () => {
  it("is done after the outcomes are set aside, and its count is in the reply", async () => {
    const order: string[] = [];
    const real = outcomes.setAside.bind(outcomes);
    outcomes.setAside = (c: string) => (order.push("outcomes"), real(c));
    env.HEARD = { getByName: () => ({ setHistoryAside: async (c: string) => (order.push(`history ${c}`), 2), undoHistoryAside: async () => 2, setLiveAside: async (c: string) => (order.push(`live ${c}`), 1), undoLiveAside: async () => 1 }) } as never;
    await send("Q0TEST");
    expect(await json(await call("POST", "/v0/removal", { call: "Q0TEST" }))).toEqual({ outcomes: 1, stations: 1, scores: 1, counted: 0, history: 2, live: 1 });
    expect(order).toEqual(["outcomes", "history Q0TEST", "live Q0TEST"]);
    expect(await json(await call("DELETE", "/v0/removal", { call: "Q0TEST" }))).toEqual({ outcomes: 1, stations: 1, scores: 1, counted: 0, history: 2, live: 1 });
  });

  it("a Heard object that fails does not fail the removal or its undo: a count-only log line, and the reply says to send it again", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await send("Q0TEST");
    for (const failing of [
      { getByName: () => ({ setHistoryAside: async () => { throw new Error("Q0TEST: object reset"); }, undoHistoryAside: async () => { throw new Error("Q0TEST: object reset"); }, setLiveAside: async () => { throw new Error("Q0TEST: object reset"); }, undoLiveAside: async () => { throw new Error("Q0TEST: object reset"); } }) },
      { getByName: () => { throw new Error("Q0TEST: no such object"); } },
    ]) {
      env.HEARD = failing as never;
      expect(await json(await call("POST", "/v0/removal", { call: "Q0TEST" }))).toEqual({ outcomes: 1, stations: 1, scores: 1, counted: 0, history: HISTORY_ASIDE_FAILED, live: LIVE_ASIDE_FAILED });
      expect(await seen()).toEqual({ outcomes: [], stations: [], scores: [] });
      expect(await json(await call("DELETE", "/v0/removal", { call: "Q0TEST" }))).toEqual({ outcomes: 1, stations: 1, scores: 1, counted: 0, history: HISTORY_ASIDE_FAILED, live: LIVE_ASIDE_FAILED });
      expect(await seen()).toEqual({ outcomes: ["Q0TEST"], stations: ["Q0TEST"], scores: ["Q0TEST"] });
    }
    expect(errors).toHaveBeenCalledTimes(8);
    // No callsign in the log: the line says only how many.
    expect(JSON.stringify(errors.mock.calls)).not.toContain("Q0TEST");
    expect(String(errors.mock.calls[0]![0])).toMatch(/1 callsign/);
    // Sent again once the object answers, the history is set aside.
    env.HEARD = { getByName: () => ({ setHistoryAside: async () => 3, undoHistoryAside: async () => 3 }) } as never;
    expect((await json(await call("POST", "/v0/removal", { call: "Q0TEST" }))).history).toBe(3);
    expect(HISTORY_ASIDE_FAILED).toMatch(/send this request again/);
    errors.mockRestore();
  });
});

describe("the hourly sweep", () => {
  it("deletes set-aside records only once 30 days have passed, and nothing sent in after", async () => {
    await send("Q0TEST");
    await send("W9XYZ");
    const removedAt = Date.now();
    await call("POST", "/v0/removal", { call: "Q0TEST" });
    later(1000);
    await send("Q0TEST");

    later(30 * DAY - 2000);
    await outcomes.alarm();
    // Still there to bring back.
    expect(await json(await call("GET", "/v0/removals"))).toHaveLength(1);

    later(2000);
    await outcomes.alarm();
    // The records and the request are gone; the card stays withheld until undone, and listed.
    expect(await json(await call("GET", "/v0/removals"))).toEqual([{ call: "Q0TEST", at: [], withheld: removedAt, outcomes: 0, stations: 0, scores: 0 }]);
    // Undo now has nothing to bring back: the old records are gone.
    expect(await json(await call("DELETE", "/v0/removal", { call: "Q0TEST" }))).toEqual({ outcomes: 0, stations: 0, scores: 0, counted: 0, history: 0, live: 0 });
    // What came after stays (its score copy has gone by the existing eight-day rule).
    const copy = await json(await call("GET", "/v0/export?call=Q0TEST"));
    expect([copy.outcomes.rows, copy.stations.length]).toEqual([1, 1]);
    expect((await seen()).outcomes).toEqual(["W9XYZ", "Q0TEST"]);
  });
});

describe("the owner-only routes", () => {
  it("refuse without the token", async () => {
    for (const [method, path, body] of [
      ["POST", "/v0/removal", { call: "Q0TEST" }],
      ["DELETE", "/v0/removal", { call: "Q0TEST" }],
      ["GET", "/v0/export?call=Q0TEST"],
      ["GET", "/v0/removals"],
    ] as const) {
      expect((await call(method, path, body, null)).status).toBe(401);
      expect((await call(method, path, body, "wrong")).status).toBe(401);
    }
  });

  it("refuse a malformed callsign", async () => {
    for (const r of [
      await call("POST", "/v0/removal", { call: "not a call" }),
      await call("POST", "/v0/removal", {}),
      await call("DELETE", "/v0/removal", { call: 12 }),
      await call("GET", "/v0/export?call=%25"),
      await call("GET", "/v0/export"),
    ]) {
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ why: expect.stringMatching(/^call: /) });
    }
  });

  it("refuse other methods", async () => {
    expect((await call("GET", "/v0/removal")).status).toBe(405);
    expect((await call("POST", "/v0/export?call=Q0TEST")).status).toBe(405);
  });
});
