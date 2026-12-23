// Decision 118's tamper evidence, with decision 119's rows: each UTC hour's grading rows are
// hashed into a chain on the hourly alarm, one hour late, with random values per hour that
// stay on the server until the version's read. Through the routes and the alarm, against a
// real SQLite; each read is checked by the public verifier, tools/verify-read.mjs.

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StoredNote } from "../src/gate0";
import type { StoredOutcome } from "../src/intake";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Outcomes } = await import("../src/outcomes");
const { default: worker } = await import("../src/index");
const { GENESIS, blind, canonicalJson, hourName, link, rowLeaf, sha256 } = await import("../src/fingerprints");
const { countCalls } = await import("../src/gate0");
// @ts-expect-error: a plain Node script, without types; tools/verify-read.test.ts tests it alone.
const { verifyHours } = await import("../tools/verify-read.mjs");

const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = 1_800_000_000_000; // 2027-01-15T08:00:00Z, on the hour
const TOKEN = "owner-token";
let db: DatabaseSync;
let outcomes: InstanceType<typeof Outcomes>;
let env: Env;
let queries: string[];
/** What each query returned, for the tests that check how much is read. */
let results: { query: string; rows: Record<string, unknown>[] }[];
/** A fault to inject: called before each query, it may throw. */
let fault: ((query: string) => void) | null;

function fresh() {
  db = new DatabaseSync(":memory:");
  queries = [];
  results = [];
  fault = null;
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      fault?.(query);
      queries.push(query);
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      results.push({ query, rows });
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  // As a Durable Object's: all of the closure's writes, or none of them.
  const transactionSync = <T>(f: () => T): T => {
    db.prepare("BEGIN").all();
    try {
      const r = f();
      db.prepare("COMMIT").all();
      return r;
    } catch (e) {
      db.prepare("ROLLBACK").all();
      throw e;
    }
  };
  const ctx = {
    storage: { sql, transactionSync, sync: async () => {}, getAlarm: async () => null, setAlarm: async () => {} },
    blockConcurrencyWhile: <T>(f: () => Promise<T>) => f(),
  };
  outcomes = new Outcomes(ctx as never, {} as never);
  env = {
    OUTCOMES: { getByName: () => outcomes },
    BRIDGE: { getByName: () => ({ hearsYou: async () => [], stats: async () => ({ asOf: 0 }) }) },
    QUERY_TOKEN: TOKEN,
    CONTACT_CURVE: "",
  } as unknown as Env;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START + 10 * 60_000); // 08:10
  fresh();
});

afterEach(() => vi.useRealTimers());

const at = (ms: number) => vi.setSystemTime(ms);
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const nowS = () => Math.floor(Date.now() / 1000);
const get = (path: string, auth = false) =>
  worker.fetch(new Request(`https://api.example${path}`, { headers: auth ? { authorization: `Bearer ${TOKEN}` } : {} }), env);
type Hour = { hour: string; commitment: string; hash: string };
const chain = async (after?: string) => {
  const r = await get(`/v0/fingerprints${after ? `?after=${after}` : ""}`);
  expect(r.status).toBe(200);
  return (await r.json()) as { v: number; genesis: string; hours: Hour[]; more: boolean };
};
const secrets = () =>
  (db.prepare("SELECT salt, blind, line_salt FROM fingerprints ORDER BY hour").all() as Record<string, string>[]).flatMap((r) => Object.values(r));
const column = (name: string, hour: number) =>
  (db.prepare(`SELECT ${name} AS v FROM fingerprints WHERE hour = ?`).get(hour) as { v: string }).v;
/** The address marker a record was stored with (decision 34). */
const sender = (r: object) => (db.prepare("SELECT sender FROM outcome_rows WHERE record = ?").get(canonicalJson(r)) as { sender: string }).sender;
const hashed = () => (db.prepare("SELECT hour FROM fingerprints ORDER BY hour").all() as { hour: number }[]).map((r) => r.hour);
/** The operator's number in the current version, as stored. */
const num = (call: string) => (db.prepare("SELECT n FROM chain_operators WHERE call = ?").get(call) as { n: number }).n;
/** Alarms on every hour from now until `until`, a few minutes past each hour. */
async function alarmsUntil(until: number) {
  for (let t = Math.floor(Date.now() / HOUR) * HOUR + HOUR + 60_000; t <= until; t += HOUR) {
    at(t);
    await outcomes.alarm();
  }
}
/** The read of the hours [from, to), checked by the public verifier against the public chain. */
async function verified(from: number, to: number) {
  const read = await outcomes.readOut(from, to, 0); // version 0's rows: the chain's mechanics, not a version's read
  const hours: Hour[] = [];
  for (let page = await chain(); ; page = await chain(hours.at(-1)!.hour)) {
    hours.push(...page.hours);
    if (!page.more) break;
  }
  const result = await verifyHours(read, hours);
  return { read, result };
}

/** A kept copy for `op` now, scoring each target. */
async function copy(op: string, targets = ["QA1XYZ", "K1ABC"], scale = 0.1) {
  const { request } = await outcomes.admitScore({ v: 1, call: op, grid: "EN52", band: "20m", mode: "FT8", targets, keep: true }, "203.0.113.7");
  await outcomes.answerScore(request!, targets.map((_, i) => ({ h: scale * (i + 1), basis: i % 2 ? "area" : "own", x: [i, -i] })));
}

/** A call record by `op` to `dx`, `afterS` seconds after now. */
function record(op: string, dx: string, afterS = 30) {
  return {
    v: 1, kind: "call", call: op, app: "osn-companion/0.2.3", t: nowS() + afterS, band: "20m", mode: "FT8",
    me: "EN52", dx, snr: -14, snrAge: 30, ntx: 4, init: "me", p: 0.4, shown: false, ok: true, logged: true,
  };
}
async function called(op: string, dx: string, afterS = 30) {
  const r = record(op, dx, afterS);
  expect((await outcomes.addOutcomes([r], "203.0.113.7")).accepted).toBe(1);
  return r;
}

describe("the hourly fingerprint chain", () => {
  it("links each hour to the one before, from the genesis, an hour behind the clock", async () => {
    await copy("W9XYZ");
    await called("W9XYZ", "K1ABC");
    later(HOUR); // 09:10: only 07:00 is hashed; 08:00 waits until every copy that could grade it exists
    await outcomes.alarm();
    expect((await chain()).hours.map((h) => h.hour)).toEqual([hourName(START - HOUR)]);
    later(3 * HOUR); // 12:10, two alarms missed: the next one fills every hour in between
    await called("W9XYZ", "QA1XYZ");
    await outcomes.alarm();
    const { genesis, hours, more } = await chain();
    expect(genesis).toBe(GENESIS);
    expect(more).toBe(false);
    expect(hours.map((h) => h.hour)).toEqual([-1, 0, 1, 2].map((i) => hourName(START + i * HOUR)));
    let prev = GENESIS;
    for (const h of hours) {
      expect(h.hash).toBe(await link(prev, h.hour, h.commitment));
      prev = h.hash;
    }
    // Hour H is hashed only once H + 1 has passed.
    expect(hours.at(-1)!.hour).toBe(hourName(Math.floor(Date.now() / HOUR) * HOUR - 2 * HOUR));
  });

  it("hashes a record whose time is ahead with the copy made after it was stored (the review's repro)", async () => {
    at(START + 58 * 60_000); // 08:58
    await copy("W9XYZ", ["K1ABC"], 0.1);
    const r = await called("W9XYZ", "K1ABC", 8 * 60); // t = 09:06, stored in the 08:00 hour
    at(START + HOUR + 60_000); // 09:01
    await outcomes.alarm();
    at(START + HOUR + 5 * 60_000); // 09:05: a later copy, at or before t and within the window, now grades it
    await copy("W9XYZ", ["K1ABC"], 0.3);
    await alarmsUntil(START + 2 * HOUR + 60_000);
    const { read } = await verified(START, START + HOUR);
    const entry = { call: "K1ABC", p: null, show: false, h: 0.3, basis: "own", x: [0, -0], version: 0 };
    const row = JSON.parse(read.graded[0]!.rows[0]!) as { blind: string };
    expect(row.blind).toBe(await blind(column("blind", START), r as never, entry as never, sender(r)));
  });

  it("publishes per row only the owner's fields, the operator as a number, the rest blinded", async () => {
    await copy("W9XYZ");
    const a = await called("W9XYZ", "K1ABC");
    await called("W9XYZ/P", "QL3CC", 40); // the same operator by base callsign; a station the copy did not score
    await called("Q9AAA", "K1ABC", 50);
    await alarmsUntil(START + 2 * HOUR + 60_000);
    const { read, result } = await verified(START, START + HOUR);
    expect(result).toMatchObject({ hours: 1, rows: 3, removed: 0 });
    const rows = read.graded[0]!.rows.map((s: string) => JSON.parse(s) as { blind: string; pub: Record<string, unknown> });
    for (const r of rows) {
      expect(Object.keys(r)).toEqual(["blind", "pub"]);
      expect(Object.keys(r.pub)).toEqual(["band", "called", "contact", "db", "hour", "mode", "op", "p", "version"]);
      expect(r.blind).toMatch(/^[0-9a-f]{64}$/);
    }
    const byCalled = (dx: string, op: number) => rows.find((r) => r.pub.called === dx && r.pub.op === op)!.pub;
    const [w9, k9] = [num("W9XYZ"), num("Q9AAA")];
    expect(w9).not.toBe(k9);
    expect(byCalled("K1ABC", w9)).toEqual({ band: "20m", called: "K1ABC", contact: true, db: -14, hour: hourName(START), mode: "FT8", op: w9, p: null, version: 0 });
    expect(byCalled("QL3CC", w9)).toBeDefined();
    expect(byCalled("K1ABC", k9)).toBeDefined();
    // The blind is the salted hash of the whole record, its copy entry and the address marker
    // it came with (decision 119): not guessable without the salt.
    const entry = { call: "K1ABC", p: null, show: false, h: 0.2, basis: "area", x: [1, -1], version: 0 };
    const mine = rows.find((r) => r.pub.op === w9 && r.pub.called === "K1ABC")!;
    expect(mine.blind).toBe(await sha256(`${column("blind", START)}\n${canonicalJson({ copy: entry, marker: sender(a), record: a })}`));
    expect(mine.blind).not.toBe(await sha256(`${column("blind", START)}\n${canonicalJson({ record: a, copy: entry })}`));
    expect(mine.blind).not.toBe(await sha256(`\n${canonicalJson({ copy: entry, marker: sender(a), record: a })}`));
    // Nothing private in the read: no caller's callsign, locator or exact time, no blind salt.
    const text = JSON.stringify(read);
    for (const s of ["W9XYZ", "Q9AAA", "EN52", String(a.t), "osn-companion", column("blind", START)]) expect(text).not.toContain(s);
  });

  it("numbers operators within the version and keeps the number through the version", async () => {
    await called("Q9AAA", "K1ABC");
    await called("W9XYZ", "K1ABC", 40);
    await alarmsUntil(START + 2 * HOUR + 60_000);
    await called("W9XYZ", "QA1XYZ");
    await alarmsUntil(START + 4 * HOUR + 60_000);
    const { read } = await verified(START, START + 3 * HOUR);
    const ops = read.graded.flatMap((h: { rows: string[] }) => h.rows.map((s) => JSON.parse(s).pub as { op: number; called: string }));
    expect(ops.find((o: { called: string }) => o.called === "QA1XYZ")!.op).toBe(num("W9XYZ")); // the same number an hour later
    expect(new Set(ops.map((o: { op: number }) => o.op))).toEqual(new Set([num("Q9AAA"), num("W9XYZ")]));
  });

  it("gives numbers in a random order, so a number shows neither who called first nor lines up across versions", async () => {
    const firsts = new Set<number>();
    for (let i = 0; i < 20; i++) {
      fresh();
      await called("Q9AAA", "K1ABC");
      await called("W9XYZ", "K1ABC", 40);
      await alarmsUntil(START + 2 * HOUR + 60_000);
      const [a, b] = [num("Q9AAA"), num("W9XYZ")];
      expect(a).not.toBe(b);
      for (const n of [a, b]) expect(Number.isInteger(n) && n >= 1).toBe(true);
      firsts.add(a);
      vi.setSystemTime(START + 10 * 60_000);
    }
    expect(firsts.size).toBeGreaterThan(5); // the first caller does not always get 1
  });

  it("reads only the kept copies that can grade the hour's calls (N1)", async () => {
    await outcomes.alarm(); // the chain starts at 06:00
    for (let i = 0; i < 5; i++) await copy("W9XYZ"); // copies at 08:10, hours before the call
    at(START + 5 * HOUR + 10 * 60_000); // 13:10
    await copy("W9XYZ");
    await called("W9XYZ", "K1ABC");
    results = [];
    await alarmsUntil(START + 7 * HOUR + 60_000);
    const heads = results.filter((r) => r.query.includes("AS key FROM score_rows")).flatMap((r) => r.rows);
    expect(heads).toHaveLength(1);
    for (const h of heads) expect(h.at as number).toBeGreaterThanOrEqual(START + 5 * HOUR);
    expect((await verified(START + 5 * HOUR, START + 6 * HOUR)).result).toMatchObject({ rows: 1 });
  });

  it("adds at most a day of hours per alarm; the next alarm goes on from there", async () => {
    await outcomes.alarm(); // the chain starts at 06:00
    at(START + 3 * DAY + 10 * 60_000);
    await outcomes.alarm();
    expect(hashed()).toHaveLength(1 + 24);
    await outcomes.alarm();
    expect(hashed()).toHaveLength(1 + 48);
    for (let i = 0; i < 3; i++) await outcomes.alarm();
    expect(hashed().at(-1)).toBe(START + 3 * DAY - 2 * HOUR);
    expect((await verified(START, START + HOUR)).result).toMatchObject({ hours: 1 });
  });

  it("a fault mid catch-up leaves only whole hours, and the next alarm goes on from the last whole one", async () => {
    await outcomes.alarm(); // the chain starts at 06:00
    await called("W9XYZ", "K1ABC"); // 08:00
    at(START + HOUR + 10 * 60_000);
    await called("Q9AAA", "K1ABC"); // 09:00
    at(START + 2 * HOUR + 10 * 60_000);
    await called("Q0ZZZ", "K1ABC"); // 10:00
    at(START + 5 * HOUR + 60_000); // 13:01: 07:00 to 11:00 to add
    let n = 0;
    fault = (q) => {
      if (q.startsWith("INSERT INTO chain_rows") && ++n === 2) throw new Error("reset"); // within the 09:00 hour
    };
    await expect(outcomes.alarm()).rejects.toThrow("reset");
    expect(hashed()).toEqual([START - 2 * HOUR, START - HOUR, START]);
    expect(db.prepare("SELECT hour FROM chain_rows").all()).toEqual([{ hour: START }]);
    expect((db.prepare("SELECT call FROM chain_operators").all() as { call: string }[]).map((r) => r.call)).toEqual(["W9XYZ"]);
    fault = null;
    await outcomes.alarm();
    expect(hashed().at(-1)).toBe(START + 3 * HOUR);
    expect((await verified(START, START + 3 * HOUR)).result).toMatchObject({ hours: 3, rows: 3 });
  });

  it("a fault in the chain does not cost the hour's stats (N2)", async () => {
    await called("W9XYZ", "K1ABC");
    at(START + 2 * HOUR + 60_000);
    fault = (q) => {
      if (q.startsWith("INSERT INTO fingerprints")) throw new Error("reset");
    };
    await expect(outcomes.alarm()).rejects.toThrow("reset");
    expect(db.prepare("SELECT hour FROM stats_today").all()).toEqual([{ hour: START + 2 * HOUR }]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM stats_weeks").get()).not.toEqual({ n: 0 });
  });

  it("states what the read covers: from, to, the read's time, and the newest hour hashed by then (N3)", async () => {
    await called("W9XYZ", "K1ABC");
    await alarmsUntil(START + 4 * HOUR + 60_000);
    const { read } = await verified(START, START + HOUR);
    expect(read).toMatchObject({ from: hourName(START), to: hourName(START + HOUR), until: hourName(START + 2 * HOUR), at: new Date(START + 4 * HOUR + 60_000).toISOString() });
    expect(read.after.map((h: { hour: string }) => h.hour)).toEqual([hourName(START + HOUR), hourName(START + 2 * HOUR)]);
    at(START + 5 * HOUR + 60_000); // before this hour's alarm: the chain is an hour short of what the read must cover
    await expect(outcomes.readOut(START, START + HOUR, 0)).rejects.toThrow(/alarm/);
  });

  it("commits to the rows: an edited, added or dropped row fails the verifier", async () => {
    await copy("W9XYZ");
    await called("W9XYZ", "K1ABC");
    await called("Q9AAA", "K1ABC", 40);
    await alarmsUntil(START + 2 * HOUR + 60_000);
    const { read } = await verified(START, START + HOUR);
    const hours = (await chain()).hours;
    const h = read.graded[0]!;
    const edited = { ...h, rows: [h.rows[0]!.replace('"contact":true', '"contact":false'), h.rows[1]!] };
    await expect(verifyHours({ ...read, graded: [edited] }, hours)).rejects.toThrow(/commitment/);
    await expect(verifyHours({ ...read, graded: [{ ...h, rows: h.rows.slice(1) }] }, hours)).rejects.toThrow(/commitment/);
    // Dropping a row by calling it removed, with no removal committed, fails too.
    const leaf = await rowLeaf(0, h.rows[0]!);
    await expect(verifyHours({ ...read, graded: [{ ...h, rows: h.rows.slice(1), gone: [leaf] }] }, hours)).rejects.toThrow(/no removal/);
  });

  it("hashes records set aside by a removal before the hour was hashed as removed, so that an undo can restore them", async () => {
    await called("W9XYZ", "K1ABC");
    await outcomes.setAside("W9XYZ");
    await alarmsUntil(START + 3 * HOUR + 60_000);
    const { read } = await verified(START, START + HOUR);
    const leaf = (db.prepare("SELECT leaf FROM chain_rows").get() as { leaf: string }).leaf;
    expect(read.graded[0]).toMatchObject({ rows: [], others: [], gone: [leaf], lines: [] });
    expect(read.after[0]!.lines).toEqual([canonicalJson({ hour: hourName(START), removed: leaf })]);
  });

  it("keeps a read verifiable after a removal of an hashed hour, without showing the removed row", async () => {
    await copy("W9XYZ");
    await called("W9XYZ", "K1ABC");
    await called("Q9AAA", "QA1XYZ", 40);
    await alarmsUntil(START + 2 * HOUR + 60_000); // 08:00 hashed
    const before = (await verified(START, START + HOUR)).read.graded[0]!;
    const leaf = await rowLeaf(0, before.rows.find((s: string) => s.includes('"called":"K1ABC"'))!);
    const published = (await chain()).hours[1]!.commitment;
    at(START + 2 * HOUR + 30 * 60_000);
    await outcomes.setAside("W9XYZ");
    await alarmsUntil(START + 3 * HOUR + 60_000); // the removal is committed in the 09:00 hour
    const { read, result } = await verified(START, START + HOUR);
    expect(result).toMatchObject({ rows: 1, removed: 1 });
    expect(read.graded[0]!.gone).toEqual([leaf]);
    expect(read.graded[0]!.rows.join()).not.toContain("K1ABC");
    expect(read.after[0]!.lines).toEqual([canonicalJson({ hour: hourName(START), removed: leaf })]);
    // The hash already public for the hour is unchanged.
    expect((await chain()).hours[1]!.commitment).toBe(published);
  });

  it("an undo after the removal was committed brings the row back, and the read still verifies", async () => {
    await called("W9XYZ", "K1ABC");
    await alarmsUntil(START + 2 * HOUR + 60_000);
    await outcomes.setAside("W9XYZ");
    await alarmsUntil(START + 3 * HOUR + 60_000);
    outcomes.undoSetAside("W9XYZ");
    await alarmsUntil(START + 4 * HOUR + 60_000);
    const { read, result } = await verified(START, START + 2 * HOUR);
    expect(result).toMatchObject({ rows: 1, removed: 0 });
    expect(read.graded[0]!.gone).toEqual([]);
    expect(read.graded[1]!.lines.map((l: string) => Object.keys(JSON.parse(l))[1])).toEqual(["removed"]);
    expect(read.after[0]!.lines.map((l: string) => Object.keys(JSON.parse(l))[1])).toEqual(["restored"]);
  });

  it("a removal undone before the next hash leaves no line at all", async () => {
    await called("W9XYZ", "K1ABC");
    await alarmsUntil(START + 2 * HOUR + 60_000);
    await outcomes.setAside("W9XYZ");
    outcomes.undoSetAside("W9XYZ");
    await alarmsUntil(START + 4 * HOUR + 60_000);
    const { read, result } = await verified(START, START + 3 * HOUR);
    expect(result).toMatchObject({ rows: 1, removed: 0 });
    expect(read.graded.flatMap((h: { lines: string[] }) => h.lines)).toEqual([]);
  });

  it("the 30-day delete keeps the read verifiable and forgets the row and the operator's number", async () => {
    await called("W9XYZ", "K1ABC");
    await alarmsUntil(START + 2 * HOUR + 60_000);
    await outcomes.setAside("W9XYZ");
    at(START + 31 * DAY);
    for (let i = 0; i < 32; i++) await outcomes.alarm(); // a day of hours an alarm: catches up
    expect(db.prepare("SELECT COUNT(*) AS n FROM outcome_rows").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM chain_rows WHERE row IS NOT NULL").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM chain_operators").get()).toEqual({ n: 0 });
    const { result } = await verified(START, START + 2 * HOUR);
    expect(result).toMatchObject({ rows: 0, removed: 1 });
  });

  it("a record sent again after a removal is a new row in a new hour; an undo leaves the old one removed", async () => {
    const r = await called("W9XYZ", "K1ABC");
    await alarmsUntil(START + 2 * HOUR + 60_000);
    await outcomes.setAside("W9XYZ");
    later(1000);
    await outcomes.addOutcomes([r], "203.0.113.7"); // sent again: moved to now, in the 10:00 hour
    outcomes.undoSetAside("W9XYZ");
    await alarmsUntil(START + 5 * HOUR + 60_000);
    const { read, result } = await verified(START, START + 3 * HOUR);
    expect(result).toMatchObject({ rows: 1, removed: 1 });
    expect(read.graded[0]!.gone).toHaveLength(1);
    expect(read.graded[2]!.rows).toHaveLength(1);
  });

  it("a removal committed after the graded hours is shown by the hours after, without their rows", async () => {
    await called("W9XYZ", "K1ABC");
    await alarmsUntil(START + 2 * HOUR + 60_000);
    await called("Q9AAA", "QA1XYZ"); // a row in a later, ungraded hour
    at(START + 5 * HOUR);
    await outcomes.setAside("W9XYZ");
    await alarmsUntil(START + 6 * HOUR + 60_000);
    const { read, result } = await verified(START, START + HOUR);
    expect(result).toMatchObject({ rows: 0, removed: 1 });
    expect(JSON.stringify(read.after)).not.toContain("QA1XYZ");
    for (const h of read.after) expect(Object.keys(h).sort()).toEqual(["hour", "line_salt", "lines", "rows_part"]);
  });

  it("gives an empty hour fresh salts, so its hash cannot be worked out from the one before", async () => {
    later(HOUR);
    await outcomes.alarm();
    const one = (await chain()).hours[0]!;
    fresh(); // the same empty hour on a second server
    await outcomes.alarm();
    const two = (await chain()).hours[0]!;
    expect(two.hour).toBe(one.hour);
    expect(two.commitment).not.toBe(one.commitment);
    expect(two.hash).not.toBe(one.hash);
    for (const s of secrets()) expect(s).toMatch(/^[0-9a-f]{64}$/);
  });

  it("reads no kept copy for an hour without calls", async () => {
    for (let i = 0; i < 3; i++) await copy("W9XYZ");
    queries = [];
    await alarmsUntil(START + 3 * HOUR + 60_000);
    expect(queries.filter((q) => q.includes("AS key FROM score_rows"))).toEqual([]);
  });

  it("never gives a salt, a row or a callsign in any public or owner reply", async () => {
    await copy("W9XYZ");
    await called("W9XYZ", "K1ABC");
    await alarmsUntil(START + 3 * HOUR + 60_000);
    expect(secrets()).toHaveLength(3 * 3);
    const rows = (db.prepare("SELECT row FROM chain_rows").all() as { row: string }[]).map((r) => r.row);
    expect(rows).toHaveLength(1);
    for (const path of ["/v0/fingerprints", "/v0/stats", "/v0/programs", "/status"]) {
      const text = await (await get(path).catch(() => new Response(""))).text();
      for (const s of [...secrets(), ...rows.map((r) => JSON.parse(r).blind)]) expect(text, path).not.toContain(s);
    }
    const text = JSON.stringify(await chain());
    for (const c of ["W9XYZ", "K1ABC", "QA1XYZ"]) expect(text).not.toContain(c);
    for (const path of ["/v0/outcomes", "/v0/scores", "/v0/removals"]) {
      const owner = await (await get(path, true)).text();
      for (const s of [...secrets(), ...rows.map((r) => JSON.parse(r).blind)]) expect(owner, path).not.toContain(s);
    }
  });

  it("pages by hour and is cacheable", async () => {
    later(HOUR);
    await outcomes.alarm(); // the chain starts two hours before the first alarm
    later(2 * HOUR);
    await outcomes.alarm();
    const all = (await chain()).hours;
    expect(all).toHaveLength(3);
    expect((await chain(all[0]!.hour)).hours).toEqual(all.slice(1));
    expect((await chain(all[2]!.hour)).hours).toEqual([]);
    const r = await get("/v0/fingerprints");
    expect(r.headers.get("cache-control")).toBe("public, max-age=300");
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
  });
});

// Decision 235: a score copy no call followed is deleted at two days, but a call may arrive seven
// days late. Here one arrives three days late, before or after its copy went.
describe("a call that arrives after its score copy was deleted", () => {
  const T = START + 10 * 60_000; // the copy that was shown when the call was made
  const kept = async () => (await (await get("/v0/scores", true)).json()) as StoredNote[];
  const stored = async () => (await (await get("/v0/outcomes", true)).json()) as StoredOutcome[];
  const copyTimes = async () => (await kept()).map((c) => c.at);
  const send = async (r: object) => expect((await outcomes.addOutcomes([r], "203.0.113.7")).accepted).toBe(1);

  /**
   * Copies made at T - 160 s, T and T + 60 s, all scoring Q1DX, and the call made at T + 30 s,
   * not sent; then three days pass without an alarm. The outer two copies are followed by calls
   * of their own that are not in the 180 s after T, so only the call at T + 30 s can keep the
   * middle one, and it is out of the reach of the first and before the last.
   */
  async function threeDaysLate() {
    at(T - 160_000);
    await copy("Q0AA", ["Q1DX"], 0.1);
    await called("Q0AA", "Q1DX", 30);
    at(T);
    await copy("Q0AA", ["Q1DX"], 0.2);
    const r = record("Q0AA", "Q1DX", 30);
    at(T + 60_000);
    await copy("Q0AA", ["Q1DX"], 0.3);
    await called("Q0AA", "Q1DX", 140);
    expect(await copyTimes()).toEqual([T - 160_000, T, T + 60_000]);
    at(T + 3 * DAY);
    return r;
  }
  /** The chain's row for `r`, sent in the hour of T + 3 days, and what its blind is with `entry` as its copy. */
  async function chained(r: ReturnType<typeof record>, entry: object | null) {
    const hour = START + 3 * DAY;
    await alarmsUntil(hour + 2 * HOUR + 60_000);
    const { read, result } = await verified(hour, hour + HOUR);
    expect(result).toMatchObject({ hours: 1, rows: 1, removed: 0 });
    const row = JSON.parse(read.graded[0]!.rows[0]!) as { blind: string; pub: Record<string, unknown> };
    return { row, want: await blind(column("blind", hour), r as never, entry as never, sender(r)) };
  }

  it("is accepted and stored", async () => {
    const r = await threeDaysLate();
    await outcomes.alarm();
    expect(await copyTimes()).toEqual([T - 160_000, T + 60_000]);
    await send(r);
    expect((await stored()).filter((s) => s.record.t === r.t)).toMatchObject([{ at: T + 3 * DAY, record: r }]);
  });

  it("is matched to neither the copy before nor the one after, and counts as having none", async () => {
    const r = await threeDaysLate();
    await outcomes.alarm();
    await send(r);
    const m = countCalls(await stored(), await kept());
    expect(m.noNote).toBe(1);
    expect(m.matched.map((x) => [x.record.t, x.score.h])).toEqual([[r.t - 160, 0.1], [r.t + 170, 0.3]]);
  });

  it("gets its row in the chain, with no copy", async () => {
    const r = await threeDaysLate();
    await outcomes.alarm();
    await send(r);
    const { row, want } = await chained(r, null);
    expect(row.pub).toEqual({ band: "20m", called: "Q1DX", contact: true, db: -14, hour: hourName(START), mode: "FT8", op: num("Q0AA"), p: null, version: 0 });
    expect(row.blind).toBe(want);
  });

  it("counts as having none even when it arrives before the alarm that would delete its copy", async () => {
    const r = await threeDaysLate();
    await send(r);
    await outcomes.alarm();
    expect(await copyTimes()).toEqual([T - 160_000, T, T + 60_000]);
    const m = countCalls(await stored(), await kept());
    expect(m.noNote).toBe(1);
    expect(m.matched.map((x) => x.record.t)).not.toContain(r.t);
    const { row, want } = await chained(r, null);
    expect(row.blind).toBe(want);
  });

  // In seconds from T: the call sent at once, the copies, and the call sent three days late.
  it.each([
    { name: "copies 100 s apart, the first call before both", first: 0, copies: [100, 200], late: 210, left: [] },
    { name: "copies 60 s apart, the first kept by its own call", first: 30, copies: [0, 60], late: 90, left: [0] },
  ])("is matched to no older copy either, whether the alarm or the record comes first: $name", async ({ first, copies, late, left }) => {
    for (const alarmFirst of [true, false]) {
      fresh();
      const events: [number, () => Promise<unknown>][] = [
        [first, () => called("Q0AA", "Q1DX", 0)],
        ...copies.map((c, i): [number, () => Promise<unknown>] => [c, () => copy("Q0AA", ["Q1DX"], 0.1 * (i + 1))]),
      ];
      for (const [s, run] of events.sort(([a], [b]) => a - b)) {
        at(T + s * 1000);
        await run();
      }
      at(T + late * 1000);
      const r = record("Q0AA", "Q1DX", 0);
      at(T + 3 * DAY);
      if (alarmFirst) {
        await outcomes.alarm();
        expect(await copyTimes()).toEqual(left.map((s) => T + s * 1000));
      }
      await send(r);
      expect(countCalls(await stored(), await kept()).matched.map((x) => x.record.t)).not.toContain(r.t);
      const { row, want } = await chained(r, null);
      expect(row.blind).toBe(want);
    }
  });
});
