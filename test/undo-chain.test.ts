// A removal (decision 75) that is undone leaves the public test (decisions 118, 119) as if it had
// never been made: the read verifies against the public chain, and the owner's grader finds the
// same calls with the same copies. Made end to end: score requests and call records through the
// intake, the hourly alarm, removals and undos through the owner's routes, the public chain, the
// owner's export, tools/verify-read.mjs and tools/grade-version.mjs. Made-up callsigns only.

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
const { canonicalJson, hourName, sha256 } = await import("../src/fingerprints");
const { CURVES } = await import("../src/score-curves");
// @ts-expect-error: a plain Node script, without types; tools/verify-read.test.ts tests it alone.
const { verifyRead, publishable } = await import("../tools/verify-read.mjs");
// @ts-expect-error: a plain Node script, without types; tools/grade-version.test.ts tests it alone.
const { gradedCalls, gradeVersion } = await import("../tools/grade-version.mjs");

const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const S1 = Date.UTC(2027, 0, 23); // version 1's start
const T = S1 + 10 * HOUR + 10 * MIN; // 10:10 on its first day
const TOKEN = "owner-token";
const IP = "203.0.113.7";
const PARAMS = {
  cut: "2027-01-14T00:00:00Z",
  contact: { own: [0.2, 0.9], area: [-0.1, 0.8], snr: { own: [0.3, 0.9, 0.5], area: [0, 0.8, 0.4] } },
  hearsYou: { own: { weights: [0.6, 0.7, 0.2, 0.5], table: CURVES.own.table }, area: { weights: [0.1, 0.9, 0.3], table: CURVES.area.table } },
  baseline: { rate: 0.5, snr: { a: 0, b: 0, none: 0.5 } },
};
let db: DatabaseSync;
let outcomes: InstanceType<typeof Outcomes>;
let env: Env;

const at = (ms: number) => vi.setSystemTime(ms);
const nowS = () => Math.floor(Date.now() / 1000);
const call = (path: string, init: { method?: string; body?: unknown } = {}) =>
  worker.fetch(
    new Request(`https://api.example${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "cf-connecting-ip": IP },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }),
    env,
  );

/** A fresh object with version 1 announced, at S1 - 8 days. */
async function fresh() {
  db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const transactionSync = <R>(f: () => R): R => {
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
    storage: { sql, transactionSync, getAlarm: async () => null, setAlarm: async () => {} },
    blockConcurrencyWhile: <R>(f: () => Promise<R>) => f(),
  };
  outcomes = new Outcomes(ctx as never, { CONTACT_CURVE: "", ARCHIVE: { put: async () => {} } } as never);
  env = {
    OUTCOMES: { getByName: () => outcomes },
    BRIDGE: { getByName: () => ({ hearsYou: async (q: { targets: string[] }) => q.targets.map((_, i) => ({ h: 0.3 + 0.1 * i, basis: "own", x: [0, 0, 0] })), stats: async () => ({ asOf: 0 }) }) },
    HEARD: { getByName: () => ({ setHistoryAside: async () => 0, undoHistoryAside: async () => 0, setLiveAside: async () => 0, undoLiveAside: async () => 0 }) },
    QUERY_TOKEN: TOKEN,
    CONTACT_CURVE: "",
  } as unknown as Env;
  // caches.default, holding nothing, so every stats request is built afresh.
  (globalThis as { caches?: unknown }).caches = { default: { match: async () => undefined, put: async () => {} } };
  at(S1 - 8 * DAY + HOUR);
  const r = await call("/v0/versions", { body: { version: 1, start: hourName(S1), hash: await sha256(canonicalJson(PARAMS)), params: PARAMS } });
  expect(r.status).toBe(201);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await fresh();
  // The chain from two hours before the start on.
  at(S1 - HOUR + MIN);
  await outcomes.alarm();
});
afterEach(() => vi.useRealTimers());

async function score(op: string, targets = ["Q1DX"]) {
  const r = await call("/v0/score", { body: { v: 1, call: op, grid: "EN52", band: "20m", mode: "FT8", targets, keep: true } });
  expect(r.status).toBe(200);
}
const record = (op: string, dx = "Q1DX", afterS = 30) => ({
  v: 1, kind: "call", call: op, app: "osn-companion/0.2.3", t: nowS() + afterS, band: "20m", mode: "FT8",
  me: "EN52", dx, snr: -14, snrAge: 30, ntx: 4, init: "me", p: null, shown: false, ok: true, logged: true,
});
type Rec = ReturnType<typeof record>;
async function send(...records: Rec[]) {
  expect((await outcomes.addOutcomes(records, IP)).accepted).toBe(records.length);
}
const remove = async (op: string) => expect((await call("/v0/removal", { body: { call: op } })).status).toBe(200);
const undo = async (op: string) => expect((await call("/v0/removal", { method: "DELETE", body: { call: op } })).status).toBe(200);

/** The owner's export: every page of `path` joined into one list. */
async function all<X extends { id: number }>(path: string): Promise<X[]> {
  const list: X[] = [];
  for (;;) {
    const page = (await (await call(`${path}?after=${list.at(-1)?.id ?? 0}`)).json()) as X[];
    if (page.length === 0) return list;
    list.push(...page);
  }
}

type Hour = { hour: string; commitment: string; hash: string };
async function publicChain() {
  const hours: Hour[] = [];
  for (let after = ""; ; after = hours.at(-1)!.hour) {
    const page = (await (await call(`/v0/fingerprints${after ? `?after=${after}` : ""}`)).json()) as { hours: Hour[]; more: boolean };
    hours.push(...page.hours);
    if (!page.more) return hours;
  }
}
/** What must never change once written: each hour's public line, each hashed row and each committed line. */
let written = new Map<string, string>();
async function nothingRewritten() {
  const now = new Map<string, string>();
  for (const h of await publicChain()) now.set(h.hour, `${h.commitment} ${h.hash}`);
  // chain_withheld: the second row of a call hashed while its copy was set aside.
  for (const t of ["chain_rows", "chain_withheld"].filter((x) => db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(x))) {
    for (const r of db.prepare(`SELECT hour, id, leaf, row FROM ${t}`).all() as { hour: number; id: number; leaf: string; row: string | null }[]) {
      now.set(`${t} ${r.hour} ${r.id}`, r.leaf);
      if (r.row !== null) now.set(`${t} ${r.hour} ${r.id} text`, r.row);
    }
  }
  for (const l of db.prepare("SELECT id, hour, line FROM chain_lines WHERE hour IS NOT NULL").all() as { id: number; hour: number; line: string }[]) now.set(`line ${l.id}`, `${l.hour} ${l.line}`);
  for (const [k, v] of written) if (now.has(k) || !k.endsWith("text")) expect(now.get(k), k).toBe(v);
  written = now;
}
beforeEach(() => void (written = new Map()));

/** Alarms a minute past every hour until `until`, checking after each that nothing written was changed. */
async function alarmsUntil(until: number) {
  for (let t = Math.floor(Date.now() / HOUR) * HOUR + HOUR + MIN; t <= until; t += HOUR) {
    at(t);
    await outcomes.alarm();
    await nothingRewritten();
  }
  at(until);
}
/**
 * The read of the hours from the start to `to`, once they are hashed and every line is committed,
 * checked by the public verifier against the public chain, and graded from the owner's export:
 * throws where the grader refuses it. `figures` leaves out what is random (the operators' numbers,
 * the address markers and the rows' hashes).
 */
async function graded(to = Math.floor(Date.now() / HOUR) * HOUR + HOUR) {
  await alarmsUntil(Math.max(Date.now(), to) + 2 * HOUR + 2 * MIN);
  const read = await outcomes.readOut(S1, to, 1);
  const checked = await verifyRead(read, await publicChain());
  const blind = db.prepare("SELECT hour, blind FROM fingerprints WHERE hour >= ? AND hour < ?").all(S1, to) as { hour: number; blind: string }[];
  const kept = await all<{ id: number; at: number; record: Rec }>("/v0/outcomes");
  const g = gradedCalls({ ...read, owner_only: { blind_salts: Object.fromEntries(blind.map((h) => [hourName(h.hour), h.blind])) } }, {
    doc: PARAMS, outcomes: kept, notes: await all("/v0/scores"),
  });
  const calls = (g.calls as { day: number; p: number; y: number; db: number }[]).map(({ day, p, y, db: snr }) => JSON.stringify([day, p, y, snr])).sort();
  return { read, checked, kept, figures: { calls, attempts: g.attempts, noScore: g.noScore, counted: g.counted } };
}

describe("the grader accepts the read after a removal is undone", { timeout: 60_000 }, () => {
  it("(a) calls stored but not yet hashed when the removal comes", async () => {
    at(T);
    await score("Q0AA");
    await send(record("Q0AA"));
    at(T + 10 * MIN);
    await remove("Q0AA");
    await alarmsUntil(T + 5 * HOUR); // the hour is hashed while the removal is in force
    await undo("Q0AA");
    const { figures, checked } = await graded();
    expect(figures).toMatchObject({ attempts: 1, counted: 1 });
    expect(checked).toMatchObject({ rows: 1, removed: 0 });
  });

  it("(b) a call sent while the removal is in force, its copy made before it", async () => {
    at(T);
    await score("Q0AA");
    const r = record("Q0AA", "Q1DX", 20);
    at(T + MIN);
    await remove("Q0AA");
    at(T + 2 * MIN);
    await send(r);
    await alarmsUntil(T + 5 * HOUR);
    // In force: the call stands, without its copy, and the grader agrees.
    expect(await all("/v0/scores")).toEqual([]);
    await undo("Q0AA");
    const { figures, checked, read } = await graded();
    expect(figures).toMatchObject({ attempts: 1, counted: 1 });
    expect(checked).toMatchObject({ rows: 1, removed: 1 });
    expect(JSON.parse(read.graded.flatMap((h: { rows: string[] }) => h.rows)[0]!).pub.p).toBeGreaterThan(0);
  });

  it("while a removal is in force the read shows a call sent since without its copy, and nothing before it", async () => {
    at(T);
    await score("Q0AA");
    await send(record("Q0AA", "Q1DX", 10));
    const r = record("Q0AA", "Q1DX", 20);
    at(T + MIN);
    await remove("Q0AA");
    at(T + 2 * MIN);
    await send(r);
    const { figures, read, kept } = await graded();
    expect(figures).toEqual({ calls: [], attempts: 0, noScore: 0, counted: 0 });
    expect(kept.map((o) => o.record.t)).toEqual([r.t]);
    const rows = read.graded.flatMap((h: { rows: string[] }) => h.rows.map((s) => JSON.parse(s).pub));
    expect(rows).toMatchObject([{ p: null, version: 1 }]);
    // What is published holds neither the copy's score nor anything of the call set aside but a salted hash.
    expect(JSON.stringify(publishable(read))).not.toMatch(/"p\\*":0/);
  });

  it("two removals, calls and copies before, between and after them", async () => {
    at(T);
    await score("Q0AA");
    await send(record("Q0AA", "Q1DX", 5));
    const between = record("Q0AA", "Q1DX", 40), after = record("Q0AA", "Q1DX", 50);
    at(T + MIN);
    await remove("Q0AA");
    at(T + 2 * MIN);
    await send(between);
    at(T + 3 * MIN);
    await remove("Q0AA");
    at(T + 4 * MIN);
    await send(after);
    await alarmsUntil(T + 4 * HOUR);
    await undo("Q0AA");
    expect((await graded()).figures).toMatchObject({ attempts: 3, counted: 3 });
  });

  it("a second removal, undone, after the first one's 30-day deletion has taken the copy", async () => {
    at(T);
    await score("Q0AA");
    const r = record("Q0AA", "Q1DX", 20);
    at(T + MIN);
    await remove("Q0AA");
    at(T + 2 * MIN);
    await send(r);
    await alarmsUntil(T + 20 * DAY);
    await remove("Q0AA"); // now the call itself
    await alarmsUntil(T + 30 * DAY + 2 * HOUR); // the first removal's rows are deleted, the copy with them
    await undo("Q0AA");
    const { figures, read, kept } = await graded(S1 + DAY);
    expect(kept).toHaveLength(1);
    expect(figures).toMatchObject({ attempts: 0, noScore: 0 });
    expect(read.graded.flatMap((h: { rows: string[] }) => h.rows.map((s) => JSON.parse(s).pub.p))).toEqual([null]);
  });

  it("the same, both removals made before the hour was hashed", async () => {
    at(T);
    await score("Q0AA");
    const r = record("Q0AA", "Q1DX", 20);
    at(T + MIN);
    await remove("Q0AA");
    at(T + 2 * MIN);
    await send(r);
    at(T + 20 * MIN);
    await remove("Q0AA");
    // The first request alone is 30 days old at this alarm, the second not yet.
    await alarmsUntil(T + 4 * HOUR);
    db.prepare("UPDATE set_aside SET at = at + ? WHERE at > ?").all(20 * DAY, T + 10 * MIN);
    await alarmsUntil(T + 31 * DAY);
    await undo("Q0AA");
    const { kept, read } = await graded(S1 + DAY);
    expect(kept).toHaveLength(1);
    expect(read.graded.flatMap((h: { rows: string[] }) => h.rows.map((s) => JSON.parse(s).pub.p))).toEqual([null]);
  });

  it("a record sent again during the removal, and one sent again after the undo", async () => {
    at(T);
    await score("Q0AA");
    const [a, b] = [record("Q0AA", "Q1DX", 10), record("Q0AA", "Q1DX", 20)];
    await send(a, b);
    at(T + 5 * MIN);
    await remove("Q0AA");
    await alarmsUntil(T + 4 * HOUR);
    await outcomes.addOutcomes([a], IP); // a new upload, in a later hour, its copy set aside
    await alarmsUntil(T + 8 * HOUR);
    await undo("Q0AA");
    await outcomes.addOutcomes([a, b], IP); // held already: nothing changes
    const { figures, kept } = await graded();
    expect(kept).toHaveLength(2);
    expect(figures).toMatchObject({ attempts: 2, counted: 2 });
  });

  it("a removal given and undone in two forms of the callsign", async () => {
    at(T);
    await score("Q0AA/P");
    await send(record("Q0AA/P", "Q1DX", 10));
    const late = record("VE3/Q0AA", "Q1DX", 20);
    at(T + MIN);
    await remove("Q0AA/P");
    at(T + 2 * MIN);
    await send(late);
    await alarmsUntil(T + 4 * HOUR);
    await undo("VE3/Q0AA");
    expect((await graded()).figures).toMatchObject({ attempts: 2, counted: 2 });
  });

  it("a removal undone before the hour is hashed, and one made and undone within an hour after it, leave no line", async () => {
    at(T);
    await score("Q0AA");
    await send(record("Q0AA"));
    at(T + 5 * MIN);
    await remove("Q0AA");
    at(T + 10 * MIN);
    await undo("Q0AA");
    await alarmsUntil(T + 4 * HOUR);
    await remove("Q0AA");
    at(T + 4 * HOUR + 5 * MIN);
    await undo("Q0AA");
    const { figures, read } = await graded();
    expect(figures).toMatchObject({ attempts: 1, counted: 1 });
    expect([...read.graded, ...read.after].flatMap((h: { lines: string[] }) => h.lines)).toEqual([]);
  });

  it("a removal across the version's start, a call after it on a copy of before it", async () => {
    at(S1 - 90_000);
    await score("Q0AA"); // version 0's copy
    const r = record("Q0AA", "Q1DX", 100); // made after the start
    at(S1 - 60_000);
    await remove("Q0AA");
    at(S1 + 30 * MIN);
    await send(r);
    await alarmsUntil(S1 + 4 * HOUR);
    await undo("Q0AA");
    const { figures, read } = await graded();
    expect(figures).toMatchObject({ attempts: 0, noScore: 0 });
    // Version 0's by its copy, so held back from version 1's read.
    expect(read.graded.flatMap((h: { others: { version: number }[] }) => h.others.map((o) => o.version))).toEqual([0]);
  });

  it("an undo after the read's last hour", async () => {
    at(T);
    await score("Q0AA");
    await send(record("Q0AA"));
    const r = record("Q0AA", "Q1DX", 40);
    at(T + MIN);
    await remove("Q0AA");
    at(T + 2 * MIN);
    await send(r);
    const to = S1 + DAY;
    await alarmsUntil(to + 5 * HOUR);
    await undo("Q0AA");
    await alarmsUntil(to + 8 * HOUR);
    expect((await graded(to)).figures).toMatchObject({ attempts: 2, counted: 2 });
  });

  it("a call that arrives past LATE_MS during a removal has no copy, undone or not", async () => {
    at(T);
    await score("Q0AA");
    await send(record("Q0AA", "Q1DX", 10)); // keeps the copy
    const r = record("Q0AA", "Q1DX", 20);
    at(T + MIN);
    await remove("Q0AA");
    await alarmsUntil(T + 3 * DAY);
    await send(r);
    await alarmsUntil(T + 3 * DAY + 3 * HOUR);
    await undo("Q0AA");
    expect((await graded()).figures).toMatchObject({ attempts: 1, counted: 1 });
  });

  it("alarms missed during the removal: several hours hashed at once", async () => {
    at(T);
    await score("Q0AA");
    await send(record("Q0AA"));
    const r = record("Q0AA", "Q1DX", 40);
    at(T + MIN);
    await remove("Q0AA");
    at(T + HOUR);
    await send(r);
    at(T + 7 * HOUR);
    await outcomes.alarm();
    await nothingRewritten();
    await undo("Q0AA");
    expect((await graded()).figures).toMatchObject({ attempts: 2, counted: 2 });
  });
});

describe("what a removal leaves behind", { timeout: 60_000 }, () => {
  it("30 days on, no text of any row hashed of the call or its copy, nor the operator's number", async () => {
    at(T);
    await score("Q0AA");
    await send(record("Q0AA"));
    const r = record("Q0AA", "Q1DX", 40);
    at(T + MIN);
    await remove("Q0AA");
    at(T + 2 * MIN);
    await send(r);
    at(T + 3 * MIN);
    await remove("Q0AA");
    await alarmsUntil(T + 31 * DAY);
    for (const t of ["chain_rows", "chain_withheld"]) expect(db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE row IS NOT NULL`).get(), t).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM chain_operators").get()).toEqual({ n: 0 });
    expect((await graded(S1 + DAY)).figures.attempts).toBe(0);
  });

  it("the row with a copy loses its text once the copy is deleted, though the call stands, or once the call is sent again into a later hour", async () => {
    const texts = () => (db.prepare("SELECT hour, row IS NOT NULL AS text FROM chain_withheld ORDER BY hour").all() as { hour: number; text: number }[]).map((r) => r.text);
    at(T);
    await score("Q0AA");
    const r = record("Q0AA", "Q1DX", 20);
    at(T + MIN);
    await remove("Q0AA");
    at(T + 2 * MIN);
    await send(r);
    await alarmsUntil(T + 3 * HOUR);
    expect(texts()).toEqual([1]);
    await remove("Q0AA");
    at(T + 3 * HOUR + MIN);
    await outcomes.addOutcomes([r], IP); // sent again: the call stands in this hour now
    await alarmsUntil(T + 6 * HOUR);
    expect(texts()).toEqual([0, 1]);
    await alarmsUntil(T + 31 * DAY);
    expect(texts()).toEqual([0, 0]);
    expect((await all<{ id: number; record: Rec }>("/v0/outcomes")).map((o) => o.record.t)).toEqual([r.t]);
  });

  it("a read asked for before a removal or undo of its rows is committed is refused, not given unverifiable", async () => {
    at(T);
    await score("Q0AA");
    await send(record("Q0AA"));
    await alarmsUntil(T + 4 * HOUR);
    const to = S1 + 11 * HOUR;
    await remove("Q0AA");
    await expect(outcomes.readOut(S1, to, 1)).rejects.toThrow(/next alarm/);
    await alarmsUntil(T + 5 * HOUR);
    expect(await verifyRead(await outcomes.readOut(S1, to, 1), await publicChain())).toMatchObject({ rows: 0, removed: 1 });
  });

  it("hours hashed before this code: a call skipped then stays out, and nothing hashed changes at the undo", async () => {
    at(T);
    await score("Q0AA");
    await send(record("Q0AA"));
    at(T + MIN);
    await remove("Q0AA");
    await alarmsUntil(T + 4 * HOUR);
    // As the code before left it: no row of the call, no line about it.
    for (const t of ["chain_rows", "chain_lines"]) db.prepare(`DELETE FROM ${t}`).all();
    written = new Map();
    await undo("Q0AA");
    await alarmsUntil(T + 8 * HOUR);
    expect(db.prepare("SELECT COUNT(*) AS n FROM chain_rows").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM chain_lines").get()).toEqual({ n: 0 });
  });
});

function rng(seed: number) {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

describe("a made-up day of calls, removals, undos and records sent again", { timeout: 120_000 }, () => {
  const OPS = ["Q0AA", "Q0BB", "Q1CC"];
  /** What happens, drawn once from the seed: steps of up to 40 minutes, over about a day. */
  function story(seed: number) {
    const rnd = rng(seed), pick = <X>(xs: X[]) => xs[Math.floor(rnd() * xs.length)]!;
    return Array.from({ length: 70 }, () => ({ wait: Math.floor(rnd() * 40 * MIN), what: rnd(), op: pick(OPS), dx: pick(["Q1DX", "Q1EU", "Q1JA"]), delay: rnd(), again: rnd() }));
  }
  /** Plays it, with its removals and undos or without. A call may be sent hours after it is made. */
  async function play(seed: number, removals: boolean, undoAll: boolean) {
    await fresh();
    written = new Map();
    at(S1 - HOUR + MIN);
    await outcomes.alarm();
    await alarmsUntil(S1 + HOUR);
    const made: Rec[] = [];
    let due: { at: number; r: Rec }[] = [];
    const aside = new Set<string>();
    /** On to `ms`, sending what is due on the way. */
    const go = async (ms: number) => {
      for (const d of due.filter((x) => x.at <= ms).sort((a, b) => a.at - b.at)) {
        await alarmsUntil(d.at);
        await send(d.r);
      }
      due = due.filter((x) => x.at > ms);
      await alarmsUntil(ms);
    };
    for (const s of story(seed)) {
      await go(Date.now() + 1000 + s.wait);
      if (s.what < 0.55) {
        await score(s.op, ["Q1DX", "Q1EU"]);
        const r = record(s.op, s.dx, Math.floor(s.again * 170));
        made.push(r);
        due.push({ at: Date.now() + Math.floor(s.delay ** 2 * 6 * HOUR) + 1, r });
      } else if (s.what < 0.75) {
        if (removals) { await remove(s.op); aside.add(s.op); }
      } else if (s.what < 0.9) {
        if (removals) { await undo(s.op); aside.delete(s.op); }
      } else {
        const sent = made.filter((r) => !due.some((d) => d.r === r));
        if (sent.length) await outcomes.addOutcomes([sent[Math.floor(s.again * sent.length)]!], IP);
      }
    }
    await go(Date.now() + 7 * HOUR);
    if (undoAll) for (const op of aside) await undo(op);
    return graded();
  }

  it("gives, with no removal, every chain line, read and export byte for byte as the code before did", async () => {
    let n = 0;
    const random = vi.spyOn(crypto, "getRandomValues").mockImplementation((to) => {
      const bytes = to as unknown as Uint8Array;
      for (let i = 0; i < bytes.length; i++) bytes[i] = (n = (n * 31 + 7) % 251);
      return to;
    });
    try {
      const { read, kept } = await play(1, false, false);
      const given = { read, kept, scores: await all("/v0/scores"), chain: await publicChain(), stats: await (await call("/v0/stats")).json() };
      // The figure is from 4977c8e, before a call set aside was hashed at all.
      expect(await sha256(JSON.stringify(given))).toBe("3b4150ac68cc7f72a99e1d0aac72f8b56c897a887b67514be638052dc99f4b31");
    } finally {
      random.mockRestore();
    }
  });

  for (const seed of [1, 2, 3, 4]) {
    it(`gives, every removal undone, the figures of the same day without one (seed ${seed})`, async () => {
      const without = await play(seed, false, true);
      const undone = await play(seed, true, true);
      expect(without.figures.attempts).toBeGreaterThan(8);
      expect(undone.figures).toEqual(without.figures);
      expect(undone.kept).toHaveLength(without.kept.length);
    });
    it(`is graded with the removals left in force too (seed ${seed})`, async () => {
      const { figures, kept } = await play(seed, true, false);
      expect(figures.counted).toBeLessThanOrEqual(kept.length);
    });
  }
});

describe("the read's midnight and a removal undone since", { timeout: 240_000 }, () => {
  /** 150 operators with 20 calls each: 3,000 from 150, the size, and not without any one of them. */
  async function size() {
    at(S1 + 5 * HOUR);
    for (let i = 0; i < 150; i++) {
      const op = `Q0${String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26))}`;
      await score(op);
      await outcomes.addOutcomes(Array.from({ length: 20 }, (_, k) => record(op, "Q1DX", 5 + k)), `198.51.100.${i + 1}`);
    }
  }
  const listed = async () => ((await (await call("/v0/versions")).json()) as { versions: { read: string | null }[] });
  async function grade() {
    const read = await (await call("/v0/versions/read", { body: { version: 1 } })).json();
    await verifyRead(publishable(read), await publicChain());
    return gradeVersion(read, {
      doc: PARAMS, versions: await listed(), outcomes: await all("/v0/outcomes"), notes: await all("/v0/scores"), resamples: 20, workers: 0,
    });
  }

  it("grades a read after an operator's calls were set aside before they were hashed, and undone before the midnight", async () => {
    await size();
    await remove("Q0AA");
    await alarmsUntil(S1 + 2 * DAY);
    await undo("Q0AA");
    await alarmsUntil(S1 + 14 * DAY + 2 * HOUR + 2 * MIN);
    expect((await listed()).versions[0]!.read).toBe(hourName(S1 + 14 * DAY));
    expect(await grade()).toMatchObject({ counted: 3000, operators: 150 });
  });

  // The rows agree; what refuses it is decision 151's guard that no one chooses when counting
  // stops, which such an undo gets round. Whether to grade it is the owner's to decide.
  it("refuses, as before, a read put off a day by a removal in force at the midnight before and undone since", async () => {
    await size();
    const midnight = S1 + 14 * DAY;
    at(S1 + 13 * DAY);
    for (let i = 0; i < 14; i++) await outcomes.alarm();
    await remove("Q0AA");
    await alarmsUntil(midnight + 5 * HOUR);
    expect((await listed()).versions[0]!.read).toBeNull(); // 149 operators by the server's count
    await undo("Q0AA");
    await alarmsUntil(midnight + DAY + 2 * HOUR + 2 * MIN);
    expect((await listed()).versions[0]!.read).toBe(hourName(midnight + DAY));
    await expect(grade()).rejects.toThrow(/already met at the midnight before its read/);
  });
});
