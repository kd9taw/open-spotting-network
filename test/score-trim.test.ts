// The early trim of score copies no call followed (UNFOLLOWED_KEPT_MS): two days
// (decision 235). The hourly alarm deletes such copies once they are that old, a bounded batch at
// a time, and nothing else; null turns it off, and decision 63's eight days stand.

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));

const { Outcomes, UNFOLLOWED_KEPT_MS } = await import("../src/outcomes");

const HOUR = 3_600_000, DAY = 24 * HOUR;
const NOW = 1_800_000_000_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

type Trim = { unfollowedKeptMs: number | null; unfollowedPerAlarm: number };

/** An Outcomes object on an empty store, every statement its alarm runs with its plan, and whether it set its next alarm. */
function open(fail?: RegExp) {
  const db = new DatabaseSync(":memory:");
  const ran: { query: string; plan: string }[] = [];
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      if (fail?.test(query)) throw new Error("storage fault");
      if (!/^\s*CREATE/.test(query)) ran.push({ query, plan: (db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...(bindings as never[])) as { detail: string }[]).map((r) => r.detail).join("\n") });
      const rows = db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const set: number[] = [];
  const ctx = {
    storage: { sql, transactionSync: <T>(f: () => T) => f(), getAlarm: async () => NOW + HOUR, setAlarm: async (t: number) => void set.push(t) },
    blockConcurrencyWhile: (f: () => Promise<void>) => f(),
  };
  const outcomes = new Outcomes(ctx as never, {} as never);
  ran.length = 0;
  return { db, outcomes, ran, set, trim: outcomes as unknown as Trim };
}

/** A copy for Q0AA on 20m FT8 made `age` ago, and its id. */
const copy = (db: DatabaseSync, age: number, call = "Q0AA") =>
  (db.prepare("INSERT INTO score_rows (at, note) VALUES (?, ?) RETURNING id").get(NOW - age, JSON.stringify({ call, band: "20m", mode: "FT8", scores: [{ call: "Q1DX", p: null, show: false }] })) as { id: number }).id;
/** A call record by Q0AA on 20m FT8 made `afterMs` after the copy made `age` ago. */
const call = (db: DatabaseSync, age: number, afterMs: number) =>
  db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, 's', ?)").all(NOW, JSON.stringify({ kind: "call", call: "Q0AA", band: "20m", mode: "FT8", dx: "Q1DX", t: (NOW - age + afterMs) / 1000 }));
const ids = (db: DatabaseSync) => (db.prepare("SELECT id FROM score_rows ORDER BY id").all() as { id: number }[]).map((r) => r.id);

describe("the early trim of unfollowed score copies", () => {
  it("is on at two days: the alarm deletes an unfollowed copy past them and keeps a followed one", async () => {
    expect(UNFOLLOWED_KEPT_MS).toBe(2 * DAY);
    const { db, outcomes } = open();
    const young = copy(db, 2 * DAY - 60_000);
    copy(db, 2 * DAY + 60_000);
    const followed = copy(db, 3 * DAY);
    call(db, 3 * DAY, 60_000);
    await outcomes.alarm();
    expect(ids(db)).toEqual([young, followed]);
  });

  it("off, keeps every copy younger than eight days, followed or not", async () => {
    const { db, outcomes, ran, trim } = open();
    trim.unfollowedKeptMs = null;
    const kept = [HOUR, DAY, 3 * DAY, 7 * DAY, 8 * DAY - HOUR].map((age) => copy(db, age));
    const old = copy(db, 8 * DAY + HOUR);
    await outcomes.alarm();
    await outcomes.alarm();
    // Only decision 63's own rule deletes: the one unfollowed copy past eight days.
    expect(ids(db)).toEqual(kept);
    expect(ids(db)).not.toContain(old);
    // And no statement of the trim ran.
    expect(ran.filter((r) => /DELETE FROM score_rows WHERE id IN/.test(r.query))).toEqual([]);
  });

  it("on, deletes unfollowed copies past its time and keeps followed ones and younger ones", async () => {
    const { db, outcomes, trim } = open();
    trim.unfollowedKeptMs = 2 * DAY;
    const young = [HOUR, 2 * DAY - 60_000].map((age) => copy(db, age));
    const followed = copy(db, 3 * DAY);
    call(db, 3 * DAY, 60_000);
    // Followed at the window's far end, and a call too late, by another band, and by another callsign.
    const edge = copy(db, 4 * DAY);
    call(db, 4 * DAY, 180_000);
    const late = copy(db, 5 * DAY);
    call(db, 5 * DAY, 181_000);
    const other = copy(db, 6 * DAY, "Q0BB");
    const plain = [2 * DAY + 60_000, 7 * DAY].map((age) => copy(db, age));
    await outcomes.alarm();
    expect(ids(db)).toEqual([...young, followed, edge]);
    expect(ids(db)).not.toContain(late);
    expect(ids(db)).not.toContain(other);
    for (const id of plain) expect(ids(db)).not.toContain(id);
  });

  it("on, deletes at most its batch in one alarm, oldest first, and goes on at the next", async () => {
    const { db, outcomes, trim } = open();
    trim.unfollowedKeptMs = DAY;
    trim.unfollowedPerAlarm = 3;
    const all = [2, 3, 4, 5, 6, 7, 7.5].map((d) => copy(db, d * DAY));
    const young = copy(db, HOUR);
    await outcomes.alarm();
    expect(ids(db)).toEqual([...all.slice(0, 4), young]);
    await outcomes.alarm();
    expect(ids(db)).toEqual([all[0]!, young]);
    await outcomes.alarm();
    expect(ids(db)).toEqual([young]);
  });

  it("on, reads only the copies between its time and eight days, by the index on their time", async () => {
    const { db, outcomes, ran, trim } = open();
    trim.unfollowedKeptMs = 2 * DAY;
    copy(db, 3 * DAY);
    await outcomes.alarm();
    const trims = ran.filter((r) => /DELETE FROM score_rows WHERE id IN/.test(r.query));
    expect(trims).toHaveLength(1);
    expect(trims[0]!.plan).toMatch(/SEARCH score_rows USING INDEX score_rows_at \(at>\? AND at<\?\)/);
    expect(trims[0]!.plan).toMatch(/SEARCH o USING INDEX outcome_rows_t/);
    expect(trims[0]!.plan).not.toMatch(/SCAN (o|score_rows)\b/);
  });

  it("on, a fault in it is logged and costs neither the rest of the alarm nor the next one", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, outcomes, set, trim } = open(/DELETE FROM score_rows WHERE id IN/);
    trim.unfollowedKeptMs = DAY;
    const kept = copy(db, 3 * DAY);
    await outcomes.alarm();
    expect(set).toHaveLength(1);
    expect(ids(db)).toEqual([kept]);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("unfollowed copies"), "storage fault");
    logged.mockRestore();
  });
});
