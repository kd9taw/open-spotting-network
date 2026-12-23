// A removal or copy reaches every form of the callsign (legal audit P2-4.1): given as Q0TEST/P or
// Q0TEST, it covers what is stored under Q0TEST (everything since 2026-12-05 is stored under the
// base callsign) and what was stored before that under a suffixed form, which was never moved.
// Through the owner-only routes, against a real SQLite.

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

// Node has no crypto.subtle.timingSafeEqual; the Workers runtime does.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const DAY = 86_400_000;
const TOKEN = "owner-token";
let db: DatabaseSync;
let queries: string[];
let outcomes: InstanceType<typeof Outcomes>;
let env: Env;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_800_000_000_000);
  db = new DatabaseSync(":memory:");
  queries = [];
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      queries.push(query);
      const rows = db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const ctx = {
    storage: { sql, transactionSync: <T>(f: () => T) => f(), sync: async () => {}, getAlarm: async () => null, setAlarm: async () => {} },
    blockConcurrencyWhile: (f: () => Promise<void>) => f(),
  };
  outcomes = new Outcomes(ctx as never, { ARCHIVE: { put: async () => {} } } as never);
  env = {
    OUTCOMES: { getByName: () => outcomes },
    BRIDGE: { getByName: () => ({ hearsYou: async () => [] }) },
    HEARD: {
      getByName: () => ({
        setHistoryAside: async () => 0, undoHistoryAside: async () => 0, setLiveAside: async () => 0, undoLiveAside: async () => 0,
        pastCallsOf: async () => ({ calls: 0 }), liveDecodesOf: async () => ({ files: 0, caughtUp: true }), historyPartsOf: async () => [],
      }),
    },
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

/** One of each kind, sent now: stored under the base callsign whatever form `call` is in. */
async function send(call: string) {
  expect((await outcomes.addOutcomes([record(call)], "203.0.113.7")).accepted).toBe(1);
  expect(await outcomes.setStation({ v: 1, call, powerW: 100, antenna: null, grid: "EN52" }, "203.0.113.7")).toEqual({});
  const { request } = await outcomes.admitScore({ v: 1, call, grid: "EN52", band: "20m", mode: "FT8", targets: ["QA1XYZ"], keep: true }, "203.0.113.7");
  await outcomes.answerScore(request!, []);
}

/** One of each kind stored as before 2026-12-05, under `call` exactly as sent (no base taken). */
function storeOld(call: string) {
  const at = Date.now() - 1000;
  db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, ?, ?)").all(at, "old-marker", JSON.stringify({ ...record("Q0TEST"), call }));
  db.prepare("INSERT INTO station_rows (at, record) VALUES (?, ?)").all(at, JSON.stringify({ v: 1, call, powerW: 5, antenna: null, grid: "EN52" }));
  db.prepare("INSERT INTO score_rows (at, note) VALUES (?, ?)").all(at, JSON.stringify({ call, band: "20m", mode: "FT8", scores: [] }));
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
const calls = (rows: any[], key = "record") => rows.map((r) => r[key].call).sort();

/** The callsigns each read-back route shows. */
async function seen() {
  return {
    outcomes: calls(await json(await call("GET", "/v0/outcomes"))),
    stations: calls(await json(await call("GET", "/v0/stations"))),
    scores: calls(await json(await call("GET", "/v0/scores")), "note"),
  };
}
const NONE = { outcomes: [], stations: [], scores: [] };
const BOTH = { outcomes: ["Q0TEST", "Q0TEST/P"], stations: ["Q0TEST", "Q0TEST/P"], scores: ["Q0TEST", "Q0TEST/P"] };

describe("promise 1: a removal given with a suffix sets aside what is stored under the base callsign", () => {
  it("POST Q0TEST/P sets aside the rows stored as Q0TEST, and leaves other callsigns", async () => {
    await send("Q0TEST/P");
    await send("W9XYZ");
    expect(await seen()).toEqual({ outcomes: ["Q0TEST", "W9XYZ"], stations: ["Q0TEST", "W9XYZ"], scores: ["Q0TEST", "W9XYZ"] });
    expect(await json(await call("POST", "/v0/removal", { call: "Q0TEST/P" }))).toEqual({ outcomes: 1, stations: 1, scores: 1, counted: 0, history: 0, live: 0 });
    expect(await seen()).toEqual({ outcomes: ["W9XYZ"], stations: ["W9XYZ"], scores: ["W9XYZ"] });
  });

  it("a prefix form (VE3/Q0TEST) reaches them too", async () => {
    await send("Q0TEST");
    expect(await json(await call("POST", "/v0/removal", { call: "VE3/Q0TEST" }))).toEqual({ outcomes: 1, stations: 1, scores: 1, counted: 0, history: 0, live: 0 });
    expect(await seen()).toEqual(NONE);
  });
});

describe("promise 2: a removal given as the base callsign sets aside old rows stored under a suffixed form", () => {
  it("POST Q0TEST covers Q0TEST/P rows; the counts include both; DELETE brings both back", async () => {
    storeOld("Q0TEST/P");
    await send("Q0TEST");
    storeOld("Q0TESTX/P"); // another station whose call merely contains the letters
    expect(await seen()).toEqual({ outcomes: [...BOTH.outcomes, "Q0TESTX/P"], stations: [...BOTH.stations, "Q0TESTX/P"], scores: [...BOTH.scores, "Q0TESTX/P"] });
    expect(await json(await call("POST", "/v0/removal", { call: "Q0TEST" }))).toEqual({ outcomes: 2, stations: 2, scores: 2, counted: 0, history: 0, live: 0 });
    expect(await seen()).toEqual({ outcomes: ["Q0TESTX/P"], stations: ["Q0TESTX/P"], scores: ["Q0TESTX/P"] });
    // The owner's list counts every form.
    const listed = await json(await call("GET", "/v0/removals"));
    const sum = (k: string) => listed.reduce((a: number, r: any) => a + r[k], 0);
    expect([sum("outcomes"), sum("stations"), sum("scores")]).toEqual([2, 2, 2]);
    later(DAY);
    expect(await json(await call("DELETE", "/v0/removal", { call: "Q0TEST" }))).toEqual({ outcomes: 2, stations: 2, scores: 2, counted: 0, history: 0, live: 0 });
    expect(await seen()).toEqual({ outcomes: [...BOTH.outcomes, "Q0TESTX/P"], stations: [...BOTH.stations, "Q0TESTX/P"], scores: [...BOTH.scores, "Q0TESTX/P"] });
    expect(await json(await call("GET", "/v0/removals"))).toEqual([]);
  });

  it("an undo given in another form than the removal undoes it all, cards list included", async () => {
    storeOld("Q0TEST/P");
    await send("Q0TEST");
    await json(await call("POST", "/v0/removal", { call: "Q0TEST/P" }));
    expect(await seen()).toEqual(NONE);
    expect(await json(await call("DELETE", "/v0/removal", { call: "Q0TEST" }))).toEqual({ outcomes: 2, stations: 2, scores: 2, counted: 0, history: 0, live: 0 });
    expect(await seen()).toEqual(BOTH);
    expect(outcomes.cardsWithheld()).toEqual([]);
    expect(await json(await call("GET", "/v0/removals"))).toEqual([]);
  });

  it("the sweep deletes both forms after 30 days", async () => {
    storeOld("Q0TEST/P");
    await send("Q0TEST");
    await call("POST", "/v0/removal", { call: "Q0TEST" });
    later(30 * DAY + 1000);
    await outcomes.alarm();
    for (const t of ["outcome_rows", "station_rows", "score_rows"]) expect(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()).toEqual({ n: 0 });
  });
});

describe("promise 3: a copy given in either form holds the rows of both forms", () => {
  it("GET /v0/export?call=Q0TEST and ?call=Q0TEST/P each return the base and the suffixed rows, and no other station's", async () => {
    storeOld("Q0TEST/P");
    await send("Q0TEST");
    storeOld("Q0TESTX/P");
    for (const given of ["Q0TEST", "Q0TEST/P"]) {
      const copy = await json(await call("GET", `/v0/export?call=${encodeURIComponent(given)}`));
      // The contact records and score copies come from the pages the copy names (one page each here).
      const outs = await json(await call("GET", copy.outcomes.read));
      const notes = await json(await call("GET", copy.scores.read));
      expect([outs.next, notes.next]).toEqual([null, null]);
      expect({ outcomes: calls(outs.outcomes), stations: calls(copy.stations), scores: calls(notes.scores, "note") }).toEqual(BOTH);
    }
  });
});

describe("the owner's count of rows stored under a suffixed form", () => {
  it("GET /v0/removals/suffixed counts them by kind, with no callsign, and reads only those rows (a partial index)", async () => {
    await send("W9XYZ");
    expect(await json(await call("GET", "/v0/removals/suffixed"))).toEqual({ outcomes: 0, stations: 0, scores: 0, counted: 0 });
    storeOld("Q0TEST/P");
    storeOld("VE3/W9XYZ");
    const got = await json(await call("GET", "/v0/removals/suffixed"));
    expect(got).toEqual({ outcomes: 2, stations: 2, scores: 2, counted: 0 });
    expect(JSON.stringify(got)).not.toContain("Q0TEST");
    expect((await call("GET", "/v0/removals/suffixed", undefined, null)).status).toBe(401);
    expect((await call("POST", "/v0/removals/suffixed")).status).toBe(405);
  });

  it("finding a callsign's suffixed forms uses the partial indexes, not a scan of every row", async () => {
    await send("Q0TEST");
    queries = [];
    await call("POST", "/v0/removal", { call: "Q0TEST" });
    const lookups = [...new Set(queries.filter((q) => q.includes("instr(")))];
    expect(lookups.length).toBeGreaterThan(0);
    for (const q of lookups) {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${q}`).all(...Array(q.split("?").length - 1).fill("Q0TEST")) as { detail: string }[]).map((r) => r.detail).join("; ");
      expect(plan, q).toMatch(/USING (COVERING )?INDEX \w+_suffixed/);
      expect(plan, q).not.toMatch(/^SCAN (outcome_rows|station_rows|score_rows)$|; SCAN (outcome_rows|station_rows|score_rows)(;|$)/);
    }
  });
});
