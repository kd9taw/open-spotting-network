// GET /v0/storage, the owner's only: each SQLite-backed object's true size on disk (what
// Cloudflare's 10 GB per-object limit counts) and its rows per table. Through the route,
// against a real SQLite standing in for each object's storage.

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Outcomes } = await import("../src/outcomes");
const { Heard } = await import("../src/heard-object");
const { PUBLIC } = await import("../src/intake");
const { default: worker } = await import("../src/index");

// Node has no crypto.subtle.timingSafeEqual; the Workers runtime does.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const TOKEN = "owner-token";
let db: DatabaseSync;
let env: Env;
/** Every statement the objects ran, in order. */
let ran: string[];

/** A stand-in for ctx.storage: sql.exec on node:sqlite, and databaseSize as the runtime gives it (pages times page size). */
const storage = (d: DatabaseSync) => ({
  sql: {
    exec(query: string, ...bindings: unknown[]) {
      ran.push(query);
      const rows = d.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
    get databaseSize() {
      const pages = (d.prepare("PRAGMA page_count").get() as { page_count: number }).page_count;
      const size = (d.prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
      return pages * size;
    },
  },
  transactionSync: <T>(f: () => T) => f(),
  getAlarm: async () => null,
  setAlarm: async () => {},
  deleteAlarm: async () => {},
});

beforeEach(async () => {
  ran = [];
  db = new DatabaseSync(":memory:");
  const bucket = { put: async () => {}, delete: async () => {}, list: async () => ({ objects: [], truncated: false }) };
  const outcomes = new Outcomes({ storage: storage(db), blockConcurrencyWhile: (f: () => Promise<void>) => f() } as never, { ARCHIVE: bucket } as never);
  env = { HEARD_ON: "on", ARCHIVE: bucket, OUTCOMES: { getByName: () => outcomes }, QUERY_TOKEN: TOKEN } as unknown as Env;
  const heardOf = new Map(["heard", "history"].map((name) => [name, new Heard({ storage: storage(new DatabaseSync(":memory:")), blockConcurrencyWhile: (f: () => Promise<void>) => f() } as never, env as never)]));
  (env as unknown as { HEARD: unknown }).HEARD = { getByName: (name: string) => heardOf.get(name) };
  // The Outcomes constructor's first sweep runs after an await: let it finish before counting statements.
  await new Promise((r) => setTimeout(r, 0));
  ran = [];
});

const get = (headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }, method = "GET") =>
  worker.fetch(new Request("https://api.example/v0/storage", { method, headers }), env);
const read = async () => {
  const r = await get();
  expect(r.status).toBe(200);
  return (await r.json()) as Record<string, { databaseBytes: number; rows: Record<string, number> }>;
};
/** `n` stored score copies of about `chars` characters each, put straight into the Outcomes table. */
const write = (n: number, chars = 10_000) => {
  for (let i = 0; i < n; i++) db.prepare("INSERT INTO score_rows (at, note) VALUES (?, ?)").all(Date.now(), JSON.stringify({ pad: "x".repeat(chars) }));
};

describe("GET /v0/storage, the owner's", () => {
  it("without the owner's token it answers 401 and gives no size", async () => {
    write(5);
    for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: TOKEN }] as Record<string, string>[]) {
      const r = await get(headers);
      expect(r.status).toBe(401);
      const body = await r.text();
      expect(body).not.toMatch(/databaseBytes|rows|\d{4,}/);
    }
    // Nothing was read from any object for a refused request.
    expect(ran).toEqual([]);
  });

  it("is GET only, carries no CORS header and is not a public route", async () => {
    expect((await get(undefined, "POST")).status).toBe(405);
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
    expect(PUBLIC["/v0/storage"]).toBeUndefined();
  });

  it("gives the Outcomes object's database size in bytes, which grows as rows are written", async () => {
    write(20);
    const before = (await read()).outcomes!.databaseBytes;
    expect(Number.isInteger(before)).toBe(true);
    expect(before).toBeGreaterThan(20 * 10_000);
    write(50);
    const after = (await read()).outcomes!.databaseBytes;
    expect(after).toBeGreaterThan(before + 40 * 10_000);
  });

  it("gives the rows held in each Outcomes table", async () => {
    write(3);
    db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, ?, ?)").all(1, "s", '{"t":1}');
    const { rows } = (await read()).outcomes!;
    expect(rows.score_rows).toBe(3);
    expect(rows.outcome_rows).toBe(1);
    expect(rows.station_rows).toBe(0);
    // Every table the object made is counted, and none of SQLite's own.
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((t) => t.name);
    expect(Object.keys(rows).sort()).toEqual(tables.sort());
  });

  it("gives the same for both of the Heard object's names", async () => {
    const got = await read();
    for (const name of ["heard", "history"]) {
      expect(got[name]!.databaseBytes).toBeGreaterThan(0);
      expect(got[name]!.rows.pending).toBe(0);
    }
  });

  it("reads no stored row beyond one COUNT(*) per table, plus the list of tables", async () => {
    write(5);
    ran = [];
    await read();
    expect(ran.length).toBeGreaterThan(3);
    const list = "SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) != 'sqlite_' AND substr(name, 1, 4) != '_cf_'";
    for (const q of ran) if (q !== list) expect(q).toMatch(/^SELECT COUNT\(\*\) AS n FROM "\w+"$/);
    expect(ran.filter((q) => q === list)).toHaveLength(3);
  });
});
