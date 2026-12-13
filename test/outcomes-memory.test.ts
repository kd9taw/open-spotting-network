// GET /v0/stats's figures (buildStats) and a version's read size (sizeMet) at scale: read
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

function fresh() {
  db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
      ran.push({ query, bindings });
      const read = query.split("FROM")[0]!;
      if (watching && /FROM outcome_rows/.test(query) && /\brecord\b/.test(read)) returned.push(rows.length);
      if (watching && /FROM score_rows/.test(query)) copies.push(rows.length);
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const ctx = {
    storage: { sql, transactionSync: <T>(f: () => T) => f(), getAlarm: async () => 1, setAlarm: async () => {} },
    blockConcurrencyWhile: (f: () => Promise<void>) => f(),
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
  const dxs = ["JA1XYZ", "JA1XYZ/P", "DL1AB", "VK2CD", "PY2EF", "Q0TEST"];
  const startS = START / 1000;
  const burstT = startS + 15 * 86400 + 3600; // many operators in one second
  for (let i = 0; i < operators; i++) {
    const b = `K${i}AB`;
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
          { call: "ZL1ZZ", p: 0.5, show: false, ...(version === undefined ? {} : { version }) },
        ];
        putNote.all(t * 1000 - Math.floor(rnd() * 200_000), JSON.stringify({ call: callsign, band: r.band, mode: r.mode, scores }));
      }
    }
  }
  // Removal requests: two callsigns wholly, one only for what it held before the start.
  for (const [c, at] of [["K5AB", Date.now()], ["K8AB/P", Date.now()], ["K11AB", START]] as const) {
    db.prepare("INSERT INTO set_aside (call, at) VALUES (?, ?)").all(c, at);
  }
  db.prepare("INSERT INTO station_rows (at, record) VALUES (?, ?)").all(START, canonical({ v: 1, call: "K1AB", powerW: 100, antenna: null, grid: "EN52" }));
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

function oldSize(v: Version, m: number) {
  const calls = allCalls("at < ? AND (record ->> 't') < ? AND (record ->> 't') >= ?", m, m / 1000, v.start / 1000);
  const { counted } = oldCountVersion(v, calls);
  return { calls: counted.length, operators: new Set(counted.map((a: { user: string }) => a.user)).size };
}

// ---- The tests ----

describe("buildStats: read a page at a time, the same figures", () => {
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
      const got = outcomes.buildStats();
      watching = false;
      expect(got).toEqual(want);
      // Exercised, not vacuous: figures shown, the gate counted, operators past the cap.
      expect(want.records.calls).toBeGreaterThan(0);
      expect(want.gate.calls).toBeGreaterThan(0);
      expect(Math.max(...returned)).toBeLessThanOrEqual(Math.max(page, busiest));
      expect(Math.max(...returned)).toBeLessThan(callRows() / 4);
    }, 60_000);
  }
});

describe("sizeMet: read a page at a time, the same size at every midnight", () => {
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
        watching = true;
        returned = [];
        expect(outcomes.versionSize(v, m)).toEqual(want);
        const isMet = outcomes.sizeMet(v, m);
        watching = false;
        expect(isMet).toBe(want.calls >= MIN_ATTEMPTS && want.operators >= MIN_USERS);
        if (returned.length) expect(Math.max(...returned)).toBeLessThanOrEqual(Math.max(page, busiest));
        met.push(isMet);
      }
      // The size is crossed within the run, so both answers are compared.
      expect(met).toContain(true);
      expect(met).toContain(false);
      expect(callRows()).toBeGreaterThan(4 * page);
    }, 60_000);
  }

  it("stops reading once the size is met", () => {
    generate(7, 300);
    announce();
    outcomes.callsPerPage = 50;
    const v: Version = outcomes.versions()[0];
    watching = true;
    outcomes.versionSize(v, START + 21 * DAY);
    const whole = returned.length;
    returned = [];
    expect(outcomes.sizeMet(v, START + 21 * DAY)).toBe(true);
    watching = false;
    expect(returned.length).toBeLessThan(whole);
  }, 60_000);
});

describe("the paged reads use indexes, not a scan per page", () => {
  it("reads call rows by their time, and copies by theirs, through an index, as the object's own queries are written", () => {
    generate(8, 20);
    outcomes.callsPerPage = 50;
    outcomes.copiesPerPage = 50;
    outcomes.buildStats();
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
    for (const [call, t] of [["K1AB", startS + 3600], ["K2AB", startS + 8 * 86400 + 3600]] as const) {
      put.all(t * 1000 + 1000, "m1", canonical({ v: 1, kind: "call", call, app: "osn-companion/0.2.3", t, band: "20m", mode: "FT8", me: "EN52", dx: "JA1XYZ", snr: -10, snrAge: 30, ntx: 3, init: "me", p: null, shown: null, ok: true, logged: true } as CallOutcome));
      note.all(t * 1000 - 30_000, JSON.stringify({ call, band: "20m", mode: "FT8", scores: [{ call: "JA1XYZ", p: 0.4, show: true, version: 0 }] }));
    }
    for (let ms = START; ms < START + 8 * DAY + 2 * 3_600_000; ms += 60_000) {
      for (let k = 0; k < 2; k++) note.all(ms + k, JSON.stringify({ call: `W${k}XX`, band: "20m", mode: "FT8", scores: [{ call: "JA1XYZ", p: 0.4, show: true }] }));
    }
    outcomes.copiesPerPage = 300;
    const want = oldBuildStats();
    watching = true;
    const got = outcomes.buildStats();
    watching = false;
    expect(got).toEqual(want);
    expect(Math.max(...copies)).toBeLessThanOrEqual(300);
    expect((db.prepare("SELECT COUNT(*) AS n FROM score_rows").get() as { n: number }).n).toBeGreaterThan(20 * 300);
  });
});
