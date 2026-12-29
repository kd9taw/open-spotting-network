// A midnight's count for a score version's read (decisions 118, 151 and 238), made in steps, each
// in an alarm of its own (src/outcomes.ts checkReads and countStep): the same line, read and
// undecided as the count in one go it replaced, whatever comes between the steps or cuts them off.
// That count is kept below as it was on 2026-12-23 (57cc390), as the reference. Made-up callsigns only.

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));

const { Outcomes } = await import("../src/outcomes");
const { canonical } = await import("../src/intake");
const { CAP } = await import("../src/gate0");
const { hourName, midnightLine } = await import("../src/fingerprints");
const { READ_BY_MS } = await import("../src/versions");
type Version = import("../src/versions").Version;

const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN, DAY = 24 * HOUR;
const S = Date.UTC(2027, 0, 23); // the version's start
const M7 = S + 7 * DAY;
const SIZE = { calls: 60, operators: 8 };

let db: DatabaseSync;
let outcomes: any;
/** The alarm set, and what of it is committed while an alarm runs: what came after is lost with a cut-off. */
let alarmAt: number | null;
let uncommitted: { alarmAt: number | null } | null;
/** After how many more queries the object is lost (never, when null). */
let cutIn: number | null;
/** What comes in while an alarm waits for storage. */
let meanwhile: (() => unknown) | null;
let small: object;
/** The count in one go, as it stood at each step of the midnight being counted, and the steps made. */
let wanted: string | null;
let steps: number;
let inRequest: boolean;
/** What went wrong inside an alarm, which logs its faults and goes on. */
let faults: unknown[];
/** The rows of calls and of copies the last step read, each query's. */
let reads: { calls: number; copies: number } | null;
let counting: boolean;

const all = <T>(query: string, ...b: unknown[]) => db.prepare(query).all(...(b as never[])) as T[];
const run = (queries: string) => queries.split(";").forEach((q) => all(q));
/** For the tests below that play hours of alarms over made-up stores, a third of a second to 2.5 s of work on an idle machine: a busy one takes many times that. */
const LONG = { timeout: 60_000 };
const wait = () => new Promise((r) => setTimeout(r, 0)); // an alarm a request asks for is set

/** As the runtime commits (seen in workerd 2026-12-01): at sync() and blockConcurrencyWhile, not at setAlarm alone. */
function commit() {
  if (cutIn !== null && cutIn < 0) throw new Error("cut off");
  if (!uncommitted) return;
  run("RELEASE turn; SAVEPOINT turn");
  uncommitted.alarmAt = alarmAt;
}

/** A new object over the same storage. */
function restart() {
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      if (cutIn !== null && cutIn-- <= 0) throw new Error("cut off");
      const rows = all<Record<string, unknown>>(query, ...bindings);
      if (counting && /FROM outcome_rows/.test(query)) reads!.calls += rows.length;
      if (counting && /FROM score_rows/.test(query)) reads!.copies += rows.length;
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
  const storage = {
    sql, transactionSync, getAlarm: async () => alarmAt, setAlarm: async (at: number) => void (alarmAt = at),
    sync: async () => {
      commit();
      const f = meanwhile;
      meanwhile = null;
      await f?.();
    },
  };
  outcomes = new Outcomes({ storage, blockConcurrencyWhile: (f: () => Promise<void>) => (commit(), f()) } as never, { CONTACT_CURVE: "" } as never);
  Object.assign(outcomes, { readSize: SIZE }, small);
  const step = outcomes.countStep.bind(outcomes);
  outcomes.countStep = (v: Version, m: number) => {
    const cut = cutIn;
    cutIn = null;
    const { after } = building()!, want = oneGo(v, m);
    if (inRequest) faults.push("a request made a step");
    // Begun again, or one count all along: what it reads has not changed since its first step.
    if (after !== S / 1000 - 1 && want !== wanted) faults.push(`the rows moved: ${wanted}, now ${want}`);
    wanted = want;
    reads = { calls: 0, copies: 0 };
    [cutIn, counting] = [cut, true];
    try {
      step(v, m);
    } finally {
      counting = false;
    }
    steps++;
  };
}

function fresh(o: object = {}) {
  db = new DatabaseSync(":memory:");
  [alarmAt, uncommitted, cutIn, meanwhile, small, wanted, steps, inRequest] = [null, null, null, null, o, null, 0, false];
  [faults, reads, counting, retried] = [[], null, false, false];
  restart();
}

// ---- The count in one go, as src/outcomes.ts had it (versionSize and checkReads) ----

type Size = { calls: number; operators: number };
function addCounted(size: Size, perUser: Map<string, number>, attempts: { user: string }[]) {
  for (const { user } of attempts) {
    const n = perUser.get(user) ?? 0;
    perUser.set(user, n + 1);
    if (n === 0) size.operators++;
    if (n < CAP) size.calls++;
  }
}
function versionSize(v: Version, m: number): Size {
  const size = { calls: 0, operators: 0 }, perUser = new Map<string, number>();
  for (const page of outcomes.callPages(m, "at < ? AND (record ->> 't') < ? AND (record ->> 't') >= ?", m, m / 1000, v.start / 1000)) {
    addCounted(size, perUser, outcomes.countVersion(v, page, m).attempts);
  }
  return size;
}
/** What it would write at midnight `midnight`: the line, and the version's row. */
function oneGo(v: Version, midnight: number): string {
  const size = versionSize(v, midnight), shown = size.operators >= 5;
  const line = midnightLine(v.id, hourName(midnight), shown ? size.calls : null, shown ? size.operators : null);
  const met = size.calls >= SIZE.calls && size.operators >= SIZE.operators;
  return JSON.stringify([line, { read: met ? midnight : null, undecided: !met && midnight === v.start + READ_BY_MS ? midnight : null, checked: midnight }]);
}

/** The count lines as stored, and the version's row. */
const lines = () => all<{ hour: number | null; line: string }>("SELECT hour, line FROM chain_lines WHERE line LIKE '%midnight%' ORDER BY id");
const versionRow = () => ({ ...all<{ read: number | null; undecided: number | null; checked: number | null }>("SELECT read, undecided, checked FROM score_versions")[0]! });
const written = () => JSON.stringify([lines().at(-1)?.line, versionRow()]);
const building = () => all<{ after: number; retry: number; midnight: number }>("SELECT after, retry, midnight FROM read_build")[0];

/**
 * Runs the alarm that is due, as the runtime does. `cut`: after how many queries the object is lost.
 * It then loses what was not committed; with no alarm set by then the same one comes again, as a
 * retry where the code failed, as a first try where the process was lost (`gone`).
 */
async function runAlarm(cut: number | null = null, gone = true): Promise<boolean> {
  const mine = alarmAt!;
  alarmAt = null;
  run("SAVEPOINT turn");
  uncommitted = { alarmAt };
  cutIn = cut;
  await outcomes.alarm({ isRetry: !gone && retried, retryCount: 0 }).catch((e: Error) => void (e.message === "cut off" || faults.push(e)));
  const lost = cut !== null && cutIn! < 0;
  cutIn = null;
  const kept: { alarmAt: number | null } = uncommitted;
  uncommitted = null;
  run(lost ? "ROLLBACK TO turn; RELEASE turn" : "RELEASE turn");
  if (lost) {
    alarmAt = kept.alarmAt ?? mine;
    retried = kept.alarmAt === null;
    restart();
  } else retried = false;
  expect(faults).toEqual([]);
  return lost;
}
let retried = false;
/** Goes to the alarm's time and runs it. */
const nextAlarm = (cut: number | null = null, gone = true) => {
  vi.setSystemTime(Math.max(Date.now(), alarmAt!));
  return runAlarm(cut, gone);
};
/** A request: it makes no count. */
async function request<T>(f: () => T | Promise<T>): Promise<T> {
  inRequest = true;
  try {
    return await f();
  } finally {
    inRequest = false;
    await wait();
  }
}

let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  log = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function rng(seed: number) {
  let s = seed;
  const rnd = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return { rnd, some: (n: number) => Math.floor(rnd() * n), pick: <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]! };
}
type Random = ReturnType<typeof rng>;

const record = (call: string, t: number, x: object = {}) => ({
  v: 1, kind: "call", call, app: "osn-companion/0.2.3", t, band: "20m", mode: "FT8", me: "EN52", dx: "Q1DX",
  snr: -14, snrAge: 30, ntx: 4, init: "me", p: null, shown: false, ok: true, logged: false, ...x,
});
type Rec = ReturnType<typeof record>;
const putCall = (at: number, r: Rec) => all("INSERT OR IGNORE INTO outcome_rows (at, sender, record) VALUES (?, 'm1', ?)", at, canonical(r as never));
const putCopy = (at: number, r: { call: string; band: string; mode: string; dx: string }, version = 1, p: number | null = 0.5) =>
  all("INSERT INTO score_rows (at, note) VALUES (?, ?)", at, JSON.stringify({ call: r.call, band: r.band, mode: r.mode, scores: [{ call: "Q9ZZ", p: 0.1, show: false, version }, { call: r.dx, p, show: true, version }] }));
const aside = (call: string, at: number) => all("INSERT OR IGNORE INTO set_aside (call, at) VALUES (?, ?)", call, at);
const announce = (start = S) => all("INSERT INTO score_versions (id, hash, params, start, announced) VALUES (1, 'h', '{}', ?, ?)", start, start - 8 * DAY);
const OPS = Array.from({ length: 12 }, (_, i) => `Q${i % 10}${"ABCDEFGHIJKL"[i]}Z`);

/** Calls from a day before the start to `until`, stored before it: some late by days, twice with two results, on copies of another version, without a score or none, in one second. */
function generate({ rnd, some, pick }: Random, until: number, n: number) {
  const made: Rec[] = [];
  for (let i = 0; i < n; i++) {
    const whole = rnd() < 0.2 ? 3600 : 1, sec = Math.floor((S - DAY + rnd() * (until - S + DAY - 10 * MIN)) / 1000 / whole) * whole;
    const r = record(pick(OPS), sec, { band: pick(["20m", "40m"]), dx: pick(["Q1DX", "Q1EU", "Q1EU/P"]), ok: rnd() < 0.5, init: rnd() < 0.05 ? "cq" : "me", app: rnd() < 0.05 ? "wsjt-x/2.7.0" : "osn-companion/0.2.3" });
    const late = rnd(), at = Math.min(until - 1, sec * 1000 + (late < 0.7 ? some(5 * MIN) : late < 0.9 ? some(DAY) : some(3 * DAY)));
    putCall(at, r);
    made.push(r);
    if (rnd() < 0.06) putCall(Math.min(until - 1, at + some(HOUR)), { ...r, ok: !r.ok });
    for (let k = rnd() < 0.85 ? 1 + some(2) : 0; k > 0; k--) putCopy(sec * 1000 - some(200_000), r, rnd() < 0.9 ? 1 : 0, rnd() < 0.05 ? null : 0.5);
    // Copies no call followed, for the sweeps to take.
    if (rnd() < 0.5) putCopy(sec * 1000 + some(DAY), { ...r, dx: "Q8NO" });
  }
  return made;
}

/** Every alarm until none is left before `end`. */
async function until(end: number) {
  while (alarmAt! <= end) await nextAlarm();
  vi.setSystemTime(Math.max(Date.now(), end));
}

describe("the steps come to what the count in one go gives", () => {
  /** One story: `days` midnights, with requests, removals, undos, records sent again, missed alarms and cut-offs between the steps. */
  async function story(seed: number) {
    const r = rng(seed), { rnd, some, pick } = r;
    fresh({ callsPerPage: 1 + some(12), copiesPerPage: 1 + some(25), unfollowedPerAlarm: 1 + some(40) });
    // Now and then the last midnight of all, eight weeks on.
    const first = rnd() < 0.15 ? S + 56 * DAY : M7, last = first === M7 ? M7 + some(3) * DAY : first, begin = first - 3 * HOUR;
    announce();
    if (first !== M7) all("UPDATE score_versions SET checked = ?", first - DAY);
    vi.setSystemTime(begin);
    const made = generate(r, begin, 40 + some(120));
    if (rnd() < 0.25) { // one operator past the cap of 100
      for (let k = 0; k < 130; k++) {
        const x = record(OPS[0]!, Math.floor((begin - DAY) / 1000) + 60 * k);
        putCopy(x.t * 1000 - 5000, x);
        putCall(x.t * 1000 + 5000, x);
      }
    }
    for (let k = some(4); k > 0; k--) aside(pick(OPS), begin - some(29 * DAY));
    if (rnd() < 0.4) aside(pick(OPS), begin - 30 * DAY + some(4 * HOUR)); // its 30 days end about then
    restart();
    await wait();
    // The time no alarm comes, sometimes for days.
    const gap = rnd() < 0.3 ? { from: first - some(5) * HOUR, to: first + some(rnd() < 0.7 ? 8 : 50) * HOUR } : null;
    const act = async () => {
      const waits = outcomes.midnightWaits(), x = rnd(), op = pick(OPS), before = steps;
      const now = Math.floor(Date.now() / 1000);
      await request(async () => {
        if (x < 0.2) outcomes.setAside(op);
        else if (x < 0.4) {
          const got = outcomes.undoSetAside(op);
          expect(got.error?.status).toBe(waits ? 409 : undefined);
        } else if (x < 0.6) {
          const old = pick(made), held = all("SELECT 1 FROM outcome_rows WHERE record = ?", canonical(old as never)).length > 0;
          const got = await outcomes.addOutcomes([old], "192.0.2.1");
          if (waits && held && old.t > now - 7 * 86400) expect(got).toMatchObject({ accepted: 0, error: { status: 503, retryAfter: 300 } });
        } else if (x < 0.75) {
          // New: taken at any time, some of calls made days before the midnight.
          const fresh = record(op, now - (rnd() < 0.5 ? some(600) : some(6 * 86400)), { ntx: 5 + some(400) });
          if (now - fresh.t < 100) putCopy(Date.now(), fresh);
          expect((await outcomes.addOutcomes([fresh], "192.0.2.2")).error).toBeUndefined();
          made.push(fresh);
        } else if (x < 0.85) putCopy(Date.now(), record(op, now));
        else if (x < 0.92 && waits) expect(outcomes.withdraw(1)).toMatchObject({ error: { status: 409, why: expect.stringMatching(/not written yet/) } });
        else if (x < 0.96) {
          const { error } = await outcomes.readVersion(1);
          if (waits) expect(error).toEqual({ status: 409, why: "version 1: the read's conditions have not been met at any midnight yet" });
        } else outcomes.stats();
      });
      expect(steps).toBe(before);
    };
    const sound = () => {
      const b = building();
      // Nothing of a count is there before it is finished; then all of it, and nothing left of the count.
      if (b) expect([lines().filter((l) => l.line.includes(hourName(b.midnight))), versionRow().checked === b.midnight]).toEqual([[], false]);
      else expect(all("SELECT * FROM read_counts")).toEqual([]);
      if (!b && wanted !== null && lines().length > 0) expect(written()).toBe(wanted);
    };
    let cuts = 0;
    for (let n = 0; ; n++) {
      expect(n).toBeLessThan(3000);
      if (gap && alarmAt! >= gap.from && Date.now() < gap.to) {
        for (let k = 0; k < 6; k++) (vi.setSystemTime(Math.max(Date.now(), gap.from + ((k + 1) * (gap.to - gap.from)) / 7)), await act());
        vi.setSystemTime(gap.to);
      }
      if (rnd() < 0.1) meanwhile = act;
      if (await nextAlarm(rnd() < 0.12 ? some(rnd() < 0.5 ? 40 : 200) : null, rnd() < 0.5)) cuts++;
      sound();
      if (building() && rnd() < 0.4) (await act(), sound());
      if (Date.now() > last + 6 * HOUR && !outcomes.midnightWaits()) break;
    }
    // One line a midnight, none missed, up to the read.
    const { read, undecided } = versionRow(), end = read ?? undecided ?? Infinity;
    const got = lines().map((l) => JSON.parse(l.line).midnight as string);
    expect(got).toEqual(got.map((_, i) => hourName(first + i * DAY)));
    expect(got.length).toBeGreaterThan(0);
    if (end !== Infinity) expect(got.at(-1)).toBe(hourName(end));
    return { cuts, read: read !== null, undecided: undecided !== null, steps };
  }

  it("over random stores, with whatever comes between the steps, and cut off anywhere", { timeout: 600_000 }, async () => {
    const { env } = (globalThis as { process?: { env: Record<string, string | undefined> } }).process!;
    const n = Number(env.STORIES ?? 40), from = Number(env.STORY ?? 1), tally = { cuts: 0, read: 0, undecided: 0, steps: 0 };
    for (let seed = from; seed < from + n; seed++) {
      const got = await story(seed).catch((e: Error) => { throw new Error(`seed ${seed}: ${e.message}`, { cause: e }); });
      tally.cuts += got.cuts;
      tally.read += +got.read;
      tally.undecided += +got.undecided;
      tally.steps += got.steps;
    }
    if (env.STORIES) console.log(`${n} stories from ${from}: ${JSON.stringify(tally)}`);
    if (n >= 40) for (const k of ["cuts", "read", "undecided"] as const) expect(tally[k], k).toBeGreaterThan(0);
    expect(tally.steps).toBeGreaterThan(5 * n);
  });
});

/** The evening before the 7th midnight, `n` calls held, the chain up to date and the figures built. */
async function evening(n = 300, seed = 7, o: object = { callsPerPage: 20, copiesPerPage: 40 }) {
  fresh(o);
  announce();
  vi.setSystemTime(M7 - 2 * HOUR);
  generate(rng(seed), M7 - 2 * HOUR, n);
  restart();
  await wait();
  await until(M7 - 1);
  expect(alarmAt).toBe(M7);
  expect(outcomes.midnightStats()).toBeDefined();
  steps = 0;
}
/** Alarms until the 7th midnight's count is written; how long after the midnight that was (ms). */
async function finish() {
  for (let n = 0; versionRow().checked === null; n++) {
    expect(n).toBeLessThan(2000);
    await nextAlarm();
  }
  expect(written()).toBe(wanted);
  return Date.now() - M7;
}

describe("a step", () => {
  it("reads at most a page of calls and of copies however many are held, a second after the one before, and before the figures", { timeout: 60_000 }, async () => {
    const most = async (n: number) => {
      await evening(n);
      const stats = vi.spyOn(outcomes, "statsStep"), work = vi.spyOn(outcomes, "chainHours");
      let calls = 0, copies = 0;
      for (await nextAlarm(); building(); await nextAlarm()) {
        calls = Math.max(calls, reads!.calls);
        copies = Math.max(copies, reads!.copies);
        expect(alarmAt).toBe(Date.now() + SEC);
        expect(stats).not.toHaveBeenCalled();
      }
      expect(written()).toBe(wanted);
      // The hour's own work once, beside the steps of both kinds.
      while (outcomes.midnightStats() === undefined) await nextAlarm();
      expect(alarmAt).toBe(M7 + HOUR);
      expect(work).toHaveBeenCalledTimes(1);
      // Beyond its page a step reads the calls of one second again, and the copies made within 180 s before them.
      const second = all<{ n: number }>("SELECT MAX(n) AS n FROM (SELECT COUNT(*) AS n FROM outcome_rows GROUP BY record ->> 't')")[0]!.n;
      const window = all<{ n: number }>("SELECT MAX(n) AS n FROM (SELECT (SELECT COUNT(*) FROM score_rows b WHERE b.at BETWEEN a.at - 181000 AND a.at) AS n FROM score_rows a)")[0]!.n;
      expect(calls).toBeLessThanOrEqual(20 + second + 2);
      expect(copies).toBeLessThanOrEqual(2 * (40 + window) + 1);
      return steps;
    };
    const few = await most(150), many = await most(900);
    expect(many).toBeGreaterThan(4 * few);
    // In the chain in the midnight's own hour, as in one go.
    expect(Date.now()).toBeLessThan(M7 + HOUR);
    await until(M7 + HOUR);
    expect(lines().map((l) => l.hour)).toEqual([M7 - HOUR]);
  });

  it("cut off after any query of the last one, it leaves all of what it writes or none, and nothing is public before", async () => {
    await evening(60);
    const before = JSON.stringify([outcomes.listVersions(), outcomes.fingerprints(null)]);
    let last: string[] = [];
    const tables = ["read_build", "read_counts"], held = () => tables.map((t) => JSON.stringify(all(`SELECT * FROM ${t}`)));
    await nextAlarm();
    for (; building(); await nextAlarm()) {
      last = held();
      expect(lines()).toEqual([]);
      expect(outcomes.listVersions()).toEqual(JSON.parse(before)[0]);
    }
    // Back to where the last step began.
    const v = outcomes.versions()[0], end = written();
    run("DELETE FROM chain_lines WHERE line LIKE '%midnight%'; UPDATE score_versions SET read = NULL, undecided = NULL, checked = NULL");
    const [b] = JSON.parse(last[0]!);
    all("INSERT INTO read_build (one, version, midnight, after, retry) VALUES (1, 1, ?, ?, 0)", b.midnight, b.after);
    for (const c of JSON.parse(last[1]!)) all("INSERT INTO read_counts (call, n) VALUES (?, ?)", c.call, c.n);
    const start = held();
    let cuts = 0;
    for (; ; cuts++) {
      cutIn = cuts;
      let ok = true;
      try {
        outcomes.ctx.storage.transactionSync(() => outcomes.countStep(v, M7));
      } catch {
        ok = false;
      }
      cutIn = null;
      if (ok) break;
      expect([held(), lines(), versionRow()]).toEqual([start, [], { read: null, undecided: null, checked: null }]);
    }
    expect(cuts).toBeGreaterThan(8);
    expect(written()).toBe(end);
    expect(building()).toBeUndefined();
  });
});

describe("a midnight's count is not put off to the next hour", () => {
  const LEFT = "reads: version 1's count at 2027-01-30T00:00:00Z: the hour's work did not finish in 3 tries, left to the next hour";

  for (const [how, gone, before] of [["the process is lost", true, 0], ["the alarm fails", false, 0], ["the process is lost", true, 2], ["the alarm fails", false, 2]] as const) {
    it(`where ${how} after any query of the ${before ? "alarm of a later step" : "midnight's alarm"}`, { timeout: 120_000 }, async () => {
      await evening(60);
      run("SAVEPOINT evening");
      let cut = 0;
      for (; ; cut++) {
        run("ROLLBACK TO evening");
        [alarmAt, wanted, steps, retried] = [M7, null, 0, false];
        vi.setSystemTime(M7 - 1);
        restart();
        for (let k = 0; k < before; k++) await nextAlarm();
        expect(!!building()).toBe(before > 0);
        const lost = await nextAlarm(cut, gone);
        const after = await finish();
        expect(after, `cut ${cut}`).toBeLessThan(5 * MIN);
        await until(M7 + HOUR);
        expect(lines().map((l) => l.hour)).toEqual([M7 - HOUR]);
        if (!lost) break;
      }
      expect(cut).toBeGreaterThan(before ? 15 : 50);
    });
  }

  it("where the hour's work is cut off each time, it is tried three times, a minute apart, then left to the next hour", async () => {
    await evening(60);
    const work = vi.fn(() => { throw new Error("cut off"); });
    outcomes.dropSetAside = work;
    const from = Date.now();
    for (let k = 1; k <= 2; k++) {
      await nextAlarm();
      expect(alarmAt).toBe(M7 + k * MIN);
    }
    for (let k = 0; k < 400; k++) {
      if (alarmAt !== null && alarmAt <= Date.now()) await runAlarm();
      await request(() => outcomes.undoSetAside("Q0AZ"));
      vi.setSystemTime(Math.max(Date.now(), M7) + 5 * SEC);
    }
    expect(Date.now() - from).toBeLessThan(HOUR);
    expect(work).toHaveBeenCalledTimes(3);
    // Logged once, though the requests go on asking for an alarm each minute.
    expect(log.mock.calls.filter((c: unknown[]) => String(c[0]).startsWith("reads:"))).toEqual([[LEFT]]);
    restart();
    await finish();
  });

  it("where the hour's work is cut off three times once the chain has reached the midnight, the count is made, and none is logged as left", async () => {
    await evening(60);
    const chain = outcomes.chainHours.bind(outcomes);
    const work = vi.fn(async () => { await chain(); throw new Error("cut off"); });
    outcomes.chainHours = work;
    expect(await finish()).toBeLessThan(10 * MIN);
    await request(() => outcomes.undoSetAside("Q0AZ"));
    await nextAlarm();
    expect(work).toHaveBeenCalledTimes(3);
    expect(log.mock.calls.filter((c: unknown[]) => String(c[0]).startsWith("reads:"))).toEqual([]);
  });
});

describe("while a midnight waits", () => {
  it("steps that always fail are tried once a minute whoever asks, each logged with the version and midnight alone; the figures go on, and nothing is written", LONG, async () => {
    await evening(100);
    const good = outcomes.countStep;
    let tries = 0;
    outcomes.countStep = (v: Version, m: number) => {
      tries++;
      good(v, m);
      throw new Error("no");
    };
    const held = all<{ record: string }>("SELECT record FROM outcome_rows WHERE record ->> 't' > ? LIMIT 1", M7 / 1000 - 86400)[0]!;
    vi.setSystemTime(M7);
    while (Date.now() < M7 + 30 * MIN) {
      if (alarmAt !== null && alarmAt <= Date.now()) await runAlarm();
      await request(async () => {
        expect(outcomes.undoSetAside("Q0AZ")).toEqual({ error: { status: 409, why: "a midnight's count for the running score version is not written yet: try again in a few minutes" } });
        expect(outcomes.withdraw(1)).toEqual({ error: { status: 409, why: "version 1: a midnight's count is not written yet: try again in a few minutes" } });
        expect(await outcomes.readVersion(1)).toEqual({ error: { status: 409, why: "version 1: the read's conditions have not been met at any midnight yet" } });
      });
      if (Date.now() % MIN === 0) {
        expect(await request(() => outcomes.addOutcomes([JSON.parse(held.record)], "192.0.2.1"))).toEqual({
          accepted: 0, refused: [], error: { status: 503, why: "busy: the server is making its count of the midnight before; send this batch again in a few minutes", retryAfter: 300 },
        });
      }
      vi.setSystemTime(Date.now() + 5 * SEC);
    }
    expect(tries).toBeGreaterThanOrEqual(25);
    expect(tries).toBeLessThanOrEqual(30);
    expect([lines(), versionRow().checked]).toEqual([[], null]);
    expect(all("SELECT midnight FROM stats_midnight")).toEqual([{ midnight: M7 }]);
    const said = log.mock.calls.map((c: unknown[]) => c.join(" "));
    expect(said.filter((x: string) => x === "reads: version 1's count at 2027-01-30T00:00:00Z: a step failed, tried again in a minute: no")).toHaveLength(tries);
    expect(said.join()).not.toMatch(/Q\d[A-L]Z/);
    // The fault gone, the count is made, and the refusals end.
    outcomes.countStep = good;
    await finish();
    expect(outcomes.undoSetAside("Q0AZ").error).toBeUndefined();
  });

  it("a step whose object is lost each time is tried once a minute too, and logged at the next try; the figures go on", LONG, async () => {
    await evening(100);
    let tries = 0, object: unknown;
    for (vi.setSystemTime(M7); Date.now() < M7 + 20 * MIN; ) {
      if (outcomes !== object) {
        object = outcomes;
        const step = outcomes.countStep;
        outcomes.countStep = (v: Version, m: number) => {
          tries++;
          cutIn = 3;
          step(v, m);
        };
      }
      // runAlarm knows an object lost by a cut asked for; one that never comes, but for the step's.
      await nextAlarm(1e9);
    }
    expect(tries).toBeGreaterThanOrEqual(15);
    expect(tries).toBeLessThanOrEqual(21);
    expect(all("SELECT midnight FROM stats_midnight")).toEqual([{ midnight: M7 }]);
    expect(log.mock.calls.filter((c: unknown[]) => c[0] === "reads: version 1's count at 2027-01-30T00:00:00Z: the step before did not finish, trying again").length).toBeGreaterThanOrEqual(14);
    restart();
    await finish();
  });

  it("the hour's sweeps, before the count and in the midst of it, take and cut copies, and none it needs", LONG, async () => {
    fresh({ callsPerPage: 5, copiesPerPage: 10, unfollowedPerAlarm: 60 });
    // The 14th midnight, not the first: a copy is cut at eight days.
    const M14 = S + 14 * DAY;
    announce();
    all("UPDATE score_versions SET checked = ?", M14 - DAY);
    vi.setSystemTime(M14 - 2 * HOUR);
    generate(rng(11), M14 - 2 * HOUR, 300);
    restart();
    await wait();
    await until(M14 - HOUR);
    const copies = () => all<{ n: number; cut: number }>("SELECT COUNT(*) AS n, SUM(note ->> 'cut' IS NOT NULL) AS cut FROM score_rows")[0]!;
    // Copies as they were before any sweep, for the next ones to take and cut.
    run("DELETE FROM score_rows");
    generate(rng(11), M14 - 2 * HOUR, 300);
    // Copies of times the sweeps have passed, which are never stored so: to be looked at from the first.
    run("UPDATE score_looked SET trimmed = 0, swept = 0, cut = 0");
    const want = oneGo(outcomes.versions()[0], M14);
    vi.setSystemTime(M14);
    const held = [copies()];
    for (let k = 0; k < 5; k++) await nextAlarm();
    held.push(copies());
    vi.setSystemTime(M14 + HOUR);
    await runAlarm();
    held.push(copies());
    expect(building()).toBeDefined();
    expect(held[1]!.n).toBeLessThan(held[0]!.n);
    expect(held[1]!.cut).toBeGreaterThan(0);
    expect(held[2]!.n).toBeLessThan(held[1]!.n);
    while (versionRow().checked !== M14) await nextAlarm();
    expect(written()).toBe(want);
  });

  it("a removal made since the midnight whose 30 days end in mid-count has it begun again without the records deleted", LONG, async () => {
    fresh({ callsPerPage: 5, copiesPerPage: 10 });
    announce();
    vi.setSystemTime(M7 - 2 * HOUR);
    generate(rng(3), M7 - 2 * HOUR, 200);
    restart();
    await wait();
    await until(M7 - 1);
    // No alarm for 30 days, but for a removal at 00:30; then the count, the hour turning in the midst of it.
    vi.setSystemTime(M7 + 30 * MIN);
    await request(() => outcomes.setAside(OPS[0]!));
    vi.setSystemTime(M7 + 30 * DAY + 30 * MIN - 10 * SEC);
    all("INSERT INTO fingerprints (hour, salt, blind, line_salt, commitment, hash) VALUES (?, '', '', '', '', '')", M7 - 2 * HOUR);
    await runAlarm();
    for (let k = 0; k < 4; k++) await nextAlarm();
    expect(all("SELECT 1 FROM read_counts WHERE call = ?", OPS[0])).toHaveLength(1);
    const before = wanted;
    vi.setSystemTime(M7 + 30 * DAY + HOUR);
    await runAlarm();
    expect(all("SELECT 1 FROM outcome_rows WHERE record ->> 'call' = ? AND at < ?", OPS[0], M7)).toEqual([]);
    while (versionRow().checked === null) await nextAlarm();
    expect(wanted).not.toBe(before);
    expect(JSON.parse(lines()[0]!.line)).toEqual(JSON.parse(JSON.parse(wanted!)[0]));
  });

  it("a count left half made when code without the steps wrote its midnight goes at the next hour's work", async () => {
    await evening(100);
    await nextAlarm();
    expect(building()).toBeDefined();
    all("UPDATE score_versions SET read = ?, checked = ?", M7, M7); // as that code does after a rollback
    vi.setSystemTime(M7 + HOUR);
    await outcomes.alarm();
    expect([building(), all("SELECT * FROM read_counts")]).toEqual([undefined, []]);
  });

  it("with no version running nothing is counted, noted or refused", async () => {
    fresh();
    vi.setSystemTime(M7 - 2 * HOUR);
    generate(rng(5), M7 - 2 * HOUR, 100);
    restart();
    await wait();
    for (const t of [M7 - 2 * HOUR, M7 - HOUR, M7, M7 + HOUR]) {
      await until(t);
      expect([building(), all("SELECT * FROM read_hour"), steps]).toEqual([undefined, [], 0]);
    }
    expect(outcomes.undoSetAside("Q0AZ").error).toBeUndefined();
  });
});

describe("the rows a count reads", () => {
  it("are written only by the statements known, each of which leaves a count under way as it was", () => {
    // Every write to the calls, the copies, the removals and the versions in src/outcomes.ts, and why
    // no count under way is changed by it. A new one is to be looked at: until the count of a midnight
    // is written (midnightWaits), what stood at that midnight may not change.
    const known: [write: string, why: string][] = [
      ["DELETE FROM ${t}", "clearCount's and restartStats' own tables, named beside it"],
      ["DELETE FROM ${t}", "the other of the two"],
      ["DELETE FROM ${table} WHERE at < ? AND EXISTS (SELECT 1 FROM set_aside s WHERE s.call =", "dropSetAside: records removed before the midnight are not counted; for a removal since, the count is begun again"],
      ["DELETE FROM outcome_rows WHERE id IN (SELECT id FROM outcome_rows WHERE", "dropBandChanges: band changes, which are no calls"],
      ["DELETE FROM score_rows WHERE at >= ? AND at < ? AND NOT EXISTS (SELECT 1 FROM outcome_rows", "dropScoresBefore: a copy no held call followed can be matched to none"],
      ["DELETE FROM score_rows WHERE id IN (SELECT id FROM score_rows WHERE at >= ? AND at", "dropUnfollowed: the same"],
      ["DELETE FROM set_aside WHERE at < ? RETURNING call", "dropSetAside, with the records it set aside"],
      ["DELETE FROM set_aside WHERE call = ?", "undoSetAside, refused while a midnight waits"],
      ["INSERT INTO score_rows (at, note) VALUES (?, ?)", "insertScore: made now, after every call counted"],
      ["INSERT INTO score_versions (id, hash, params, start, announced) VALUES (?, ?, ?, ?, ?)", "announce: a new version"],
      ["INSERT OR IGNORE INTO outcome_rows (at, sender, record) VALUES (?, ?, ?) RETURNING", "insertOutcome: stored now, after the midnight"],
      ["INSERT OR IGNORE INTO set_aside (call, at) VALUES (?, ?)", "setAside: a removal since the midnight does not count"],
      ["UPDATE ${table} SET gone = ? WHERE hour = ? AND id = ?", "settleChainRows: the chain's rows"],
      ["UPDATE ${t} SET row = NULL WHERE gone = 1 AND row IS NOT NULL AND NOT EXISTS (", "dropSetAside: the chain's rows"],
      ["UPDATE outcome_rows SET at = ?, sender = ? WHERE record = ? AND", "insertOutcome: a removed record sent again, held back while a midnight waits"],
      ["UPDATE score_rows SET note = ? WHERE id = ?", "cutKeptScores: a copy keeps every station a held call after it went to"],
      ["UPDATE score_versions SET checked = ? WHERE id = ?", "countStep, at the end"],
      ["UPDATE score_versions SET read = ? WHERE id = ?", "countStep, at the end"],
      ["UPDATE score_versions SET undecided = ? WHERE id = ?", "countStep, at the end"],
      ["UPDATE score_versions SET withdrawn = ? WHERE id = ?", "withdraw, refused while a midnight waits"],
    ];
    const source = readFileSync("src/outcomes.ts", "utf8") as string;
    const writes = [...source.matchAll(/(?:INSERT (?:OR \w+ )?INTO|REPLACE INTO|UPDATE|DELETE FROM|DROP TABLE|ALTER TABLE) (?:outcome_rows|score_rows|set_aside|score_versions|\$\{\w+\})(?=[ `"])[^`"]*/g)]
      .map((m) => m[0].replace(/\s+/g, " "));
    const left = known.map(([write]) => write);
    const unknown = writes.filter((w) => {
      const i = left.findIndex((k) => w.startsWith(k));
      if (i >= 0) left.splice(i, 1);
      return i < 0;
    });
    expect({ unknown, gone: left }).toEqual({ unknown: [], gone: [] });
  });
});
