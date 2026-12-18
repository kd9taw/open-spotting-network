// The owner's copy of a callsign's records (GET /v0/export) is sent in pages (the owner's call of
// 2026-12-18): the contact records, the score copies and the past calls have no bound on their
// number, so the copy names, for each, the request that gives it a page at a time;
// GET /v0/export/outcomes, /v0/export/scores and /v0/export/past-calls each give rows until about
// EXPORT_ROWS_CHARS characters (always at least one row), with `next`, the request for the next
// page, or null after the last. The objects run here on node:sqlite in place of their Durable
// Object storage, the bucket on a Map.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Heard } = await import("../src/heard-object");
const { Outcomes } = await import("../src/outcomes");
const { EXPORT_ROWS_CHARS } = await import("../src/export-page");
const { default: worker } = await import("../src/index");

// Node has no crypto.subtle.timingSafeEqual; the Workers runtime does.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const START = Date.UTC(2026, 11, 12, 10, 0, 30);
let hdb: DatabaseSync;
let odb: DatabaseSync;
let env: Record<string, unknown>;

const sqlOn = (d: DatabaseSync) => ({
  exec(query: string, ...bindings: unknown[]) {
    const rows = d.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
    return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
  },
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  hdb = new DatabaseSync(":memory:");
  odb = new DatabaseSync(":memory:");
  const objects = new Map<string, Uint8Array>();
  const bucket = {
    put: async (key: string, data: Uint8Array) => void objects.set(key, new Uint8Array(data)),
    get: async () => null,
    list: async () => ({ objects: [], truncated: false, cursor: undefined }),
    delete: async () => {},
  };
  env = { HEARD_ON: "on", ARCHIVE: bucket, QUERY_TOKEN: "owner-token" };
  const outcomes = new Outcomes({ storage: { sql: sqlOn(odb), transactionSync: <T>(f: () => T) => f(), getAlarm: async () => null, setAlarm: async () => {} }, blockConcurrencyWhile: (f: () => Promise<void>) => f() } as never, env as never);
  let alarmAt: number | null = null;
  const heard = new Heard({
    storage: { sql: sqlOn(hdb), transactionSync: <T>(f: () => T) => f(), getAlarm: async () => alarmAt, setAlarm: async (t: number) => void (alarmAt = t), deleteAlarm: async () => void (alarmAt = null) },
    blockConcurrencyWhile: (f: () => Promise<void>) => f(),
  } as never, env as never);
  // One object plays both of the Heard class's instances, "heard" (live) and "history".
  env.OUTCOMES = { getByName: () => outcomes };
  env.HEARD = { getByName: () => heard };
});
afterEach(() => vi.useRealTimers());

const get = (path: string, token: string | null = "owner-token", method = "GET") =>
  worker.fetch(new Request(`https://api.example${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {} }), env as never);
const json = async (r: Response) => {
  expect(r.status).toBe(200);
  return r.json() as Promise<any>;
};

/** A contact record of `call` padded to about `size` characters, stored as the intake stores it. */
function outcome(call: string, size = 200): number {
  const record = { v: 1, kind: "call", call, t: Math.floor(Date.now() / 1000), band: "20m", mode: "FT8", pad: "x".repeat(Math.max(0, size - 100)), n: Math.random() };
  return (odb.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, ?, ?) RETURNING id").get(Date.now(), "m1", JSON.stringify(record)) as { id: number }).id;
}
/** A score copy of `call` padded to about `size` characters: an opaque note to the copy. */
function score(call: string, size = 200): number {
  const note = { call, band: "20m", mode: "FT8", scores: [], pad: "x".repeat(Math.max(0, size - 80)) };
  return (odb.prepare("INSERT INTO score_rows (at, note) VALUES (?, ?) RETURNING id").get(Date.now(), JSON.stringify(note)) as { id: number }).id;
}
let days = 0;
/** One worked-out day of `call`'s past calls (held under its base callsign, as the object holds them), `n` of them of about `size` characters each. */
function pastDay(call: string, n = 2, size = 200): string[] {
  const day = `2026-11-${String(++days).padStart(2, "0")}`;
  const lines = Array.from({ length: n }, (_, i) => JSON.stringify({ v: 1, kind: "call", call, day, i, hist: true, pad: "x".repeat(Math.max(0, size - 80)) }));
  hdb.prepare("INSERT INTO past_calls (sent, day, call, rules, at, n, ok, why, lines) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").all("owner1", day, call.split("/")[0]!, "r", Date.now(), n, 0, null, lines.join("\n"));
  return lines;
}

const KINDS = [
  { path: "outcomes", key: "outcomes", add: (call: string, size?: number) => outcome(call, size), id: (r: any) => r.id },
  { path: "scores", key: "scores", add: (call: string, size?: number) => score(call, size), id: (r: any) => r.id },
  { path: "past-calls", key: "pastCalls", add: (call: string, size?: number) => JSON.parse(pastDay(call, 1, size)[0]!).day, id: (r: any) => r.day },
] as const;

/** Every row of `kind` for `call` in the copy's pages, following `next`, with each page's rows and text length. */
async function allPages(kind: (typeof KINDS)[number], call: string) {
  const rows: any[] = [];
  const pages: { rows: number; chars: number }[] = [];
  let path: string | null = `/v0/export/${kind.path}?call=${encodeURIComponent(call)}`;
  while (path) {
    const r = await get(path);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/json");
    const text = await r.text();
    const page = JSON.parse(text);
    expect(Object.keys(page).sort()).toEqual([kind.key, "next"].sort());
    rows.push(...page[kind.key]);
    pages.push({ rows: page[kind.key].length, chars: text.length });
    path = page.next;
    expect(pages.length).toBeLessThan(100);
  }
  return { rows, pages };
}

describe("promise 1: rows totalling more than a page come across pages, each exactly once and no other callsign's", () => {
  it.each(KINDS)("$path", async (kind) => {
    expect(EXPORT_ROWS_CHARS).toBe(4_000_000);
    const mine: unknown[] = [];
    // About 9.1 million characters of the callsign's rows, more than two pages' worth, with
    // small ones and another station's between, and some under a form with a suffix.
    for (let i = 0; i < 7; i++) {
      mine.push(kind.add("Q0TEST", 1_300_000));
      mine.push(kind.add(i % 2 ? "Q0TEST/P" : "Q0TEST"));
      kind.add("W9XYZ", 1_300_000);
    }
    for (const given of ["Q0TEST", "Q0TEST/P"]) {
      const { rows, pages } = await allPages(kind, given);
      expect(rows.map(kind.id)).toEqual(mine);
      expect(rows.every((r) => /^Q0TEST(\/P)?$/.test((r.record ?? r.note ?? r).call))).toBe(true);
      expect(pages.length).toBeGreaterThanOrEqual(3);
    }
  });

  it("each row comes in the shape the one-reply copy gave it", async () => {
    const o = outcome("Q0TEST");
    const s = score("Q0TEST");
    const lines = pastDay("Q0TEST", 2);
    // A day not worked out is held with no calls: it adds nothing to a page.
    hdb.prepare("INSERT INTO past_calls (sent, day, call, rules, at, n, ok, why, lines) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").all("owner1", "2026-10-01", "Q0TEST", "r", Date.now(), 0, 0, "too large", "");
    const out = await json(await get("/v0/export/outcomes?call=Q0TEST"));
    expect(out).toEqual({ outcomes: [{ id: o, at: START, from: "m1", record: expect.objectContaining({ call: "Q0TEST", kind: "call" }) }], next: null });
    const sc = await json(await get("/v0/export/scores?call=Q0TEST"));
    expect(sc).toEqual({ scores: [{ id: s, at: START, note: expect.objectContaining({ call: "Q0TEST", scores: [] }) }], next: null });
    const pc = await json(await get("/v0/export/past-calls?call=Q0TEST"));
    expect(pc).toEqual({ pastCalls: lines.map((l) => JSON.parse(l)), next: null });
  });
});

describe("promise 2: no page goes past the budget, but for one row larger than it, which comes alone", () => {
  it.each(KINDS)("$path", async (kind) => {
    for (let i = 0; i < 6; i++) kind.add("Q0TEST", 900_000);
    kind.add("Q0TEST", EXPORT_ROWS_CHARS + 500_000);
    for (let i = 0; i < 3; i++) kind.add("Q0TEST", 900_000);
    const { rows, pages } = await allPages(kind, "Q0TEST");
    expect(rows).toHaveLength(10);
    const pageOverhead = 1000;
    for (const p of pages) {
      if (p.rows > 1) expect(p.chars).toBeLessThanOrEqual(EXPORT_ROWS_CHARS + pageOverhead);
    }
    // Four rows fit a page; the big one goes alone; then the rest.
    expect(pages.map((p) => p.rows)).toEqual([4, 2, 1, 3]);
  });
});

describe("promise 3: GET /v0/export keeps the small parts in the reply and names where the rest is read", () => {
  it("stations, decodes and history as before; outcomes, scores and past calls as counts and requests", async () => {
    outcome("Q0TEST");
    outcome("Q0TEST/P");
    outcome("W9XYZ");
    score("Q0TEST");
    pastDay("Q0TEST", 3);
    pastDay("W9XYZ", 2);
    odb.prepare("INSERT INTO station_rows (at, record) VALUES (?, ?)").all(Date.now(), JSON.stringify({ v: 1, call: "Q0TEST", powerW: 100, antenna: null, grid: "EN52" }));
    for (const given of ["Q0TEST", "Q0TEST/P"]) {
      const q = encodeURIComponent(given);
      const copy = await json(await get(`/v0/export?call=${q}`));
      expect(copy).toEqual({
        call: given,
        outcomes: { rows: 2, read: `/v0/export/outcomes?call=${q}` },
        stations: [{ at: START, record: { v: 1, call: "Q0TEST", powerW: 100, antenna: null, grid: "EN52" } }],
        scores: { rows: 1, read: `/v0/export/scores?call=${q}` },
        pastCalls: { calls: 3, read: `/v0/export/past-calls?call=${q}` },
        // The live files are indexed by the alarm, not run here (test/export-decodes.test.ts).
        decodes: { files: 0, caughtUp: expect.any(Boolean), read: `/v0/export/decodes?call=${q}` },
        history: [],
      });
    }
  });
});

describe("promise 4: the page routes are the owner's only, GET only, and check what they are given", () => {
  it.each(KINDS)("$path", async (kind) => {
    const path = `/v0/export/${kind.path}?call=Q0TEST`;
    expect((await get(path, null)).status).toBe(401);
    expect((await get(path, "wrong")).status).toBe(401);
    expect((await get(path, "owner-token", "POST")).status).toBe(405);
    expect((await get(`/v0/export/${kind.path}?call=%25`)).status).toBe(400);
    expect((await get(`/v0/export/${kind.path}`)).status).toBe(400);
    expect((await get(`${path}&after=nonsense`)).status).toBe(400);
    // A page after the last row is empty, and the end.
    expect(await json(await get(`${path}&after=999999`))).toEqual({ [kind.key]: [], next: null });
  });
});

describe("promise 5: a removed callsign's copy is empty", () => {
  it("after POST /v0/removal, no page holds its rows and the counts are 0; another callsign's stay", async () => {
    for (const kind of KINDS) {
      kind.add("Q0TEST");
      kind.add("Q0TEST/P");
      kind.add("W9XYZ");
    }
    const r = await worker.fetch(new Request("https://api.example/v0/removal", { method: "POST", headers: { authorization: "Bearer owner-token" }, body: JSON.stringify({ call: "Q0TEST" }) }), env as never);
    expect(r.status).toBe(200);
    for (const kind of KINDS) {
      expect(await json(await get(`/v0/export/${kind.path}?call=Q0TEST`))).toEqual({ [kind.key]: [], next: null });
      expect((await allPages(kind, "W9XYZ")).rows).toHaveLength(1);
    }
    const copy = await json(await get("/v0/export?call=Q0TEST"));
    expect([copy.outcomes.rows, copy.scores.rows, copy.pastCalls.calls]).toEqual([0, 0, 0]);
  });
});
