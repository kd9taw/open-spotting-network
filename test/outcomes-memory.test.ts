// GET /v0/stats's midnight figures (statsStep) and a version's read size (countStep) at scale: read
// from the call rows a page at a time, never all at once, and the same figures as the
// whole-table computation they replace. That computation is kept below, as it was on
// 2026-12-09, as the reference the paged one is compared with on generated data.

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));

const { Outcomes } = await import("../src/outcomes");
const { canonical } = await import("../src/intake");
const { MIN_ATTEMPTS, MIN_USERS, base, countCalls, matchCalls } = await import("../src/gate0");
const { FLOOR, atLeastFloor, bandName, bandOrder, floored } = await import("../src/stats");
const { inForce } = await import("../src/versions");
type CallOutcome = import("../src/intake").CallOutcome;
type ScoreNote = import("../src/intake").ScoreNote;
type Cell = import("../src/stats").Cell;
type Version = import("../src/versions").Version;

const DAY = 86_400_000;
const START = Date.UTC(2027, 1, 1); // version 1's start, a 00:00 UTC
const PAGE = 2000; // the object's own page size, as src/outcomes.ts sets it

let db: DatabaseSync;
let outcomes: any;
/** While on, the rows each query reading call records (`returned`) or score copies (`copies`) returned. */
let watching = false;
let returned: number[];
let copies: number[];
/** Every query run, with its bindings, for the plan test. */
let ran: { query: string; bindings: unknown[] }[];
/** The alarm set, and after how many more queries the object is lost, as at a reset (never, when null). */
let alarmAt: number | null;
let resetIn: number | null;
/** While set, each query it matches fails and the object lives on. */
let refuse: RegExp | null;
/** What a Durable Object's SQLite takes in one value, and the most characters the object gave it in one. */
const VALUE_MAX = 2_000_000;
let largest: number;
/** While an alarm that may be cut off runs: the alarm set at its last commit. What came after is lost with it. */
let uncommitted: { alarmAt: number | null } | null;

function fresh() {
  db = new DatabaseSync(":memory:");
  alarmAt = null;
  resetIn = null;
  refuse = null;
  largest = 0;
  uncommitted = null;
  restart();
}

const run = (queries: string) => queries.split(";").forEach((q) => db.prepare(q).all());

/**
 * What the runtime commits when the object waits for storage.sync() or for blockConcurrencyWhile, not
 * when it only awaits setAlarm: seen in workerd 2026-12-01, by cutting an object off after each.
 */
function commit() {
  if (uncommitted) run("RELEASE turn; SAVEPOINT turn");
  if (uncommitted) uncommitted.alarmAt = alarmAt;
}

/** A new object over the same storage, with the runtime's transactions: what a cut-off one wrote is undone. */
function restart() {
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      if (resetIn !== null && resetIn-- <= 0) throw new Error("reset");
      if (refuse?.test(query)) throw new Error("refused");
      for (const b of bindings) if (typeof b === "string") {
        largest = Math.max(largest, b.length);
        if (b.length > VALUE_MAX) throw new Error("string or blob too big: SQLITE_TOOBIG");
      }
      const rows = db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
      ran.push({ query, bindings });
      const read = query.split("FROM")[0]!;
      if (watching && /FROM outcome_rows/.test(query) && /\brecord\b/.test(read)) returned.push(rows.length);
      if (watching && /FROM score_rows/.test(query)) copies.push(rows.length);
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  let depth = 0;
  const transactionSync = <T>(f: () => T): T => {
    const name = `s${depth++}`;
    run(`SAVEPOINT ${name}`);
    try {
      const got = f();
      run(`RELEASE ${name}`);
      return got;
    } catch (e) {
      run(`ROLLBACK TO ${name}; RELEASE ${name}`);
      throw e;
    } finally {
      depth--;
    }
  };
  const ctx = {
    storage: { sql, transactionSync, getAlarm: async () => alarmAt, setAlarm: async (at: number) => void (alarmAt = at), sync: async () => commit() },
    blockConcurrencyWhile: (f: () => Promise<void>) => (commit(), f()),
  };
  returned = [];
  copies = [];
  ran = [];
  outcomes = new Outcomes(ctx as never, { CONTACT_CURVE: "" } as never);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START + 21 * DAY + 8 * 3_600_000);
  fresh();
});
afterEach(() => vi.useRealTimers());

/** A small seeded generator, so a failure can be run again exactly. */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generated rows straight into the tables: `operators` base callsigns, each under its /P
 * and prefixed forms too, every form of Q0TEST, calls over the days around the start and
 * the 14-day floor, some operators past the cap of 100, few markers so the marker cap is
 * reached, disagreeing records, several calls in one second, records stored late,
 * copies of versions 0 and 1 (some with no score), and set-aside callsigns. Returns the
 * most rows any one second of call time holds.
 */
function generate(seed: number, operators: number) {
  const rnd = random(seed);
  const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
  const putCall = db.prepare("INSERT OR IGNORE INTO outcome_rows (at, sender, record) VALUES (?, ?, ?) RETURNING id");
  const putNote = db.prepare("INSERT INTO score_rows (at, note) VALUES (?, ?)");
  const perSecond = new Map<number, number>();
  const call = (at: number, sender: string, r: CallOutcome) => {
    if (putCall.all(at, sender, canonical(r)).length) perSecond.set(r.t, (perSecond.get(r.t) ?? 0) + 1);
  };
  const dxs = ["QA1XYZ", "QA1XYZ/P", "QL1AB", "QK2CD", "QY2EF", "Q0TEST"];
  const startS = START / 1000;
  const burstT = startS + 15 * 86400 + 3600; // many operators in one second
  for (let i = 0; i < operators; i++) {
    const b = `Q${i}AB`;
    const forms = i % 37 === 0 ? ["Q0TEST", "Q0TEST/P", "W1/Q0TEST"] : [b, b, b, `${b}/P`, `VE3/${b}`];
    const n = i % 23 === 0 ? 140 + Math.floor(rnd() * 40) : 15 + Math.floor(rnd() * 55);
    for (let k = 0; k < n; k++) {
      const callsign = pick(forms);
      const t = k === 0 && i % 3 === 0 ? burstT : startS + Math.floor((rnd() * 24 - 4) * 86400 / 60) * 60;
      const r: CallOutcome = {
        v: 1, kind: "call", call: callsign, app: pick(["osn-companion/0.2.3", "osn-companion/0.2.3", "osn-companion/0.2.3", "osn-companion/0.2.0", "wsjt-x/2.7.0"]),
        t, band: pick(["20m", "40m", "17m", "weird"]), mode: pick(["FT8", "FT8", "FT4"]), me: "EN52", dx: pick(dxs),
        snr: rnd() < 0.1 ? null : -10, snrAge: 30, ntx: 2 + Math.floor(rnd() * 4), init: pick(["me", "me", "me", "me", "cq", "tail"]),
        p: null, shown: null, ok: rnd() < 0.4, logged: rnd() < 0.3,
      };
      // Stored soon after, some late (past a midnight), a few before the call (t up to ten minutes ahead).
      const late = rnd();
      const at = t * 1000 + (late < 0.05 ? Math.floor(rnd() * 3 * DAY) : late < 0.08 ? -Math.floor(rnd() * 600_000) : Math.floor(rnd() * 600_000));
      const sender = `m${Math.floor(rnd() * 6)}`;
      call(at, sender, r);
      // Decision 43: a second record of the same call that disagrees, or (rarely) one only stored again.
      if (rnd() < 0.03) call(at + 5000, `m${Math.floor(rnd() * 6)}`, { ...r, ok: !r.ok });
      if (rnd() < 0.85) {
        const version = t * 1000 >= START ? (rnd() < 0.9 ? 1 : 0) : undefined;
        const p = rnd() < 0.05 ? null : rnd();
        const scores = [
          { call: rnd() < 0.5 ? r.dx : base(r.dx), p, show: rnd() < 0.5, ...(version === undefined ? {} : { version }) },
          { call: "QL1ZZ", p: 0.5, show: false, ...(version === undefined ? {} : { version }) },
        ];
        putNote.all(t * 1000 - Math.floor(rnd() * 200_000), JSON.stringify({ call: callsign, band: r.band, mode: r.mode, scores }));
      }
    }
  }
  // Removal requests: two callsigns wholly, one only for what it held before the start.
  for (const [c, at] of [["Q5AB", Date.now()], ["Q8AB/P", Date.now()], ["Q11AB", START]] as const) {
    db.prepare("INSERT INTO set_aside (call, at) VALUES (?, ?)").all(c, at);
  }
  db.prepare("INSERT INTO station_rows (at, record) VALUES (?, ?)").all(START, canonical({ v: 1, call: "Q1AB", powerW: 100, antenna: null, grid: "EN52" }));
  return Math.max(...perSecond.values());
}

const announce = (withdrawn: number | null = null) =>
  db.prepare("INSERT INTO score_versions (id, hash, params, start, announced, withdrawn) VALUES (1, 'h', '{}', ?, ?, ?)").all(START, START - 8 * DAY, withdrawn);
const callRows = () => (db.prepare("SELECT COUNT(*) AS n FROM outcome_rows").get() as { n: number }).n;

// ---- The whole-table computation, as src/outcomes.ts and src/stats.ts had it on 2026-12-09 ----

const DAYS = 30;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function oldRecordStats(records: CallOutcome[], described: string[], paired: string[], midnight: number) {
  const mine = records.filter((r) => base(r.call) !== "Q0TEST");
  const operators = new Set<string>();
  const byDay = new Map<string, Cell>(), byBand = new Map<string, Cell>(), byMode = new Map<string, Cell>();
  let contacts = 0;
  let firstDay: string | null = null;
  for (const r of mine) {
    const who = base(r.call), day = utcDay(r.t * 1000);
    operators.add(who);
    contacts += +r.ok;
    if (firstDay === null || day < firstDay) firstDay = day;
    for (const [cells, key] of [[byDay, day], [byBand, bandName(r.band)], [byMode, r.mode]] as const) {
      const c = cells.get(key) ?? cells.set(key, { calls: 0, contacts: 0, who: new Set() }).get(key)!;
      c.calls++;
      c.contacts += +r.ok;
      c.who.add(who);
    }
  }
  const enough = operators.size >= FLOOR;
  return {
    operators: atLeastFloor(operators.size),
    calls: enough ? mine.length : null,
    contacts: enough ? contacts : null,
    withScore: enough && (paired.length === 0 || new Set(paired.map(base)).size >= FLOOR) ? paired.length : null,
    stations: atLeastFloor(new Set(described.map(base).filter((c) => c !== "Q0TEST")).size),
    firstDay: enough ? firstDay : null,
    byDay: oldBreakdown(Array.from({ length: DAYS }, (_, i) => utcDay(midnight - (DAYS - i) * DAY)), byDay, "day"),
    byBand: oldBreakdown([...byBand.keys()].sort((a, b) => bandOrder(a) - bandOrder(b)), byBand, "band"),
    byMode: oldBreakdown(["FT8", "FT4"], byMode, "mode"),
  };
}

function oldBreakdown<K extends string>(keys: string[], cells: Map<string, Cell>, name: K) {
  const rest: Cell = { calls: 0, contacts: 0, who: new Set() };
  for (const [k, c] of cells) {
    if (keys.includes(k)) continue;
    rest.calls += c.calls;
    rest.contacts += c.contacts;
    for (const who of c.who) rest.who.add(who);
  }
  const figures = floored([...keys.map((k) => cells.get(k)), rest.calls > 0 ? rest : undefined]);
  return keys.map((k, i) => ({ [name]: k, ...figures[i]! }));
}

const SET_ASIDE_OUTCOMES = "EXISTS (SELECT 1 FROM set_aside s WHERE s.call = outcome_rows.record ->> 'call' AND outcome_rows.at <= s.at)";
const allCalls = (where: string, ...bindings: number[]) =>
  (db.prepare(`SELECT id, at, sender, record FROM outcome_rows WHERE record ->> 'kind' = 'call' AND ${where} AND NOT ${SET_ASIDE_OUTCOMES}`).all(...bindings) as { id: number; at: number; sender: string; record: string }[])
    .map((r) => ({ id: r.id, at: r.at, from: r.sender, record: JSON.parse(r.record) as CallOutcome }));

type Stored = { id: number; at: number; from: string; record: CallOutcome };
const SET_ASIDE_SCORES = "EXISTS (SELECT 1 FROM set_aside s WHERE s.call = score_rows.note ->> 'call' AND score_rows.at <= s.at)";
const WINDOW_MS = 180_000;

function oldNotesFor(calls: { record: CallOutcome }[]) {
  const byKey = new Map<string, { ms: number; dx: string }[]>();
  for (const { record: r } of calls) {
    const key = `${r.call} ${r.band} ${r.mode}`;
    (byKey.get(key) ?? byKey.set(key, []).get(key)!).push({ ms: r.t * 1000, dx: base(r.dx) });
  }
  if (byKey.size === 0) return [];
  let first = Infinity, last = -Infinity;
  for (const list of byKey.values()) {
    list.sort((a, b) => a.ms - b.ms);
    first = Math.min(first, list[0]!.ms);
    last = Math.max(last, list.at(-1)!.ms);
  }
  const heads = db.prepare(
    `SELECT id, at, (note ->> 'call') || ' ' || (note ->> 'band') || ' ' || (note ->> 'mode') AS key FROM score_rows
     WHERE at >= ? AND at <= ? AND NOT ${SET_ASIDE_SCORES}`).all(first - WINDOW_MS, last) as { id: number; at: number; key: string }[];
  const notes: { id: number; at: number; note: ScoreNote }[] = [];
  for (const h of heads) {
    const list = byKey.get(h.key);
    if (!list) continue;
    const dx = new Set<string>();
    for (const c of list) if (c.ms >= h.at && c.ms <= h.at + WINDOW_MS) dx.add(c.dx);
    if (dx.size === 0) continue;
    const note = JSON.parse((db.prepare("SELECT note FROM score_rows WHERE id = ?").get(h.id) as { note: string }).note) as ScoreNote;
    notes.push({ id: h.id, at: h.at, note: { ...note, scores: note.scores.filter((x) => dx.has(base(x.call))) } });
  }
  return notes;
}

function oldCountVersion(v: Version, calls: Stored[]) {
  const since = calls.filter((c) => c.record.t * 1000 >= v.start && c.at >= v.start);
  return countCalls(since, oldNotesFor(since), v.start / 1000, undefined, v.id);
}

function oldBuildStats() {
  const now = Date.now();
  const midnight = Math.floor(now / DAY) * DAY;
  const all = allCalls("at < ? AND (record ->> 't') < ?", midnight, midnight / 1000);
  const described = (db.prepare("SELECT DISTINCT record ->> 'call' AS call FROM station_rows WHERE at < ? AND NOT EXISTS (SELECT 1 FROM set_aside s WHERE s.call = station_rows.record ->> 'call' AND station_rows.at <= s.at)").all(midnight) as { call: string }[]).map((r) => r.call);
  const notes = oldNotesFor(all);
  const versions: Version[] = outcomes.versions();
  const running = versions.find((v) => v.id === inForce(versions, midnight).id);
  const gate = running ? oldCountVersion(running, all) : countCalls(all, notes, undefined, undefined, 0);
  const counted = new Set(gate.counted.map((a: { user: string }) => a.user)).size;
  const paired = matchCalls(all, notes).matched.map((m) => m.record.call);
  return {
    asOf: Math.floor(now / 1000),
    records: oldRecordStats(all.map((o) => o.record), described, paired, midnight),
    gate: { callsNeeded: MIN_ATTEMPTS, operatorsNeeded: MIN_USERS, calls: counted >= FLOOR ? gate.counted.length : null, operators: atLeastFloor(counted) },
  };
}

/** The figures the object builds, a step after another, as buildStats gave them. */
function built() {
  for (let n = 0; outcomes.statsStep(); n++) expect(n).toBeLessThan(2 * callRows() + 2);
  return { asOf: Math.floor(Date.now() / 1000), ...storedFigures() };
}
const storedFigures = () => {
  const row = db.prepare("SELECT reply FROM stats_midnight").get() as { reply: string } | undefined;
  return row && JSON.parse(row.reply);
};

/** As the size stood at `m`: a removal made since does not count. */
function oldSize(v: Version, m: number) {
  db.prepare("BEGIN").all();
  db.prepare("DELETE FROM set_aside WHERE at >= ?").all(m);
  const calls = allCalls("at < ? AND (record ->> 't') < ? AND (record ->> 't') >= ?", m, m / 1000, v.start / 1000);
  const { counted } = oldCountVersion(v, calls);
  db.prepare("ROLLBACK").all();
  return { calls: counted.length, operators: new Set(counted.map((a: { user: string }) => a.user)).size };
}

// ---- The tests ----

describe("the midnight figures: built a step at a time, the same figures", () => {
  for (const [name, seed, withVersion, page] of [
    ["version 0 counting, the object's page size", 1, false, PAGE],
    ["a running version, small pages that split seconds", 2, true, 13],
    ["a running version, pages of one", 3, true, 1],
    ["a version withdrawn while running, mid-size pages", 4, "withdrawn", 97],
  ] as const) {
    it(name, () => {
      const busiest = generate(seed, page === 1 ? 60 : 260);
      if (withVersion) announce(withVersion === "withdrawn" ? START + 3 * DAY : null);
      outcomes.callsPerPage = page;
      outcomes.copiesPerPage = 3 * page;
      const want = oldBuildStats();
      watching = true;
      const got = built();
      watching = false;
      expect(JSON.stringify(got)).toBe(JSON.stringify(want));
      // Exercised, not vacuous: figures shown, the gate counted, operators past the cap.
      expect(want.records.calls).toBeGreaterThan(0);
      expect(want.gate.calls).toBeGreaterThan(0);
      expect(Math.max(...returned)).toBeLessThanOrEqual(Math.max(page, busiest));
      expect(Math.max(...returned)).toBeLessThan(callRows() / 4);
    }, 60_000);
  }
});

describe("a version's count at a midnight: a page at a time, the same size at every midnight", () => {
  for (const [seed, page] of [[5, PAGE], [6, 211]] as const) {
    it(`seed ${seed}, pages of ${page}`, () => {
      const busiest = generate(seed, 300);
      announce();
      outcomes.callsPerPage = page;
      outcomes.copiesPerPage = 3 * page;
      const v: Version = outcomes.versions()[0];
      const met: boolean[] = [];
      for (let m = START + 12 * DAY; m <= START + 21 * DAY; m += DAY) {
        const want = oldSize(v, m);
        db.prepare("INSERT INTO read_build (one, version, midnight, after, retry) VALUES (1, 1, ?, ?, 0)").all(m, START / 1000 - 1);
        while (db.prepare("SELECT 1 FROM read_build").get()) {
          watching = true;
          returned = [];
          outcomes.countStep(v, m);
          watching = false;
          expect(returned.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(page + busiest + 2);
        }
        const { line } = db.prepare("SELECT line FROM chain_lines ORDER BY id DESC LIMIT 1").get() as { line: string };
        expect(JSON.parse(line)).toEqual({ ...want, midnight: new Date(m).toISOString().replace(".000", ""), version: 1 });
        met.push(want.calls >= MIN_ATTEMPTS && want.operators >= MIN_USERS);
      }
      // The size is crossed within the run, so counts on both sides of it are compared.
      expect(met).toContain(true);
      expect(met).toContain(false);
      expect(callRows()).toBeGreaterThan(4 * page);
    }, 60_000);
  }
});

describe("the paged reads use indexes, not a scan per page", () => {
  it("reads call rows by their time, and copies by theirs, through an index, as the object's own queries are written", () => {
    generate(8, 20);
    outcomes.callsPerPage = 50;
    outcomes.copiesPerPage = 50;
    built();
    const plan = ({ query, bindings }: { query: string; bindings: unknown[] }) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...(bindings as never[])) as { detail: string }[]).map((r) => r.detail).join("; ");
    const pages = ran.filter((r) => /FROM outcome_rows/.test(r.query) && /LIMIT \?$/.test(r.query.trim()));
    const heads = ran.filter((r) => /FROM score_rows/.test(r.query) && /LIMIT \?$/.test(r.query.trim()));
    expect(pages.length).toBeGreaterThan(1);
    expect(heads.length).toBeGreaterThan(1);
    for (const q of [pages[0]!, heads[0]!]) expect(plan(q)).not.toMatch(/TEMP B-TREE|SCAN (outcome|score)_rows/);
    expect(plan(pages[0]!)).toMatch(/USING INDEX outcome_rows_t/);
    expect(plan(heads[0]!)).toMatch(/USING (COVERING )?INDEX score_rows_at/);
  });
});

describe("notesFor: the copies a page can be matched to are read in slices", () => {
  it("holds no more than a slice of copies when two calls days apart share a page among many copies", () => {
    // Two calls eight days apart, in one page, and a copy a minute from 40 other operators between them.
    const put = db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, ?, ?)");
    const note = db.prepare("INSERT INTO score_rows (at, note) VALUES (?, ?)");
    const startS = START / 1000;
    for (const [call, t] of [["Q1AB", startS + 3600], ["Q2AB", startS + 8 * 86400 + 3600]] as const) {
      put.all(t * 1000 + 1000, "m1", canonical({ v: 1, kind: "call", call, app: "osn-companion/0.2.3", t, band: "20m", mode: "FT8", me: "EN52", dx: "QA1XYZ", snr: -10, snrAge: 30, ntx: 3, init: "me", p: null, shown: null, ok: true, logged: true } as CallOutcome));
      note.all(t * 1000 - 30_000, JSON.stringify({ call, band: "20m", mode: "FT8", scores: [{ call: "QA1XYZ", p: 0.4, show: true, version: 0 }] }));
    }
    for (let ms = START; ms < START + 8 * DAY + 2 * 3_600_000; ms += 60_000) {
      for (let k = 0; k < 2; k++) note.all(ms + k, JSON.stringify({ call: `Q${k}XX`, band: "20m", mode: "FT8", scores: [{ call: "QA1XYZ", p: 0.4, show: true }] }));
    }
    outcomes.copiesPerPage = 300;
    const want = oldBuildStats();
    watching = true;
    // As the chain reads an hour's calls, one of them sent days late: the copies near the two calls, not those between.
    const notes = outcomes.notesFor(allCalls("1"));
    watching = false;
    expect(notes).toHaveLength(2);
    expect(copies.reduce((a, b) => a + b)).toBeLessThan(30);
    watching = true;
    const got = built();
    watching = false;
    expect(JSON.stringify(got)).toBe(JSON.stringify(want));
    expect(Math.max(...copies)).toBeLessThanOrEqual(300);
    expect((db.prepare("SELECT COUNT(*) AS n FROM score_rows").get() as { n: number }).n).toBeGreaterThan(20 * 300);
  });
});

describe("the midnight figures in steps, over alarms", () => {
  const HOUR = 3_600_000;
  const aside = (call: string) => db.prepare("INSERT INTO set_aside (call, at) VALUES (?, ?)").all(call, Date.now());
  /** The counts so far of the build under way, put together; undefined when there is none. */
  const state = () => (db.prepare("SELECT (SELECT group_concat(text, '') FROM (SELECT text FROM stats_build_state ORDER BY n)) AS state FROM stats_build").get() as { state: string } | undefined)?.state;
  /** Runs the alarm set, at its time. */
  const nextAlarm = async () => {
    vi.setSystemTime(Math.max(Date.now(), alarmAt!));
    alarmAt = null;
    await outcomes.alarm();
  };
  const finish = async () => {
    let n = 0;
    for (; state() !== undefined; n++) {
      expect(n).toBeLessThan(500);
      await nextAlarm();
    }
    return n;
  };
  const wanted = () => {
    const { asOf: _, ...figures } = oldBuildStats();
    return JSON.stringify(figures);
  };
  const small = () => {
    outcomes.callsPerPage = 100;
    outcomes.copiesPerPage = 100;
  };
  const begin = async (seed: number, operators = 40) => {
    generate(seed, operators);
    small();
    await outcomes.alarm();
    expect(state()).toBeDefined();
  };

  it("gives the same figures after late records, removals and an undo, and under the floor", async () => {
    generate(9, 60);
    announce();
    small();
    expect(JSON.stringify(built())).toBe(JSON.stringify(oldBuildStats()));
    outcomes.setAside("Q7AB");
    outcomes.setAside("Q23AB");
    built();
    expect(JSON.stringify(storedFigures())).toBe(wanted());
    outcomes.undoSetAside("Q7AB");
    built();
    expect(JSON.stringify(storedFigures())).toBe(wanted());
    // The next day, with records sent today of calls made days ago.
    for (let k = 0; k < 150; k++) {
      db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, 'm1', ?)").all(Date.now(), canonical({
        v: 1, kind: "call", call: `Q${k % 9}LATE`, app: "osn-companion/0.2.3", t: Math.floor((Date.now() - 6 * DAY) / 1000) + k, band: "20m", mode: "FT8", me: "EN52",
        dx: "QA1XYZ", snr: -10, snrAge: 30, ntx: 3, init: "me", p: null, shown: null, ok: true, logged: true } as CallOutcome));
    }
    const before = storedFigures().records.calls;
    vi.setSystemTime(Date.now() + 40 * DAY); // and most days before the 30
    built();
    expect(JSON.stringify(storedFigures())).toBe(wanted());
    expect(storedFigures().records.calls).toBe(before + 150 + (db.prepare("SELECT COUNT(*) AS n FROM outcome_rows WHERE at >= ? AND at < ? AND record NOT LIKE '%LATE%' AND record NOT LIKE '%Q0TEST%'").get(START + 21 * DAY, START + 61 * DAY) as { n: number }).n);
    // Four operators.
    fresh();
    generate(10, 5); // the first is Q0TEST
    small();
    built();
    expect(storedFigures().records.calls).toBeNull();
    expect(JSON.stringify(storedFigures())).toBe(wanted());
  }, 60_000);

  it("reads at most a page of calls and of copies in a step, however long the history", () => {
    const most = (operators: number) => {
      fresh();
      const busiest = generate(11, operators);
      // Most copies are followed by no call: three more beside each.
      run("INSERT INTO score_rows (at, note) SELECT at + value, replace(note, '\"call\":\"Q', '\"call\":\"QX') FROM score_rows, json_each('[1, 2, 3]')");
      small();
      // The copies within 180 s before any one second, the most a step reads beyond its page.
      const window = (db.prepare("SELECT MAX(n) AS n FROM (SELECT (SELECT COUNT(*) FROM score_rows b WHERE b.at BETWEEN a.at - 181000 AND a.at) AS n FROM score_rows a)").get() as { n: number }).n;
      watching = true;
      let calls = 0, notes = 0, steps = 0;
      for (let more = true; more; steps++) {
        ran = [];
        returned = [];
        copies = [];
        more = outcomes.statsStep();
        const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
        calls = Math.max(calls, sum(returned));
        // Every copy is read once by time, and again whole when a call can be matched to it.
        notes = Math.max(notes, sum(copies));
      }
      watching = false;
      expect(calls).toBeLessThanOrEqual(100 + busiest + 2);
      expect(notes).toBeLessThanOrEqual(2 * (100 + window) + 1);
      return steps;
    };
    const few = most(20), many = most(120);
    expect(many).toBeGreaterThan(4 * few);
  }, 60_000);

  it("a reset anywhere in a step loses that step only: the figures come out the same", async () => {
    await begin(12);
    const want = wanted();
    const rnd = random(99);
    let resets = 0;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    for (let n = 0; state() !== undefined; n++) {
      expect(n).toBeLessThan(500);
      const before = [db.prepare("SELECT after FROM stats_build").get(), state()];
      if (n % 2) resetIn = 3 + Math.floor(rnd() * 40);
      log.mockClear();
      outcomes.tryStatsStep("alarm");
      if (log.mock.calls.length) {
        resets++;
        expect([db.prepare("SELECT after FROM stats_build").get(), state()]).toEqual(before);
        expect(storedFigures()).toBeUndefined();
      }
      resetIn = null;
      restart();
      small();
    }
    expect(resets).toBeGreaterThan(5);
    expect(JSON.stringify(storedFigures())).toBe(want);
    // Cut off after each query of the last step, the one that stores the figures, in turn.
    outcomes.restartStats("removal");
    let last: unknown;
    while (state() !== undefined) (last = { ...(db.prepare("SELECT * FROM stats_build").get() as object), state: state() }, outcomes.statsStep());
    const row = last as { build: string; after: number; state: string };
    for (let cut = 0; ; cut++) {
      run("DELETE FROM stats_midnight; DELETE FROM stats_build; DELETE FROM stats_build_state");
      db.prepare("INSERT INTO stats_build (one, build, after) VALUES (1, ?, ?)").all(row.build, row.after);
      db.prepare("INSERT INTO stats_build_state (n, text) VALUES (0, ?)").all(row.state);
      log.mockClear();
      resetIn = cut;
      outcomes.tryStatsStep("alarm");
      resetIn = null;
      if (!log.mock.calls.length) break;
      expect([state(), storedFigures()]).toEqual([row.state, undefined]);
    }
    expect(JSON.stringify(storedFigures())).toBe(want);
  }, 60_000);

  it("a step that always fails is not tried again and again: the next hour's alarm, or at most one a minute for requests", async () => {
    await begin(13);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const step = vi.spyOn(outcomes, "statsStep").mockImplementation(() => { throw new Error("no"); });
    await nextAlarm();
    const hour = Math.floor(Date.now() / HOUR) * HOUR;
    expect(step).toHaveBeenCalledTimes(1);
    expect(alarmAt).toBe(hour + HOUR);
    const asked = Date.now();
    for (let k = 0; k < 20; k++) {
      expect(outcomes.stats()).toMatchObject({ records: null, gate: null });
      await new Promise((r) => setTimeout(r, 0));
      vi.setSystemTime(Date.now() + 1000);
    }
    expect(step).toHaveBeenCalledTimes(1);
    expect(alarmAt).toBe(asked + 60_000); // the later requests did not put it off
    step.mockRestore();
    log.mockRestore();
    await finish();
    expect(JSON.stringify(storedFigures())).toBe(wanted());
  }, 60_000);

  it("a removal or an undo during the build leaves nothing of the removed calls, stored or served", async () => {
    await begin(14);
    for (let k = 0; k < 5; k++) await nextAlarm();
    expect(state()).toContain('"Q9AB"');
    outcomes.figures = { at: Date.now(), reply: { records: { calls: 1 }, gate: {} } }; // a reply held from before the midnight
    outcomes.setAside("Q9AB");
    expect(state()).not.toContain('"Q9AB"');
    expect(JSON.stringify(db.prepare("SELECT * FROM stats_build_state").all())).not.toContain("Q9AB");
    expect(outcomes.stats()).toMatchObject({ records: null, gate: null });
    await new Promise((r) => setTimeout(r, 0));
    expect(alarmAt! - Date.now()).toBeLessThanOrEqual(1000);
    await finish();
    expect(JSON.stringify(storedFigures())).toBe(wanted());
    const without = storedFigures().records.calls;
    // Undone while its own build runs.
    outcomes.setAside("Q10AB");
    await nextAlarm();
    outcomes.undoSetAside("Q9AB");
    outcomes.undoSetAside("Q10AB");
    await finish();
    expect(JSON.stringify(storedFigures())).toBe(wanted());
    expect(storedFigures().records.calls).toBeGreaterThan(without);
    // Even when the step at the removal fails, nothing half built is kept: a build with nothing counted.
    run("DELETE FROM stats_midnight");
    await outcomes.alarm();
    for (let k = 0; k < 5; k++) await nextAlarm();
    expect(state()).toContain('"Q12AB"');
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const step = vi.spyOn(outcomes, "statsStep").mockImplementation(() => { throw new Error("no"); });
    outcomes.setAside("Q12AB");
    expect([state(), storedFigures()]).toEqual([null, undefined]);
    expect(db.prepare("SELECT * FROM stats_build_state").all()).toEqual([]);
    step.mockRestore();
    log.mockRestore();
    expect(outcomes.stats()).toMatchObject({ records: null });
    await finish();
    expect(JSON.stringify(storedFigures())).toBe(wanted());
    // A removal that did not go through these steps, as one made by the code before them.
    run("DELETE FROM stats_midnight");
    await outcomes.alarm();
    for (let k = 0; k < 5; k++) await nextAlarm();
    aside("Q9AB");
    await finish();
    expect(JSON.stringify(storedFigures())).toBe(wanted());
  }, 60_000);

  it("a build whose first step fails is tried again at most once a minute, however many requests come", async () => {
    generate(18, 40);
    small();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const step = vi.spyOn(outcomes, "statsStep").mockImplementation(() => { throw new Error("no"); });
    const minutes = async (n: number) => {
      for (const end = Date.now() + n * 60_000; Date.now() < end; vi.setSystemTime(Date.now() + 2000)) {
        if (alarmAt !== null && alarmAt <= Date.now()) await nextAlarm();
        expect(outcomes.stats()).toMatchObject({ records: null, gate: null });
        await new Promise((r) => setTimeout(r, 0));
      }
    };
    await minutes(10);
    expect(step.mock.calls.length).toBeGreaterThan(1);
    expect(step.mock.calls.length).toBeLessThanOrEqual(11);
    // The same after a removal whose own step fails.
    step.mockClear();
    outcomes.setAside("Q9AB");
    await minutes(10);
    expect(step.mock.calls.length).toBeLessThanOrEqual(12);
    step.mockRestore();
    log.mockRestore();
    await finish();
    expect(JSON.stringify(storedFigures())).toBe(wanted());
  }, 60_000);

  for (const [where, method, attempts] of [["after the next alarm is set", "tryIndexCalled", 1], ["before it", "dropSetAside", 7]] as const) {
    it(`an hour's work cut off ${where} is not done again by visitors: the figures are built, and the chain skips no hour`, async () => {
      vi.setSystemTime(START + 22 * DAY - HOUR);
      generate(19, 40);
      small();
      await outcomes.alarm();
      await finish();
      expect(alarmAt).toBe(START + 22 * DAY);
      vi.spyOn(console, "error").mockImplementation(() => {});
      let cutting = true;
      const tried = new Map<number, number>();
      // An alarm as the runtime runs it: cut off, it loses the object and what was not committed, and
      // is tried again up to six times where it had not set another.
      const runAlarm = async () => {
        for (let retryCount = 0; retryCount <= 6; retryCount++) {
          alarmAt = null;
          const object = outcomes;
          vi.spyOn(outcomes, method).mockImplementation(() => {
            const hour = Math.floor(Date.now() / HOUR);
            tried.set(hour, (tried.get(hour) ?? 0) + 1);
            if (cutting) throw new Error("cut off");
            return (Outcomes.prototype as any)[method].call(object);
          });
          run("SAVEPOINT turn");
          uncommitted = { alarmAt };
          const cut = await outcomes.alarm({ retryCount, isRetry: retryCount > 0 }).then(() => false, () => true);
          const kept = uncommitted;
          uncommitted = null;
          run(cut ? "ROLLBACK TO turn; RELEASE turn" : "RELEASE turn");
          if (!cut) return;
          alarmAt = kept.alarmAt;
          restart();
          small();
          if (alarmAt !== null) return;
        }
      };
      const hours = async (n: number) => {
        for (const end = Date.now() + n * HOUR; Date.now() < end; vi.setSystemTime(Date.now() + 10_000)) {
          if (alarmAt !== null && alarmAt <= Date.now()) await runAlarm();
          outcomes.stats();
          await new Promise((r) => setTimeout(r, 0));
        }
      };
      vi.setSystemTime(START + 22 * DAY);
      await hours(1);
      expect([...tried.values()]).toEqual([attempts]);
      expect(JSON.stringify(storedFigures())).toBe(wanted());
      await hours(2);
      expect(Math.max(...tried.values())).toBe(attempts);
      cutting = false;
      await hours(2);
      const chained = (db.prepare("SELECT hour FROM fingerprints ORDER BY hour").all() as { hour: number }[]).map((r) => r.hour);
      expect(chained).toEqual(chained.map((_, k) => chained[0]! + k * HOUR));
      expect(chained.at(-1)).toBe(START + 22 * DAY + 2 * HOUR); // the last alarm was at 04:00
    }, 60_000);
  }

  it("a build's state past the 2 MB one value may hold is kept in pieces, and goes with the last step", () => {
    // 30,000 made-up callsigns, two calls each on other days and bands, each with its copy.
    const startS = START / 1000;
    run(`INSERT INTO outcome_rows (at, sender, record) WITH RECURSIVE i(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM i WHERE n < 59999)
      SELECT (${startS} + 20 * n) * 1000 + 5000, 'm' || (n % 9), json_object('v', 1, 'kind', 'call', 'call', 'Q' || (10000 + n % 30000) || 'MADEUP', 'app', 'osn-companion/0.2.3', 't', ${startS} + 20 * n,
        'band', iif(n < 30000, '20m', '40m'), 'mode', 'FT8', 'me', 'EN52', 'dx', 'QA1XYZ', 'snr', -10, 'snrAge', 30, 'ntx', 3, 'init', 'me', 'p', NULL, 'shown', NULL, 'ok', json('true'), 'logged', json('true')) FROM i`);
    run(`INSERT INTO score_rows (at, note) SELECT (record ->> 't') * 1000 - 9000, json_object('call', record ->> 'call', 'band', record ->> 'band', 'mode', 'FT8', 'scores',
        json_array(json_object('call', 'QA1XYZ', 'p', 0.4, 'show', json('true'), 'version', 0))) FROM outcome_rows`);
    let most = 0, steps = 0;
    for (let more = true; more; steps++) {
      more = outcomes.statsStep();
      most = Math.max(most, state()?.length ?? 0);
    }
    expect(most).toBeGreaterThan(VALUE_MAX);
    expect(largest).toBeLessThan(VALUE_MAX / 2);
    expect(steps).toBeGreaterThan(20);
    expect(JSON.stringify(storedFigures())).toBe(wanted());
    expect(storedFigures().records.operators).toBe(30000);
    expect(db.prepare("SELECT * FROM stats_build_state").all()).toEqual([]);
  }, 60_000);

  it("a build begun by the code that kept its state in one value is begun again, and its state goes", async () => {
    generate(17, 40);
    small();
    // As that code left it half way: its own name for the build, the state beside it, this hour's work done.
    const midnight = START + 21 * DAY, asides = db.prepare("SELECT call, at FROM set_aside ORDER BY call, at").all() as { call: string; at: number }[];
    const theirs = JSON.stringify([midnight, ...asides.map((a) => [a.call, a.at])]);
    db.prepare("INSERT INTO stats_build (one, build, after, state, hour) VALUES (1, ?, ?, ?, ?)").all(theirs, midnight / 1000 - 3 * 86400,
      JSON.stringify({ records: { operators: ["Q1LEFT"], calls: 7, contacts: 7, firstDay: "2027-01-01", cells: [[], [], []] }, gate: { calls: 7, operators: 1 }, perUser: [["Q1LEFT", 7]], paired: { calls: 7, operators: ["Q1LEFT"] } }),
      Math.floor(Date.now() / HOUR) * HOUR);
    await outcomes.alarm();
    const row = db.prepare("SELECT * FROM stats_build").get() as { build: string };
    expect(JSON.stringify(row) + state()).not.toContain("Q1LEFT");
    // Nor does that code, back after a rollback, take this build for one of its own.
    expect(row.build).not.toBe(theirs);
    await finish();
    expect(JSON.stringify(storedFigures())).toBe(wanted());
  }, 60_000);

  it("a request during the build answers without a step, and one before any alarm begins it", async () => {
    generate(15, 40);
    small();
    const step = vi.spyOn(outcomes, "statsStep");
    expect(outcomes.stats()).toMatchObject({ records: null, gate: null, phase: "learning" });
    await new Promise((r) => setTimeout(r, 0));
    expect(step).toHaveBeenCalledTimes(1);
    expect(alarmAt).toBe(Date.now() + 1000);
    watching = true;
    for (let k = 0; k < 10; k++) expect(outcomes.stats()).toMatchObject({ records: null, gate: null });
    watching = false;
    expect(step).toHaveBeenCalledTimes(1);
    expect([...returned, ...copies]).toEqual([]);
    await finish();
    expect(outcomes.stats().records.calls).toBeGreaterThan(0);
  }, 60_000);

  it("the hour's work runs once an hour, on the hour, while steps run between", async () => {
    generate(16, 40);
    small();
    vi.setSystemTime(START + 22 * DAY - HOUR);
    await outcomes.alarm();
    await finish();
    const chain = vi.spyOn(outcomes, "chainHours");
    expect(alarmAt).toBe(START + 22 * DAY);
    await nextAlarm(); // midnight: the hour's work, and the first step of the new day's figures
    expect(alarmAt).toBe(START + 22 * DAY + 1000);
    expect(await finish()).toBeGreaterThan(5);
    expect(chain).toHaveBeenCalledTimes(1);
    expect(alarmAt).toBe(START + 22 * DAY + HOUR);
    expect(JSON.stringify(storedFigures())).toBe(wanted());
    // A build that runs past the hour: the hour's work comes on time, and the build goes on.
    outcomes.setAside("Q9AB");
    vi.setSystemTime(START + 22 * DAY + HOUR - 500);
    await outcomes.alarm();
    expect(alarmAt).toBe(START + 22 * DAY + HOUR + 500);
    chain.mockClear();
    await finish();
    expect(chain).toHaveBeenCalledTimes(1);
    expect(alarmAt).toBe(START + 22 * DAY + 2 * HOUR);
    expect(JSON.stringify(storedFigures())).toBe(wanted());
  }, 60_000);

  // The figures of the midnight before are given while a new midnight's are being built (2026-12-23).
  /** What GET /v0/stats is given of the midnight parts: undefined while null, and never one section alone. */
  const served = () => {
    const { records, gate } = outcomes.stats();
    expect(records === null).toBe(gate === null);
    if (records === null) return undefined;
    const { operatorsByWeek: _, today: __, ...rest } = records;
    return JSON.stringify({ records: rest, gate });
  };
  /** A call by each of eight operators at `t` (ms), stored at once. */
  const callsAt = (t: number) => {
    for (let k = 0; k < 8; k++) db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, 'm1', ?)").all(t + 1000, canonical({
      v: 1, kind: "call", call: `Q${k}NEW`, app: "osn-companion/0.2.3", t: t / 1000, band: "20m", mode: "FT8", me: "EN52",
      dx: "QA1XYZ", snr: -10, snrAge: 30, ntx: 3, init: "me", p: null, shown: null, ok: true, logged: true } as CallOutcome));
  };
  const storedRows = () => db.prepare("SELECT midnight FROM stats_midnight ORDER BY midnight").all() as { midnight: number }[];
  /** 23:00 with that day's figures stored, those of the midnight START + 21 days; then calls of that day, for the next. */
  const evening = async (seed: number) => {
    vi.setSystemTime(START + 22 * DAY - HOUR);
    generate(seed, 40);
    small();
    await outcomes.alarm();
    await finish();
    callsAt(START + 21 * DAY + 12 * HOUR);
    return wanted();
  };

  it("from midnight until the build ends, gives the midnight before's figures unchanged, then the new ones alone", async () => {
    const before = await evening(20);
    const lastDay = (figures: string) => JSON.parse(figures).records.byDay.at(-1);
    // The last entry names the day the figures run to, here one with no calls.
    expect(lastDay(before)).toEqual({ day: utcDay(START + 20 * DAY), calls: 0, contacts: 0 });
    await nextAlarm(); // midnight
    let asked = 0;
    for (; state() !== undefined; asked++) {
      expect(served()).toBe(before);
      const got = outcomes.stats();
      expect(got).toMatchObject({ asOf: Math.floor(Date.now() / 1000), phase: "learning" });
      expect(got.records.today).toEqual(outcomes.today());
      expect(got.records.today.asOf).toBe(START / 1000 + 22 * 86400);
      expect(got.records.operatorsByWeek).toEqual(outcomes.weeks());
      expect(storedRows()).toEqual([{ midnight: START + 21 * DAY }]);
      if (asked === 5) (restart(), small()); // from storage, not from memory
      await nextAlarm();
    }
    expect(asked).toBeGreaterThan(10);
    // The new ones at the very next request, and nothing older kept.
    const after = wanted();
    expect(served()).toBe(after);
    expect(after).not.toBe(before);
    expect(lastDay(after)).toEqual({ day: utcDay(START + 21 * DAY), calls: 8, contacts: 8 });
    expect(storedRows()).toEqual([{ midnight: START + 22 * DAY }]);
  }, 60_000);

  it("never gives figures older than the midnight before", async () => {
    const before = await evening(21);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const step = vi.spyOn(outcomes, "statsStep").mockImplementation(() => { throw new Error("no"); });
    vi.setSystemTime(START + 23 * DAY - 1000); // 23:59:59, no step having worked all day
    expect(served()).toBe(before);
    vi.setSystemTime(START + 23 * DAY);
    expect(served()).toBeUndefined();
    step.mockRestore();
    await outcomes.alarm();
    for (; state() !== undefined; await nextAlarm()) expect(served()).toBeUndefined();
    expect(served()).toBe(wanted());
    expect(storedRows()).toEqual([{ midnight: START + 23 * DAY }]);
  }, 60_000);

  for (const [what, change] of [["a removal", () => outcomes.setAside("Q9AB")], ["an undo", () => outcomes.undoSetAside("Q5AB")]] as const) {
    it(`after ${what}, no figures counted before it are given or kept, whenever it comes`, async () => {
      const none = () => {
        expect(served()).toBeUndefined();
        expect(storedRows()).toEqual([]);
      };
      const asked = () => new Promise((r) => setTimeout(r, 0)); // the alarm a change asks for is set
      const toTheEnd = async () => {
        await asked();
        for (; state() !== undefined; await nextAlarm()) none();
        expect(served()).toBe(wanted());
      };
      // During the build, the midnight before's figures being given.
      const during = await evening(22);
      await nextAlarm();
      for (let k = 0; k < 5; k++) await nextAlarm();
      expect(served()).toBe(during);
      change();
      none();
      restart();
      small();
      await toTheEnd();

      // During the build, its own first step failing.
      fresh();
      const failing = await evening(22);
      await nextAlarm();
      expect(served()).toBe(failing);
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const step = vi.spyOn(outcomes, "statsStep").mockImplementation(() => { throw new Error("no"); });
      change();
      none();
      step.mockRestore();
      log.mockRestore();
      await toTheEnd();

      // Before midnight, its build still under way at midnight: nothing is left to give.
      fresh();
      await evening(22);
      expect(served()).toBeDefined();
      vi.setSystemTime(START + 22 * DAY - 3000);
      change();
      none();
      await asked();
      await nextAlarm();
      expect(Date.now()).toBeLessThan(START + 22 * DAY);
      none();
      vi.setSystemTime(START + 22 * DAY);
      await outcomes.alarm();
      await toTheEnd();

      // Before midnight, its build done by then: the figures given after midnight are those without what it changed.
      fresh();
      const old = await evening(22);
      change();
      await toTheEnd();
      expect(Date.now()).toBeLessThan(START + 22 * DAY);
      const since = wanted();
      expect(since).not.toBe(old);
      vi.setSystemTime(START + 22 * DAY);
      await outcomes.alarm();
      expect(state()).toBeDefined();
      for (; state() !== undefined; await nextAlarm()) expect(served()).toBe(since);
      expect(served()).toBe(wanted());
    }, 60_000);

    it(`after ${what} whose delete of the stored figures fails, they are not given either`, async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      // The delete failing once, or at every try until past the next midnight.
      for (const once of [true, false]) {
        fresh();
        const old = await evening(22);
        expect(served()).toBe(old);
        refuse = /^DELETE FROM stats_midnight/;
        change();
        if (once) refuse = null;
        expect(storedRows()).toEqual([{ midnight: START + 21 * DAY }]);
        expect(served()).toBeUndefined();
        restart();
        small();
        for (let k = 0; k < 40; k++) {
          expect([undefined, wanted()]).toContain(served());
          await new Promise((r) => setTimeout(r, 0));
          if (alarmAt! < START + 22 * DAY) await nextAlarm();
        }
        expect(served()).toBe(once ? wanted() : undefined);
        const since = once ? wanted() : undefined;
        expect(since).not.toBe(old);
        vi.setSystemTime(START + 22 * DAY);
        await outcomes.alarm();
        expect(state()).toBeDefined();
        expect(served()).toBe(since);
        restart();
        small();
        expect(served()).toBe(since);
        refuse = null;
        for (; state() !== undefined; await nextAlarm()) expect(served()).toBe(since);
        expect(served()).toBe(wanted());
        expect(storedRows()).toEqual([{ midnight: START + 22 * DAY }]);
      }
    }, 60_000);
  }

  it("figures stored by version 17a4550, which did not say for which removals, are given until a removal", async () => {
    const theirs = await evening(23);
    // The table as that code made it; the object is then this code's first.
    run(`ALTER TABLE stats_midnight RENAME TO now; CREATE TABLE stats_midnight (midnight INTEGER PRIMARY KEY, reply TEXT);
      INSERT INTO stats_midnight SELECT midnight, reply FROM now; DROP TABLE now`);
    restart();
    small();
    const step = vi.spyOn(outcomes, "statsStep");
    expect(served()).toBe(theirs);
    expect(step).not.toHaveBeenCalled();
    await nextAlarm(); // midnight
    expect(served()).toBe(theirs);
    vi.spyOn(console, "error").mockImplementation(() => {});
    refuse = /^DELETE FROM stats_midnight/;
    outcomes.setAside("Q9AB");
    refuse = null;
    expect(served()).toBeUndefined();
    restart();
    small();
    for (; state() !== undefined; await nextAlarm()) expect(served()).toBeUndefined();
    expect(served()).toBe(wanted());
  }, 60_000);

  it("the end of a removal's 30 days, its records deleted, leaves the figures as they are", async () => {
    vi.setSystemTime(START + 21 * DAY + 9 * HOUR);
    generate(24, 40);
    small();
    db.prepare("INSERT INTO set_aside (call, at) VALUES ('Q2AB', ?)").all(START - 9 * DAY + 9.5 * HOUR);
    await outcomes.alarm();
    await finish();
    const before = served();
    expect(before).toBe(wanted());
    const standing = () => (db.prepare("SELECT COUNT(*) AS n FROM set_aside").get() as { n: number }).n;
    const n = standing();
    await nextAlarm(); // 10:00
    expect(standing()).toBe(n - 1);
    expect(state()).toBeUndefined();
    outcomes.figures = undefined;
    expect(served()).toBe(before);
    expect(state()).toBeUndefined();
  }, 60_000);

  it("the end of a removal's 30 days renames no figures counted for other removals than those standing", async () => {
    await evening(25);
    // Its 30 days end between 23:00 and midnight.
    db.prepare("INSERT INTO set_aside (call, at) VALUES ('Q2AB', ?)").all(START - 8 * DAY - 0.5 * HOUR);
    outcomes.restartStats("removal");
    await new Promise((r) => setTimeout(r, 0));
    await finish();
    expect(served()).toBe(wanted());
    vi.spyOn(console, "error").mockImplementation(() => {});
    refuse = /^DELETE FROM stats_midnight/; // at the removal, and at every step after it
    outcomes.setAside("Q9AB");
    vi.setSystemTime(START + 22 * DAY);
    await outcomes.alarm();
    expect(db.prepare("SELECT * FROM set_aside WHERE call = 'Q2AB'").all()).toEqual([]);
    expect(storedRows()).toEqual([{ midnight: START + 21 * DAY }]);
    expect(served()).toBeUndefined();
    refuse = null;
    for (; state() !== undefined; await nextAlarm()) expect(served()).toBeUndefined();
    expect(served()).toBe(wanted());
  }, 60_000);

  it("after a second removal of a callsign whose delete of the stored figures fails, they are not given", async () => {
    await evening(26);
    // Removed at 06:00; its call of 12:00, sent since, counts at the midnight.
    db.prepare("INSERT INTO set_aside (call, at) VALUES ('Q3NEW', ?)").all(START + 21 * DAY + 6 * HOUR);
    vi.setSystemTime(START + 22 * DAY);
    await outcomes.alarm();
    await finish();
    const old = served();
    expect(old).toBe(wanted());
    vi.spyOn(console, "error").mockImplementation(() => {});
    refuse = /^DELETE FROM stats_midnight/;
    outcomes.setAside("Q3NEW");
    refuse = null;
    expect(storedRows()).toEqual([{ midnight: START + 22 * DAY }]);
    expect(served()).toBeUndefined();
    await new Promise((r) => setTimeout(r, 0));
    for (; state() !== undefined; await nextAlarm()) expect(served()).toBeUndefined();
    expect(served()).toBe(wanted());
    expect(served()).not.toBe(old);
  }, 60_000);

  it("a step cut off is not tried again as the hour's work: the next hour's alarm is written before it", async () => {
    await evening(27);
    await nextAlarm(); // midnight: the hour's work and the first step
    expect(state()).toBeDefined();
    vi.setSystemTime(alarmAt!);
    alarmAt = null;
    vi.spyOn(outcomes, "stepStats").mockRejectedValue(new Error("cut off"));
    run("SAVEPOINT turn");
    uncommitted = { alarmAt };
    await expect(outcomes.alarm()).rejects.toThrow("cut off");
    const kept = uncommitted;
    uncommitted = null;
    run("ROLLBACK TO turn; RELEASE turn");
    // With an alarm set the runtime does not try this one again.
    alarmAt = kept.alarmAt;
    expect(alarmAt).toBe(START + 22 * DAY + HOUR);
    restart();
    small();
    const work = vi.spyOn(outcomes, "chainHours");
    outcomes.stats();
    await new Promise((r) => setTimeout(r, 0));
    await finish();
    expect(work).not.toHaveBeenCalled();
    expect(served()).toBe(wanted());
  }, 60_000);

  // Where the undo's wait for a midnight's count, the end of the 30 days and the figures of the midnight before meet.
  it("an undo refused while a version's midnight waits for its count leaves the midnight before's figures given; made after it, it drops them", async () => {
    announce();
    const before = await evening(28);
    expect(served()).toBe(before);
    vi.setSystemTime(START + 22 * DAY + 5000); // the midnight's alarm not yet run
    expect(outcomes.undoSetAside("Q5AB")).toMatchObject({ error: { status: 409 } });
    expect(served()).toBe(before);
    await outcomes.alarm();
    for (let k = 0; k < 500 && db.prepare("SELECT 1 FROM read_build").get(); k++) {
      expect(outcomes.undoSetAside("Q5AB")).toMatchObject({ error: { status: 409 } });
      expect(served()).toBe(before);
      await nextAlarm();
    }
    expect(db.prepare("SELECT checked FROM score_versions").get()).toEqual({ checked: START + 22 * DAY });
    expect(state()).toBeDefined();
    expect(served()).toBe(before);
    expect(outcomes.undoSetAside("Q5AB")).not.toHaveProperty("error");
    expect(storedRows()).toEqual([]);
    await new Promise((r) => setTimeout(r, 0));
    for (; state() !== undefined; await nextAlarm()) expect(served()).toBeUndefined();
    expect(served()).toBe(wanted());
    expect(JSON.parse(served()!).gate).not.toEqual(JSON.parse(before).gate);
  }, 60_000);

  it("a removal's 30 days that end at a midnight's alarm: the midnight before's figures are given on, the hour's work runs once, and an undo of another removal drops them", async () => {
    announce();
    await evening(29);
    db.prepare("INSERT INTO set_aside (call, at) VALUES ('Q2AB', ?)").all(START - 8 * DAY - 0.5 * HOUR);
    outcomes.restartStats("removal");
    await new Promise((r) => setTimeout(r, 0));
    await finish();
    const before = served();
    expect(before).toBe(wanted());
    const work = vi.spyOn(outcomes, "chainHours");
    vi.setSystemTime(START + 22 * DAY);
    await outcomes.alarm();
    expect(db.prepare("SELECT * FROM set_aside WHERE call = 'Q2AB'").all()).toEqual([]);
    for (let k = 0; k < 500 && db.prepare("SELECT 1 FROM read_build").get(); k++) {
      expect(served()).toBe(before);
      await nextAlarm();
    }
    await nextAlarm(); // the figures' first step
    for (let k = 0; k < 5; k++) {
      expect(state()).toBeTruthy();
      expect(served()).toBe(before);
      await nextAlarm();
    }
    expect(work).toHaveBeenCalledTimes(1);
    outcomes.undoSetAside("Q5AB");
    expect(storedRows()).toEqual([]);
    await new Promise((r) => setTimeout(r, 0));
    for (; state() !== undefined; await nextAlarm()) expect(served()).toBeUndefined();
    expect(served()).toBe(wanted());
  }, 60_000);
});
