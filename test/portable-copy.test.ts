// A score request made under a portable or prefixed callsign (K1ABC/P) keeps its copy
// under the base callsign, the form outcome records carry, so the copy is found by the
// keep rule, the cut, removal and the Gate 0 analysis.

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
const { matchCalls } = await import("../src/gate0");

const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const DAY = 86_400_000;
const HOUR = 3_600_000;
const TOKEN = "owner-token";
let outcomes: InstanceType<typeof Outcomes>;
let env: Env;
let db: DatabaseSync;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_800_000_000_000);
  db = new DatabaseSync(":memory:");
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
    HEARD: { getByName: () => ({ setHistoryAside: async () => 0, undoHistoryAside: async () => 0, setLiveAside: async () => 0, undoLiveAside: async () => 0 }) },
    BRIDGE: { getByName: () => ({ hearsYou: async () => [] }) },
    QUERY_TOKEN: TOKEN,
  } as unknown as Env;
});

afterEach(() => vi.useRealTimers());

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const nowS = () => Math.floor(Date.now() / 1000);
const call = (method: string, path: string, body?: unknown, auth = true) =>
  worker.fetch(
    new Request(`https://api.example${path}`, {
      method,
      headers: auth ? { authorization: `Bearer ${TOKEN}` } : {},
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
  );
const json = async (r: Response) => {
  expect(r.status).toBe(200);
  return r.json() as Promise<any>;
};
const scores = async () => json(await call("GET", "/v0/scores"));

/** A score request as `K1ABC/P`, then the record a client makes of the call that followed: under the base callsign. */
async function portableCall() {
  const reply = await json(await call("POST", "/v0/score", { v: 1, call: "K1ABC/P", grid: "EN52", band: "20m", mode: "FT8", targets: ["QA1XYZ", "QL1AA"], keep: true }, false));
  const record = {
    v: 1, kind: "call", call: "K1ABC", app: "tool/1", t: nowS() + 30, band: "20m", mode: "FT8",
    me: "EN52", dx: "QA1XYZ", snr: -14, snrAge: 30, ntx: 4, init: "me", p: null, shown: null, ok: true, logged: true,
  };
  expect((await json(await call("POST", "/v0/outcome", { records: [record] }, false))).accepted).toBe(1);
  return reply;
}

describe("a score request under a portable callsign", () => {
  it("is answered as before: the reply does not change", async () => {
    const reply = await portableCall();
    expect(reply.scores).toEqual([{ call: "QA1XYZ", p: null, show: false }, { call: "QL1AA", p: null, show: false }]);
  });

  it("has its copy found by the record of the call, as the Gate 0 analysis matches them", async () => {
    await portableCall();
    const m = matchCalls(await json(await call("GET", "/v0/outcomes")), await scores());
    expect(m.matched).toHaveLength(1);
    expect(m.noNote).toBe(0);
  });

  it("has its copy kept past eight days and cut to the station called", async () => {
    await portableCall();
    later(8 * DAY + HOUR);
    await outcomes.alarm();
    const kept = await scores();
    expect(kept).toHaveLength(1);
    expect(kept[0].note).toMatchObject({ call: "K1ABC", cut: true });
    expect(kept[0].note.scores.map((s: any) => s.call)).toEqual(["QA1XYZ"]);
  });

  it("has its copy covered by removal of the base callsign", async () => {
    await portableCall();
    expect(await json(await call("POST", "/v0/removal", { call: "K1ABC" }))).toEqual({ outcomes: 1, stations: 0, scores: 1, counted: 1, history: 0, live: 0 });
    expect(await scores()).toEqual([]);
  });
});

describe("a client that sends a portable callsign everywhere", () => {
  const ask = { v: 1, call: "K1ABC/P", grid: "EN52", band: "20m", mode: "FT8", targets: ["QA1XYZ", "QL1AA"], keep: true };
  const rec = (over: Record<string, unknown> = {}) => ({
    v: 1, kind: "call", call: "K1ABC/P", app: "tool/1", t: nowS() + 30, band: "20m", mode: "FT8",
    me: "EN52", dx: "QA1XYZ/P", snr: -14, snrAge: 30, ntx: 4, init: "me", p: null, shown: null, ok: true, logged: true, ...over,
  });
  async function sendAll() {
    await json(await call("POST", "/v0/score", ask, false));
    expect((await json(await call("POST", "/v0/outcome", { records: [rec()] }, false))).accepted).toBe(1);
    expect((await call("POST", "/v0/station", { v: 1, call: "K1ABC/P", powerW: 5, antenna: null, grid: "EN52" }, false)).status).toBe(204);
  }

  it("has its records and station stored under the base callsign, the station called left as sent", async () => {
    await sendAll();
    const [stored] = await json(await call("GET", "/v0/outcomes"));
    expect([stored.record.call, stored.record.dx]).toEqual(["K1ABC", "QA1XYZ/P"]);
    expect((await json(await call("GET", "/v0/stations")))[0].record.call).toBe("K1ABC");
  });

  it("has its copy matched to its record and kept past eight days", async () => {
    await sendAll();
    const m = matchCalls(await json(await call("GET", "/v0/outcomes")), await scores());
    expect([m.matched.length, m.noNote]).toEqual([1, 0]);
    later(8 * DAY + HOUR);
    await outcomes.alarm();
    const kept = await scores();
    expect(kept).toHaveLength(1);
    expect(kept[0].note.scores.map((s: any) => s.call)).toEqual(["QA1XYZ"]);
  });

  it("has records, station and copy all covered by removal of the base callsign", async () => {
    await sendAll();
    expect(await json(await call("POST", "/v0/removal", { call: "K1ABC" }))).toEqual({ outcomes: 1, stations: 1, scores: 1, counted: 1, history: 0, live: 0 });
  });

  it("is limited under the base callsign", async () => {
    for (let i = 0; i < 4; i++) {
      const records = Array.from({ length: 50 }, (_, j) => rec({ t: nowS() - 100 - i * 50 - j }));
      expect((await call("POST", "/v0/outcome", { records }, false)).status).toBe(200);
    }
    expect((await call("POST", "/v0/outcome", { records: [rec({ call: "K1ABC", t: nowS() - 5 })] }, false)).status).toBe(429);
  });

  it("leaves a record stored with a suffix before this change as it was, and a removal of the base callsign still reaches it", async () => {
    db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, ?, ?)").all(Date.now(), "m", JSON.stringify(rec()));
    expect((await json(await call("GET", "/v0/outcomes")))[0].record.call).toBe("K1ABC/P");
    // Not moved, but covered: a removal reaches every form (legal audit P2-4.1, test/removal-forms.test.ts).
    expect(await json(await call("POST", "/v0/removal", { call: "K1ABC" }))).toEqual({ outcomes: 1, stations: 0, scores: 0, counted: 0, history: 0, live: 0 });
  });
});
