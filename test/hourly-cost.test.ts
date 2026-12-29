// The hour's own work must cost what the hour brought, not what is stored: on 28 December 2026 it
// looked again at every score copy a call had followed, each about 11 KB, until it took the 30 s an
// object may. A copy looked at once is not looked at again, a long look is made in steps with other
// requests answered between them, and what is deleted, kept and cut is, alarm by alarm, what it was.

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));

const { Outcomes } = await import("../src/outcomes");

const HOUR = 3_600_000, DAY = 24 * HOUR;
const NOW = Date.UTC(2027, 0, 13, 5); // a Wednesday, 05:00Z

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

type Knobs = { unfollowedPerAlarm: number; sweepStep: number };
type Steps = { alarm(info?: { isRetry: boolean }): Promise<void>; dropSetAside(): void };
type Store = ReturnType<typeof open>;

/**
 * An Outcomes object on an empty store. With `count`, `notes` holds the copies whose text was read
 * (the JSON operator is counted, by the `copy` number the copies of these tests carry) and `plans`
 * the plan of each statement. `cutIn` is the statements left before the object is lost.
 */
function open(count = true) {
  const db = new DatabaseSync(":memory:");
  const seen = { notes: new Set<number>(), plans: [] as string[], queries: [] as string[], cutIn: Infinity };
  if (count) db.function("->>", { deterministic: true }, ((json: string | null, key: string) => {
    if (json === null) return null;
    const record = JSON.parse(json);
    if (record.copy !== undefined) seen.notes.add(record.copy);
    const v = record[key];
    return v === undefined || v === null ? null : typeof v === "object" ? JSON.stringify(v) : typeof v === "boolean" ? Number(v) : v;
  }) as never);
  let depth = 0;
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      if (--seen.cutIn < 0) throw new Error("object lost");
      seen.queries.push(query);
      if (count && !/^\s*(CREATE|ALTER|PRAGMA)/.test(query)) seen.plans.push(...(db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...bindings) as { detail: string }[]).map((r) => r.detail));
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const transactionSync = <T>(f: () => T): T => {
    const at = `s${depth++}`;
    db.exec(`SAVEPOINT ${at}`);
    try {
      const got = f();
      db.exec(`RELEASE ${at}`);
      return got;
    } catch (e) {
      db.exec(`ROLLBACK TO ${at}; RELEASE ${at}`);
      throw e;
    } finally {
      depth--;
    }
  };
  const ctx = {
    storage: { sql, transactionSync, sync: async () => {}, getAlarm: async () => 1, setAlarm: async () => {} },
    blockConcurrencyWhile: (f: () => Promise<void>) => f(),
  };
  const start = () => new Outcomes(ctx as never, {} as never) as unknown as Knobs & Steps;
  return { db, seen, start, outcomes: start() };
}

const DX = ["Q1DX", "Q2DX", "Q3DX"];
let copies = 0, records = 0;
beforeEach(() => void (copies = records = 0));
const addCopy = (dbs: DatabaseSync[], at: number, call = "Q0AA", band = "20m") => {
  const note = JSON.stringify({ copy: ++copies, call, band, mode: "FT8", scores: DX.map((dx) => ({ call: dx, p: null, show: false })) });
  for (const db of dbs) db.prepare("INSERT INTO score_rows (at, note) VALUES (?, ?)").all(at, note);
};
const addCall = (dbs: DatabaseSync[], at: number, t: unknown, call = "Q0AA", band = "20m", dx = "Q1DX") => {
  const record = JSON.stringify({ kind: "call", call, band, mode: "FT8", dx, t, app: `x/${++records}` });
  for (const db of dbs) db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, 's', ?)").all(at, record);
};

describe("the cost of the hour's work", () => {
  /** A store of `days` days, each hour with a copy a call followed and, in the last two days, one none did. */
  const history = (days: number) => {
    const s = open();
    for (let at = NOW - days * DAY + 60_000; at < NOW; at += HOUR) {
      addCopy([s.db], at);
      addCall([s.db], at + 61_000, at / 1000 + 60);
      if (at > NOW - 2 * DAY) addCopy([s.db], at + 600_000);
    }
    return s;
  };
  /** The copies read by the alarm of an hour after some have run. */
  const hourly = async (s: Store) => {
    for (let h = 0; h < 3; h++) {
      vi.setSystemTime(NOW + h * HOUR);
      s.seen.notes.clear();
      s.seen.plans.length = s.seen.queries.length = 0;
      await s.outcomes.alarm();
    }
    return s.seen.notes.size;
  };

  it("reads the copies come of age in the hour, however many days are stored", async () => {
    const short = await hourly(history(9)), long = await hourly(history(27));
    expect(long).toBe(short);
    // At two days: one followed, one not. At eight: one, to be cut. And the chain's own few.
    expect(long).toBeLessThanOrEqual(10);
  }, 60_000);

  it("walks the length of no table that grows with the history", async () => {
    // The two indexes left out hold, as a rule, nothing: band changes, and rows gone that still have their text.
    const s = history(12);
    await hourly(s);
    expect(s.seen.plans.filter((p) => /^SCAN (o|s|c|outcome_rows|station_rows|score_rows|chain_rows|called_(rows|by|counts|totals))\b(?!.*(outcome_rows_qsy|chain_rows_gone))/.test(p))).toEqual([]);
  });

  it("reads for a removal 30 days old only the copies that can be old enough", async () => {
    const s = open(), before = NOW - 31 * DAY;
    addCopy([s.db], before); // copy 1, the removal's
    for (let i = 0; i < 50; i++) addCopy([s.db], NOW - 20 * DAY + i * HOUR);
    s.db.exec(`INSERT INTO set_aside (call, at) VALUES ('Q0AA', ${before + 1000})`);
    s.seen.notes.clear();
    s.outcomes.dropSetAside();
    expect([...s.seen.notes]).toEqual([1]);
    expect(s.db.prepare("SELECT COUNT(*) AS n, MIN(id) AS first FROM score_rows").all()).toEqual([{ n: 50, first: 2 }]);
  });

  it("goes on after a cut-off from the last step done, not from the beginning", async () => {
    const s = history(12);
    s.outcomes.sweepStep = 10;
    s.seen.queries.length = 0;
    await s.outcomes.alarm();
    const whole = s.seen.queries.length, looked = s.seen.notes.size;
    const again = history(12);
    again.outcomes.sweepStep = 10;
    again.seen.cutIn = Math.floor(whole / 2);
    await again.outcomes.alarm().catch(() => {});
    again.seen.cutIn = Infinity;
    const first = again.seen.notes.size;
    again.seen.notes.clear();
    const next = again.start();
    next.sweepStep = 10;
    await next.alarm({ isRetry: true });
    expect(first).toBeGreaterThan(50);
    // At most the step cut off is looked at twice, and the chain's and the figures' own few.
    expect(first + again.seen.notes.size).toBeLessThanOrEqual(looked + 20);
  });

  it("answers other requests between the steps of a long look", async () => {
    const s = history(12);
    s.outcomes.sweepStep = 10;
    let turns = 0;
    const turn = () => void (turns++, timer = setTimeout(turn, 0));
    let timer = setTimeout(turn, 0);
    const at: number[] = [];
    const exec = s.db.prepare.bind(s.db);
    s.db.prepare = (q: string) => (/^\s*DELETE FROM score_rows/.test(q) && at.push(turns), exec(q));
    await s.outcomes.alarm();
    clearTimeout(timer);
    // About 240 copies past two days, 10 a step.
    expect(at.length).toBeGreaterThan(20);
    // Only the first look past two days and the first past eight may share a turn with what came before.
    expect(at.length - new Set(at).size).toBeLessThanOrEqual(2);
  });
});

/** The hour's three sweeps as they were before 29 December 2026, on the store itself. */
const FOLLOWED = (s: string) => `o.record ->> 'kind' = 'call' AND o.record ->> 'call' = ${s}.note ->> 'call'
  AND o.record ->> 'band' = ${s}.note ->> 'band' AND o.record ->> 'mode' = ${s}.note ->> 'mode'
  AND (o.record ->> 't') * 1000 BETWEEN ${s}.at AND ${s}.at + 180000`;
function oldAlarm(db: DatabaseSync, dropSetAside: () => void, perAlarm: number) {
  const now = Date.now();
  db.prepare(`DELETE FROM score_rows WHERE id IN (SELECT id FROM score_rows WHERE at >= ? AND at < ?
    AND NOT EXISTS (SELECT 1 FROM outcome_rows o WHERE ${FOLLOWED("score_rows")}) ORDER BY at LIMIT ?)`).all(now - 8 * DAY, now - 2 * DAY, perAlarm);
  dropSetAside();
  db.prepare(`DELETE FROM score_rows WHERE at < ? AND NOT EXISTS (SELECT 1 FROM outcome_rows o WHERE ${FOLLOWED("score_rows")})`).all(now - 8 * DAY);
  const cut = db.prepare(`SELECT s.id, s.note, json_group_array(o.record ->> 'dx') AS dx FROM score_rows s JOIN outcome_rows o ON ${FOLLOWED("s")}
    WHERE s.at < ? AND s.note ->> 'cut' IS NULL GROUP BY s.id`).all(now - 8 * DAY) as { id: number; note: string; dx: string }[];
  for (const r of cut) {
    const called = JSON.parse(r.dx) as string[], note = JSON.parse(r.note) as { scores: { call: string }[] };
    db.prepare("UPDATE score_rows SET note = ? WHERE id = ?").all(JSON.stringify({ ...note, scores: note.scores.filter((x) => called.includes(x.call)), cut: true }), r.id);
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

describe("what the hour's work deletes, keeps and cuts", () => {
  it("is, alarm by alarm, what it was, over random weeks", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const met = { deleted: 0, cut: 0, late: 0, text: 0, limited: 0, lost: 0, rolledBack: 0, goneCalls: 0 };
    for (let seed = 1; seed <= 30; seed++) {
      const rnd = random(seed), upTo = (n: number) => Math.floor(rnd() * n);
      const pick = <T>(list: T[]) => list[upTo(list.length)]!;
      copies = records = 0;
      const was = open(false), is = open(false), dbs = [was.db, is.db];
      // A store with few enough copies to a step, and where the batch is small no cut-off: it would take a second batch.
      const perAlarm = pick([3, 1000]);
      const set = (o: Knobs) => Object.assign(o, { sweepStep: pick([1, 2, 5, 1000]), unfollowedPerAlarm: perAlarm });
      set(is.outcomes);
      const all = (db: DatabaseSync, q: string, ...b: unknown[]) => db.prepare(q).all(...b) as Record<string, unknown>[];
      const state = (db: DatabaseSync) => ["score_rows", "outcome_rows", "set_aside", "chain_rows"].map((t) => all(db, `SELECT * FROM ${t}`));
      for (let now = NOW, n = 0; n < 45; n++) {
        // What the hours before the alarm brought.
        for (let i = upTo(8); i > 0; i--) {
          const call = pick(["Q0AA", "Q0BB", "Q0CC"]), band = pick(["20m", "40m"]);
          const at = now - upTo(HOUR), s = at / 1000;
          addCopy(dbs, at, call, band);
          for (let k = pick([0, 0, 1, 2]); k > 0; k--) {
            const t = pick<unknown>([s, s + 180, Math.ceil(s), Math.floor(s), s + 180.001, s + upTo(180), s + 60, String(Math.ceil(s))]);
            if (typeof t === "string") met.text++;
            // Stored up to ten minutes before it is made, the clocks being two.
            addCall(dbs, at + pick([-600_000, 1000, 60_000]), t, call, rnd() < 0.9 ? band : "15m", pick(DX));
          }
        }
        // A record that comes days after its copy was made, and may find it gone or looked at.
        const old = all(was.db, "SELECT at, note FROM score_rows WHERE at > ? ORDER BY at", now - 7 * DAY);
        if (old.length && rnd() < 0.6) {
          const c = pick(old), note = JSON.parse(c.note as string) as { call: string; band: string };
          addCall(dbs, now - 1000, (c.at as number) / 1000 + upTo(180), note.call, note.band, pick(DX));
          met.late++;
        }
        // A removal, one undone, and a record sent again after one.
        if (rnd() < 0.1) for (const db of dbs) all(db, "INSERT OR IGNORE INTO set_aside (call, at) VALUES ('Q0AA', ?)", now - 300_000);
        if (rnd() < 0.03) for (const db of dbs) all(db, "DELETE FROM set_aside WHERE at > ?", now - 5 * DAY);
        if (rnd() < 0.2) for (const db of dbs) all(db, "UPDATE outcome_rows SET at = ? WHERE id = (SELECT MIN(id) FROM outcome_rows WHERE record ->> 'call' = 'Q0AA')", now - 500);

        vi.setSystemTime(now);
        const count = (db: DatabaseSync, t: string) => all(db, `SELECT COUNT(*) AS n FROM ${t}`)[0]!.n as number;
        const before = count(was.db, "score_rows"), calls = count(was.db, "outcome_rows");
        oldAlarm(was.db, () => was.outcomes.dropSetAside(), perAlarm);
        met.deleted += before - count(was.db, "score_rows");
        met.goneCalls += calls - count(was.db, "outcome_rows");
        if (perAlarm === 3 && before - count(was.db, "score_rows") >= 3) met.limited++;
        const how = rnd();
        if (how < 0.15) {
          // The code from before, after a rollback.
          oldAlarm(is.db, () => is.outcomes.dropSetAside(), perAlarm);
          met.rolledBack++;
        } else {
          if (how < 0.5 && perAlarm > 3) {
            is.seen.cutIn = upTo(40);
            await is.outcomes.alarm().catch(() => void met.lost++);
            is.seen.cutIn = Infinity;
            is.outcomes = is.start();
            set(is.outcomes);
          }
          await is.outcomes.alarm({ isRetry: how < 0.5 });
        }
        for (const db of dbs) db.exec("DELETE FROM chain_rows");
        expect(state(is.db), `store ${seed}, alarm ${n}`).toEqual(state(was.db));
        now += pick([HOUR, HOUR, 6 * HOUR, DAY, 2 * DAY]);
      }
      met.cut += (all(was.db, "SELECT note FROM score_rows") as { note: string }[]).filter((r) => JSON.parse(r.note).cut).length;
    }
    for (const [what, n] of Object.entries(met)) expect(n, what).toBeGreaterThan(10);
  }, 300_000);

  it("leaves no copy at a step's edge, where many were made in the same millisecond", async () => {
    for (const age of [3, 9]) { // the trim's, the sweep's
      const s = open();
      s.outcomes.unfollowedPerAlarm = 3;
      s.outcomes.sweepStep = 2;
      for (let i = 0; i < 7; i++) addCopy([s.db], NOW - age * DAY);
      for (let i = 0; i < 7; i++) addCopy([s.db], NOW - age * DAY + 1);
      for (let h = 0; h < 8; h++) {
        vi.setSystemTime(NOW + h * HOUR);
        await s.outcomes.alarm();
      }
      expect(s.db.prepare("SELECT id FROM score_rows").all(), `${age} days`).toEqual([]);
    }
  });

  it("deletes a kept copy once the one call that followed it is deleted, by whichever code", async () => {
    // A call stored before a removal (its sender's clock ahead), and its copy, made after: only the call is set aside.
    for (const by of ["new", "old"]) {
      const s = open();
      addCopy([s.db], NOW - 31 * DAY);
      addCall([s.db], NOW - 31 * DAY - 60_000, (NOW - 31 * DAY) / 1000 + 60);
      s.db.exec(`INSERT INTO set_aside (call, at) VALUES ('Q0AA', ${NOW - 31 * DAY - 30_000})`);
      const left = () => s.db.prepare("SELECT id FROM score_rows").all().length;
      vi.setSystemTime(NOW - 2 * DAY); // 29 days after it
      await s.outcomes.alarm();
      expect(left()).toBe(1);
      vi.setSystemTime(NOW);
      if (by === "old") s.db.exec("DELETE FROM outcome_rows"); // as the code before deletes it
      await s.outcomes.alarm();
      expect(left(), by).toBe(0);
    }
  });
});
