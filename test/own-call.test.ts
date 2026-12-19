// Decision 121: the operator's own `call` must have an amateur callsign's shape, on the
// outcome, check, station and score routes, through the routes against a real SQLite.
// `dx`, `targets` and the owner's removal routes keep the looser rule.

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

const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const TOKEN = "owner-token";
const WHY = "call: must be an amateur callsign in capitals, at most 11 characters";
// Made-up identifiers of the two shapes: digits-letters-digits (an 11-metre group's) and a
// letter, six digits, two letters (a listener number's).
const BAD = ["14QQ999", "Q999999QQ"];
let db: DatabaseSync;
let env: Env;
let asked = 0;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.UTC(2027, 0, 15, 8));
  db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const ctx = {
    storage: { sql, transactionSync: <T>(f: () => T) => f(), getAlarm: async () => null, setAlarm: async () => {} },
    blockConcurrencyWhile: (f: () => Promise<void>) => f(),
  };
  const outcomes = new Outcomes(ctx as never, { ARCHIVE: { put: async () => {} } /* a removal also writes the report cards' withheld list (test/cards-withheld.test.ts) */ } as never);
  asked = 0;
  env = {
    OUTCOMES: { getByName: () => outcomes },
    HEARD: { getByName: () => ({ setHistoryAside: async () => 0, undoHistoryAside: async () => 0, setLiveAside: async () => 0, undoLiveAside: async () => 0, pastCallsOf: async () => ({ calls: 0 }) }) },
    BRIDGE: { getByName: () => ({ hearsYou: async () => { asked++; return []; } }) },
    QUERY_TOKEN: TOKEN,
  } as unknown as Env;
});

afterEach(() => vi.useRealTimers());

const nowS = () => Math.floor(Date.now() / 1000);
let n = 0;
const record = (over: Record<string, unknown> = {}) => ({
  v: 1, kind: "call", call: "W9XYZ", app: "nexus/1.2.3", t: nowS() - 60 - (++n % 1000), band: "20m", mode: "FT8",
  me: "EN52", dx: "QA1XYZ", snr: -14, snrAge: 30, ntx: 4, init: "me", p: null, shown: null, ok: true, logged: true, ...over,
});
const station = (over: Record<string, unknown> = {}) => ({ v: 1, call: "W9XYZ", powerW: 100, antenna: null, grid: "EN52", ...over });
const ask = (over: Record<string, unknown> = {}) => ({ v: 1, call: "W9XYZ", grid: "EN52", band: "20m", mode: "FT8", targets: ["QA1XYZ"], keep: true, ...over });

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
const post = (path: string, body: unknown) => send("POST", path, body);
const owner = async (method: string, path: string, body?: unknown) => {
  const r = await send(method, path, body, { authorization: `Bearer ${TOKEN}` });
  expect(r.status).toBe(200);
  return r.json() as Promise<any>;
};
const counted = () =>
  db.prepare("SELECT kind, result, n FROM program_days ORDER BY kind, result").all() as { kind: string; result: string; n: number }[];

describe("the operator's own callsign (decision 121)", () => {
  it.each(BAD)("refuses %s on all four routes, stores nothing and counts it under call", async (call) => {
    for (const path of ["/v0/outcome", "/v0/check"]) {
      const r = await post(path, { records: [record({ call }), record()] });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ accepted: 1, refused: [{ i: 0, why: WHY }] });
    }
    for (const [path, body] of [["/v0/station", station({ call })], ["/v0/score", ask({ call })]] as const) {
      const r = await post(path, body);
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ why: WHY });
    }
    expect(asked).toBe(0);
    expect((await owner("GET", "/v0/outcomes")).map((o: any) => o.record.call)).toEqual(["W9XYZ"]);
    expect(await owner("GET", "/v0/stations")).toEqual([]);
    expect(await owner("GET", "/v0/scores")).toEqual([]);
    expect(counted()).toEqual([
      { kind: "check", result: "accepted", n: 1 },
      { kind: "check", result: "refused:call", n: 1 },
      { kind: "outcome", result: "accepted", n: 1 },
      { kind: "outcome", result: "refused:call", n: 1 },
      { kind: "score", result: "refused:call", n: 1 },
      { kind: "station", result: "refused:call", n: 1 },
    ]);
  });

  it("does not count a refused score request against the hour's limit", async () => {
    for (let i = 0; i < 240; i++) expect((await post("/v0/score", ask({ call: BAD[i % 2] }))).status).toBe(400);
    expect((await post("/v0/score", ask())).status).toBe(200);
  });

  // Portable forms are judged by their base, the longest part shaped as an amateur callsign.
  it.each(["Q0TEST", "Q0TEST/P", "VE3/Q0TEST", "Q0TEST/MM", "Q0TEST/QRP", "PJ4/K1ABC", "K1ABC/3", "K4X", "YW18FIFA", "I20000X"])(
    "accepts %s on all four routes",
    async (call) => {
      for (const path of ["/v0/outcome", "/v0/check"]) expect(await (await post(path, { records: [record({ call })] })).json()).toEqual({ accepted: 1, refused: [] });
      expect((await post("/v0/station", station({ call }))).status).toBe(204);
      expect((await post("/v0/score", ask({ call }))).status).toBe(200);
      expect(asked).toBe(1);
    },
  );

  it("keeps today's rule for the stations called and the stations to score", async () => {
    expect(await (await post("/v0/outcome", { records: BAD.map((dx) => record({ dx })) })).json()).toEqual({ accepted: 2, refused: [] });
    const r = await post("/v0/score", ask({ targets: [...BAD, { call: BAD[0], snr: -10 }] }));
    expect(r.status).toBe(200);
    expect((await r.json() as any).scores.map((s: any) => s.call)).toEqual([...BAD, BAD[0]]);
  });

  it("lets the owner still name, export and set aside a row stored before the rule", async () => {
    // Rows stored under Q0TEST, then given the old callsign, as rows taken before the rule were.
    await post("/v0/outcome", { records: [record({ call: "Q0TEST" })] });
    await post("/v0/station", station({ call: "Q0TEST" }));
    await post("/v0/score", ask({ call: "Q0TEST" }));
    db.prepare("UPDATE outcome_rows SET record = json_set(record, '$.call', ?)").all(BAD[0]);
    db.prepare("UPDATE station_rows SET record = json_set(record, '$.call', ?)").all(BAD[0]);
    db.prepare("UPDATE score_rows SET note = json_set(note, '$.call', ?)").all(BAD[0]);

    const copy = await owner("GET", `/v0/export?call=${BAD[0]}`);
    expect([copy.outcomes.rows, copy.stations.length, copy.scores.rows]).toEqual([1, 1, 1]);
    expect(await owner("POST", "/v0/removal", { call: BAD[0] })).toEqual({ outcomes: 1, stations: 1, scores: 1, counted: 0, history: 0, live: 0 });
    expect(await owner("DELETE", "/v0/removal", { call: BAD[0] })).toEqual({ outcomes: 1, stations: 1, scores: 1, counted: 1, history: 0, live: 0 });
  });
});
