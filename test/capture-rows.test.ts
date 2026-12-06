// The capture rows against a real SQLite (node:sqlite), shaped like a Durable Object's.

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { BandStore, captureRows, gunzipSpots } from "../src/band-store";
import type { Spot } from "../src/spot";

/** ctx.storage.sql over one database, noting each query and how many rows of data it returned. */
function sqlOver(db: DatabaseSync) {
  const log: { query: string; dataRows: number }[] = [];
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const args = bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b)) as never[];
      const rows = db.prepare(query).all(...args) as Record<string, unknown>[];
      log.push({ query, dataRows: rows.filter((r) => r.data !== undefined).length });
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  return { sql: sql as unknown as SqlStorage, log };
}

let now: number;
let db: DatabaseSync;
let sq = 0;

const spot = (senderCall: string, receiverCall: string): Spot => ({
  sq: ++sq, freqHz: 14074000, band: "20m", mode: "FT8", snrDb: -10, rxTime: Math.floor(now / 1000),
  senderCall, senderGrid: "FN42", senderDxcc: 291, receiverCall, receiverGrid: "PM95", receiverDxcc: 339,
});

let archived: { at: number; data: Uint8Array }[];
const store = (sql: SqlStorage, maxBytes = 1e9) =>
  new BandStore({
    now: () => now, rows: captureRows(sql), maxBytes, maxRowSpots: 50, onEvent: () => {},
    archive: async (at, data) => void archived.push({ at, data }),
  });

const realTotal = () => (db.prepare("SELECT COALESCE(SUM(LENGTH(data)), 0) AS n FROM capture").get() as { n: number }).n;

beforeEach(() => {
  now = 1_800_000_000_000;
  db = new DatabaseSync(":memory:");
  archived = [];
});

describe("reload after a restart", () => {
  it("reads one row at a time and ends with the same store", async () => {
    const before = store(sqlOver(db).sql);
    // 20 minutes of batches, each split across rows; every spot in a minute shares one rxTime.
    for (let m = 0; m < 20; m++) {
      await before.add(Array.from({ length: 120 }, (_, i) => spot(`K${m}AB`, `R${i % 7}X`)));
      now += 60_000;
    }
    const rowCount = (db.prepare("SELECT COUNT(*) AS n FROM capture").get() as { n: number }).n;
    expect(rowCount).toBe(60);

    const { sql, log } = sqlOver(db);
    const after = store(sql);
    await after.load();

    expect(Math.max(...log.map((q) => q.dataRows))).toBeLessThanOrEqual(1);
    expect(after.stats().hotSpots).toBe(before.stats().hotSpots);
    expect(after.stats().hotOldest).toBe(before.stats().hotOldest);
    for (const call of ["K0AB", "K7AB", "K19AB", "R3X"]) expect(after.heard(call, 30)).toEqual(before.heard(call, 30));
  });
});

describe("the capture's rows", () => {
  it("never writes over a row: a batch on a taken millisecond goes to the next free one", async () => {
    const s = store(sqlOver(db).sql);
    // 120 spots split into rows at now, now+1, now+2; the next two batches land on taken milliseconds.
    await s.add(Array.from({ length: 120 }, (_, i) => spot("K1ABC", `R${i}X`)));
    await s.add([spot("K2ABC", "JA1ZZZ")]);
    now += 1;
    await s.add([spot("K3ABC", "JA1ZZZ")]);
    const rows = db.prepare("SELECT at, spots, data FROM capture ORDER BY at").all() as { at: number; spots: number; data: Uint8Array }[];
    const start = rows[0]!.at;
    expect(rows.map((r) => [r.at - start, r.spots])).toEqual([[0, 50], [1, 50], [2, 20], [3, 1], [4, 1]]);
    const calls = (await Promise.all(rows.map((r) => gunzipSpots(r.data)))).flat().map((x) => x.senderCall);
    expect(calls.filter((c) => c === "K1ABC")).toHaveLength(120);
    expect(calls.slice(-2)).toEqual(["K2ABC", "K3ABC"]);
    // The archive is keyed the same way, so it loses nothing either.
    expect(archived.map((a) => a.at)).toEqual(rows.map((r) => r.at));
  });

  it("keeps its size exact through inserts, taken milliseconds, the size cap and old rows", async () => {
    const s = store(sqlOver(db).sql);
    await s.add([spot("K1ABC", "JA1ZZZ")]);
    const one = realTotal();
    await s.add([spot("K1ABC", "JA1ZZZ"), spot("K1ABC", "DL1XYZ")]);
    expect(s.stats().captureBytes).toBe(realTotal());

    const capped = store(sqlOver(db).sql, one * 4);
    expect(capped.stats().captureBytes).toBe(realTotal());
    for (let i = 0; i < 8; i++) {
      now += 60_000;
      await capped.add([spot("K1ABC", "JA1ZZZ")]);
      expect(capped.stats().captureBytes).toBe(realTotal());
      expect(realTotal()).toBeLessThanOrEqual(one * 4);
    }
    now += 8 * 24 * 3600_000;
    await capped.add([spot("K1ABC", "JA1ZZZ")]);
    expect(capped.stats().captureBytes).toBe(realTotal());
    expect(store(sqlOver(db).sql).stats().captureBytes).toBe(realTotal());
  });
});
