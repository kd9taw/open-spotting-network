// The hourly sweep's work must not grow with every record held: a copy past eight days is
// checked against the calls made around it, by the index on their time, never against every
// record. And what it deletes, keeps and cuts is what it was before it used the index.

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));

const { Outcomes } = await import("../src/outcomes");

const HOUR = 3_600_000, DAY = 24 * HOUR, WINDOW = 180_000;
const NOW = 1_800_000_000_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

/** An Outcomes object on an empty store, and every statement its alarm runs with its plan. */
function open() {
  const db = new DatabaseSync(":memory:");
  const ran: { query: string; plan: string }[] = [];
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      if (!/^\s*CREATE/.test(query)) ran.push({ query, plan: (db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...bindings) as { detail: string }[]).map((r) => r.detail).join("\n") });
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const ctx = {
    storage: { sql, transactionSync: <T>(f: () => T) => f(), sync: async () => {}, getAlarm: async () => NOW + HOUR, setAlarm: async () => {} },
    blockConcurrencyWhile: (f: () => Promise<void>) => f(),
  };
  const outcomes = new Outcomes(ctx as never, {} as never);
  ran.length = 0;
  return { db, outcomes, ran };
}

describe("the hourly sweep's work", () => {
  it("looks for an old copy's calls by the index on their time, and reads the old copies alone", async () => {
    const { outcomes, ran } = open();
    await outcomes.alarm();
    const both = ran.filter((r) => /score_rows/.test(r.query) && /outcome_rows/.test(r.query));
    expect(both.map((r) => r.query.trim().split(" ")[0])).toEqual(["DELETE", "DELETE", "SELECT"]);
    for (const { plan } of both) {
      expect(plan).toMatch(/SEARCH o USING INDEX outcome_rows_t/);
      expect(plan).toMatch(/SEARCH (score_rows|s) USING INDEX score_rows_at \((at>\? AND )?at<\?\)/);
      expect(plan).not.toMatch(/SCAN (o|s|score_rows)\b/);
    }
  });

  it("reads no copy for removals when none is 30 days old", async () => {
    const { db, outcomes, ran } = open();
    db.prepare("INSERT INTO set_aside (call, at) VALUES ('Q0NEW', ?)").all(NOW - 29 * DAY);
    await outcomes.alarm();
    expect(ran.filter((r) => /SCAN score_rows/.test(r.plan))).toEqual([]);
  });
});

/** The two queries as they were before they used the index. */
const OLD_DROP = `DELETE FROM score_rows WHERE at < ? AND NOT EXISTS (
  SELECT 1 FROM outcome_rows o
  WHERE o.record ->> 'kind' = 'call'
    AND o.record ->> 'call' = score_rows.note ->> 'call'
    AND o.record ->> 'band' = score_rows.note ->> 'band'
    AND o.record ->> 'mode' = score_rows.note ->> 'mode'
    AND (o.record ->> 't') * 1000 BETWEEN score_rows.at AND score_rows.at + ?)`;
const OLD_CUT = `SELECT s.id, s.note, json_group_array(o.record ->> 'dx') AS dx
  FROM score_rows s JOIN outcome_rows o
    ON o.record ->> 'kind' = 'call'
   AND o.record ->> 'call' = s.note ->> 'call'
   AND o.record ->> 'band' = s.note ->> 'band'
   AND o.record ->> 'mode' = s.note ->> 'mode'
   AND (o.record ->> 't') * 1000 BETWEEN s.at AND s.at + ?
  WHERE s.at < ? AND s.note ->> 'cut' IS NULL
  GROUP BY s.id`;
const OLD_SET_ASIDE = ["outcome_rows.record", "station_rows.record", "score_rows.note"].map((c) => {
  const t = c.split(".")[0];
  return `DELETE FROM ${t} WHERE EXISTS (SELECT 1 FROM set_aside s WHERE s.call = ${c} ->> 'call' AND ${t}.at <= s.at AND s.at < ?)`;
});

type Row = { id: number; at: number; note: string };
const copies = (db: DatabaseSync) => db.prepare("SELECT id, at, note FROM score_rows ORDER BY id").all() as Row[];

/** The sweep as it was, from the queries above. */
function oldSweep(db: DatabaseSync) {
  for (const q of OLD_SET_ASIDE) db.prepare(q).all(NOW - 30 * DAY);
  db.prepare(OLD_DROP).all(NOW - 8 * DAY, WINDOW);
  for (const r of db.prepare(OLD_CUT).all(WINDOW, NOW - 8 * DAY) as { id: number; note: string; dx: string }[]) {
    const called = new Set(JSON.parse(r.dx) as string[]);
    const note = JSON.parse(r.note) as { scores: { call: string }[] };
    db.prepare("UPDATE score_rows SET note = ? WHERE id = ?").all(JSON.stringify({ ...note, scores: note.scores.filter((s) => called.has(s.call)), cut: true }), r.id);
  }
}

/** A repeatable random number in [0, 1). */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("what the sweep deletes, keeps and cuts", () => {
  it("is, row by row, what the queries gave before they used the index, over random stores", async () => {
    const seen = { deleted: 0, cut: 0, young: 0, edge: 0, text: 0, setAside: 0 };
    for (let seed = 1; seed <= 150; seed++) {
      const rnd = random(seed);
      const pick = <T>(list: T[]) => list[Math.floor(rnd() * list.length)]!;
      const calls = ["Q0AA", "Q0BB", "Q0CC"], bands = ["20m", "40m"], modes = ["FT8", "FT4"], dxs = ["Q1DX", "Q2DX", "Q3DX"];
      const scores: [number, string][] = [], records: [number, string][] = [], asked: [string, number][] = [];
      for (let i = 0; i < 40; i++) {
        // About the eight-day cut, the 30-day one, and on whole seconds half the time.
        const about = pick([NOW - 8 * DAY, NOW - 9 * DAY, NOW - 31 * DAY, NOW - DAY]);
        let at = about + Math.floor((rnd() - 0.5) * 600_000);
        if (rnd() < 0.5) at = Math.floor(at / 1000) * 1000;
        if (rnd() < 0.05) at = pick([NOW - 8 * DAY, NOW - 8 * DAY - 1]);
        if (rnd() < 0.03) at = pick([0, 1, 999, 1000]);
        const key = { call: pick(calls), band: pick(bands), mode: pick(modes) };
        scores.push([at, JSON.stringify({ ...key, scores: dxs.map((call) => ({ call, p: null, show: false })), ...(rnd() < 0.2 && { cut: true }) })]);
        for (let n = Math.floor(rnd() * 3); n > 0; n--) {
          const s = at / 1000;
          const t = pick<unknown>([
            s, s + 180, // each end exactly, with a fraction when `at` has one
            Math.floor(s), Math.ceil(s), Math.floor(s) + 180, Math.ceil(s) + 180, Math.floor(s) - 1, Math.ceil(s) + 181,
            s - 0.001, s + 180.001, s - 1e-7, s + 180 + 1e-7, s + rnd() * 180, Math.floor(s + rnd() * 400 - 100),
            String(Math.ceil(s)), String(s + 180), `${Math.ceil(s)}x`, "", "x", null, undefined, true, [Math.ceil(s)], {}, -1, 1e300,
          ]);
          if (t === s || t === s + 180) seen.edge++;
          if (typeof t === "string") seen.text++;
          const same = rnd() < 0.8;
          records.push([at + 1000, JSON.stringify({ kind: rnd() < 0.9 ? "call" : "qsy", call: same ? key.call : pick(calls), band: same ? key.band : pick(bands), mode: same ? key.mode : pick(modes), t, dx: pick(dxs), n: records.length })]);
        }
      }
      for (const call of calls) if (rnd() < 0.3) asked.push([call, pick([NOW - 30 * DAY, NOW - 30 * DAY - 1, NOW - 30.5 * DAY, NOW - 2 * DAY])]);
      const fill = (db: DatabaseSync) => {
        for (const s of scores) db.prepare("INSERT INTO score_rows (at, note) VALUES (?, ?)").all(...s);
        for (const r of records) db.prepare("INSERT INTO outcome_rows (at, record) VALUES (?, ?)").all(...r);
        for (const r of records) db.prepare("INSERT OR IGNORE INTO station_rows (at, record) VALUES (?, ?)").all(...r);
        for (const a of asked) db.prepare("INSERT INTO set_aside (call, at) VALUES (?, ?)").all(...a);
      };
      const before = open(), after = open();
      fill(before.db);
      fill(after.db);
      oldSweep(before.db);
      // The sweep's own steps: the rest of the alarm is built from records the intake has checked.
      const o = after.outcomes as unknown as { dropSetAside(): void; intake: { sweep(): number }; cutKeptScores(): void };
      o.dropSetAside();
      o.intake.sweep();
      o.cutKeptScores();

      const left = copies(after.db);
      expect(left, `store ${seed}`).toEqual(copies(before.db));
      for (const t of ["outcome_rows", "station_rows"]) {
        const all = (db: DatabaseSync) => db.prepare(`SELECT id, at, record FROM ${t} ORDER BY id`).all();
        expect(all(after.db), `store ${seed}, ${t}`).toEqual(all(before.db));
        if (t === "outcome_rows") seen.setAside += records.length - all(after.db).length;
      }
      seen.deleted += scores.length - left.length;
      const was = new Map(scores.map(([, note], i) => [i + 1, note]));
      seen.cut += left.filter((r) => r.note !== was.get(r.id)).length;
      seen.young += left.filter((r) => r.at >= NOW - 8 * DAY).length;
    }
    // The stores did hold each case.
    for (const n of Object.values(seen)) expect(n).toBeGreaterThan(100);
  }, 60_000);
});
