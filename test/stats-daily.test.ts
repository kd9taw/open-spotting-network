// GET /v0/stats's records and gate sections cover only what came before the current UTC
// midnight, so they are built once a day (by the first alarm after midnight, or the first
// request if it comes sooner) and again at a removal or undo, stored, and served from
// storage. A build goes in steps (test/outcomes-memory.test.ts); with the few records here, one.

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));

const { Outcomes } = await import("../src/outcomes");
const { canonical } = await import("../src/intake");
type CallOutcome = import("../src/intake").CallOutcome;

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const HELD = 5 * MINUTE; // the object's in-memory hold of a built reply

let db: DatabaseSync;
let outcomes: any;
let builds: ReturnType<typeof vi.fn>;

/** A new object over the same storage, as after a restart, counting its builds, each one step here. */
function restart() {
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const ctx = {
    storage: { sql, transactionSync: <T>(f: () => T) => f(), sync: async () => {}, getAlarm: async () => 1, setAlarm: async () => {} },
    blockConcurrencyWhile: (f: () => Promise<void>) => f(),
  };
  outcomes = new Outcomes(ctx as never, { CONTACT_CURVE: "" } as never);
  builds = vi.spyOn(outcomes, "statsStep") as never;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // 2027-02-10T22:00:00Z.
  vi.setSystemTime(Date.UTC(2027, 1, 10, 22));
  db = new DatabaseSync(":memory:");
  restart();
});
afterEach(() => vi.useRealTimers());

const at = (ms: number) => vi.setSystemTime(ms);
const midnight = () => Math.floor(Date.now() / DAY) * DAY;
const put = (call: string, tMs: number, storedMs = tMs + 1000, over: Partial<CallOutcome> = {}) =>
  db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, ?, ?)").all(storedMs, "m1", canonical({
    v: 1, kind: "call", call, app: "osn-companion/0.2.3", t: Math.floor(tMs / 1000), band: "20m", mode: "FT8", me: "EN52",
    dx: "QA1XYZ", snr: -10, snrAge: 30, ntx: 3, init: "me", p: null, shown: null, ok: true, logged: true, ...over,
  } as CallOutcome));

/** Calls from `n` operators on each of the three days before today, a copy before each, and station descriptions. */
function history(n = 8) {
  const m = midnight();
  for (let i = 0; i < n; i++) {
    for (let d = 1; d <= 3; d++) {
      const t = m - d * DAY + (i + 1) * HOUR;
      put(`Q${i}AB`, t, t + 1000, { ok: i % 2 === 0 });
      db.prepare("INSERT INTO score_rows (at, note) VALUES (?, ?)").all(t - 30_000, JSON.stringify({ call: `Q${i}AB`, band: "20m", mode: "FT8", scores: [{ call: "QA1XYZ", p: 0.4, show: true, version: 0 }] }));
    }
    db.prepare("INSERT INTO station_rows (at, record) VALUES (?, ?)").all(m - DAY, canonical({ v: 1, call: `Q${i}AB`, powerW: 100, antenna: null, grid: "EN52" }));
  }
}

/** The reply from a fresh build, whatever is stored. */
function builtAfresh() {
  expect(outcomes.statsStep()).toBe(false);
  const { records, gate } = outcomes.midnightStats(), asOf = Math.floor(Date.now() / 1000);
  builds.mockClear();
  const weeks = outcomes.weeks();
  return { asOf, records: { ...records, operatorsByWeek: weeks, today: outcomes.today() }, gate, phase: "learning" };
}

describe("GET /v0/stats: built once a UTC day and at a removal, served from storage", () => {
  it("serves exactly what a fresh build gives, byte for byte, asOf included", () => {
    history();
    const got = outcomes.stats();
    const want = builtAfresh();
    expect(JSON.stringify(got)).toBe(JSON.stringify(want));
    expect(want.records.calls).toBeGreaterThan(0);
    expect(want.gate.callsNeeded).toBeGreaterThan(0);
    // After the hold, from storage: the same figures, the new asOf.
    at(Date.now() + HELD);
    expect(JSON.stringify(outcomes.stats())).toBe(JSON.stringify(builtAfresh()));
  });

  it("builds nothing on a request while the stored figures are for the current midnight", () => {
    history();
    at(midnight() + DAY + 5 * MINUTE); // 00:05 the next day
    outcomes.stats();
    expect(builds).toHaveBeenCalledTimes(1);
    for (let k = 1; k <= 12; k++) {
      at(Date.now() + HELD);
      outcomes.stats();
    }
    expect(builds).toHaveBeenCalledTimes(1);
  });

  it("builds exactly once at a midnight, from the alarm, so no request waits for it", async () => {
    history();
    await outcomes.alarm(); // 22:00: builds the day's figures, none being stored
    at(Date.UTC(2027, 1, 10, 23));
    await outcomes.alarm();
    outcomes.stats();
    expect(builds).toHaveBeenCalledTimes(1);
    // Yesterday's figures are what the next day's build counts; one call more.
    put("Q0AB", Date.UTC(2027, 1, 10, 23, 10));
    for (let h = 0; h < 24; h++) {
      at(Date.UTC(2027, 1, 11, h));
      await outcomes.alarm();
      at(Date.UTC(2027, 1, 11, h, 30));
      outcomes.stats();
    }
    expect(builds).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(outcomes.stats())).toBe(JSON.stringify(builtAfresh()));
  });

  it("builds once on the first request when nothing is stored, as on a fresh deploy, and keeps it", () => {
    history();
    const first = outcomes.stats();
    expect(builds).toHaveBeenCalledTimes(1);
    at(Date.now() + HELD);
    const again = outcomes.stats();
    expect(builds).toHaveBeenCalledTimes(1);
    expect(again.records).toEqual(first.records);
    restart();
    outcomes.stats();
    expect(builds).not.toHaveBeenCalled();
  });

  it("builds once on the first request after a midnight the alarm has not reached yet", async () => {
    history();
    await outcomes.alarm();
    at(Date.UTC(2027, 1, 11, 0, 0, 1));
    outcomes.stats();
    expect(builds).toHaveBeenCalledTimes(2);
    await outcomes.alarm();
    expect(builds).toHaveBeenCalledTimes(2);
  });

  it("serves the stored figures after a restart without building", async () => {
    history();
    await outcomes.alarm();
    const before = outcomes.stats();
    at(Date.now() + 20 * MINUTE);
    restart();
    const after = outcomes.stats();
    expect(builds).not.toHaveBeenCalled();
    expect({ ...after, asOf: 0 }).toEqual({ ...before, asOf: 0 });
    expect(after.asOf).toBe(Math.floor(Date.now() / 1000));
  });

  it("builds again at a removal and at its undo; each shows at once, not after the hold", async () => {
    history(5);
    await outcomes.alarm();
    const before = outcomes.stats();
    expect(before.records.calls).toBe(15);
    expect(before.gate.operators).toBe(5);
    builds.mockClear();
    at(Date.now() + MINUTE);
    outcomes.setAside("Q0AB");
    expect(builds).toHaveBeenCalledTimes(1);
    const removed = outcomes.stats();
    expect(builds).toHaveBeenCalledTimes(1);
    expect(removed.records.calls).toBeNull();
    expect(removed.gate.operators).toBeNull();
    expect(JSON.stringify(removed)).toBe(JSON.stringify(builtAfresh()));
    // A restart keeps the removal.
    restart();
    expect(outcomes.stats().records).toEqual(removed.records);
    expect(builds).not.toHaveBeenCalled();
    outcomes.undoSetAside("Q0AB");
    expect(builds).toHaveBeenCalledTimes(1);
    const back = outcomes.stats();
    expect({ ...back, asOf: 0 }).toEqual({ ...before, asOf: 0 });
  });
});

describe("GET /v0/stats: a build that fails", () => {
  const fail = () => builds.mockImplementationOnce(() => { throw new Error("out of memory"); });
  const storedRows = () => (db.prepare("SELECT COUNT(*) AS n FROM stats_midnight").get() as { n: number }).n;
  beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));

  it("does not fail a removal or an undo: it stands, nothing stale is kept, and the alarm the next request asks for builds it", async () => {
    history(5);
    await outcomes.alarm();
    expect(outcomes.stats().records.calls).toBe(15);
    expect(storedRows()).toBe(1);
    builds.mockClear();
    fail();
    expect(outcomes.setAside("Q0AB")).toEqual({ outcomes: 3, stations: 1, scores: 3, counted: 3 });
    expect(builds).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalled();
    expect(db.prepare("SELECT call FROM set_aside").all()).toEqual([{ call: "Q0AB" }]);
    // The pre-removal figures are not kept for the rest of the day.
    expect(storedRows()).toBe(0);
    // The next request does not try again itself: it has an alarm come within a minute.
    expect(outcomes.stats().records).toBeNull();
    expect(builds).toHaveBeenCalledTimes(1);
    at(Date.now() + MINUTE);
    await outcomes.alarm();
    const removed = outcomes.stats();
    expect(builds).toHaveBeenCalledTimes(2);
    expect(removed.records.calls).toBeNull();
    expect(storedRows()).toBe(1);
    fail();
    expect(outcomes.undoSetAside("Q0AB")).toEqual({ outcomes: 3, stations: 1, scores: 3, counted: 3 });
    expect(db.prepare("SELECT call FROM set_aside").all()).toEqual([]);
    expect(storedRows()).toBe(0);
    at(Date.now() + MINUTE);
    await outcomes.alarm();
    expect(outcomes.stats().records.calls).toBe(15);
    expect(builds).toHaveBeenCalledTimes(4);
  });

  it("does not fail the alarm: the rest of it stands, and the alarm the next request asks for builds", async () => {
    history();
    fail();
    await expect(outcomes.alarm()).resolves.toBeUndefined();
    expect(builds).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalled();
    expect(storedRows()).toBe(0);
    // The hour's other work was done: today's figures, the week's, the chain.
    expect(db.prepare("SELECT COUNT(*) AS n FROM stats_today").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM stats_weeks").get()).toEqual({ n: 1 });
    expect((db.prepare("SELECT COUNT(*) AS n FROM fingerprints").get() as { n: number }).n).toBeGreaterThan(0);
    expect(outcomes.stats().records).toBeNull();
    expect(builds).toHaveBeenCalledTimes(1);
    at(Date.now() + MINUTE);
    await outcomes.alarm();
    expect(builds).toHaveBeenCalledTimes(2);
    expect(storedRows()).toBe(1);
  });
});
