import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BandStore, gunzipSpots, type CaptureRows } from "../src/band-store";
import { base } from "../src/gate0";
import { cell, hearsYou, summarise } from "../src/live-score";
import type { Spot } from "../src/spot";

class FakeRows implements CaptureRows {
  rows: { at: number; spots: number; data: Uint8Array }[] = [];
  insert(at: number, spots: number, data: Uint8Array) {
    while (this.rows.some((r) => r.at === at)) at++;
    this.rows.push({ at, spots, data });
    return at;
  }
  oldest() {
    const r = this.rows[0];
    return r && { at: r.at, bytes: r.data.length };
  }
  delete(at: number) {
    this.rows = this.rows.filter((r) => r.at !== at);
  }
  totalBytes() {
    return this.rows.reduce((n, r) => n + r.data.length, 0);
  }
  after(at: number) {
    return this.rows.find((r) => r.at > at);
  }
}

let now: number;
let rows: FakeRows;
let events: string[];
let sq = 0;

const spot = (senderCall: string, receiverCall: string, agoS = 0, extra: Partial<Spot> = {}): Spot => ({
  sq: ++sq, freqHz: 14074000, band: "20m", mode: "FT8", snrDb: -10, rxTime: Math.floor(now / 1000) - agoS,
  senderCall, senderGrid: "FN42", senderDxcc: 291, receiverCall, receiverGrid: "PM95", receiverDxcc: 339, ...extra,
});

const make = (maxBytes = 1e9, extra: { maxHotSpots?: number; maxRowSpots?: number; maxNames?: number } = {}) =>
  new BandStore({ now: () => now, rows, maxBytes, onEvent: (kind) => void events.push(kind), ...extra });

beforeEach(() => {
  now = 1_800_000_000_000;
  rows = new FakeRows();
  events = [];
});

describe("hot store", () => {
  it("answers who heard a station, newest first", async () => {
    const s = make();
    await s.add([spot("K1ABC", "JA1ZZZ", 120), spot("K1ABC", "DL1XYZ", 30), spot("W9XYZ", "JA1ZZZ", 10)]);
    const got = s.heard("K1ABC", 15);
    expect(got.heardBy.map((x) => x.receiverCall)).toEqual(["DL1XYZ", "JA1ZZZ"]);
    expect(got.heardBy[0]).toMatchObject({ snrDb: -10, receiverGrid: "PM95", freqHz: 14074000 });
  });

  it("answers whom a receiver heard", async () => {
    const s = make();
    await s.add([spot("K1ABC", "JA1ZZZ"), spot("W9XYZ", "JA1ZZZ"), spot("K1ABC", "DL1XYZ")]);
    expect(s.heard("JA1ZZZ", 15).heardStations.map((x) => x.senderCall).sort()).toEqual(["K1ABC", "W9XYZ"]);
  });

  it("says which band and mode each report was on, and can be asked for one band", async () => {
    const s = make();
    await s.add([spot("K1ABC", "JA1ZZZ"), spot("K1ABC", "DL1XYZ", 0, { band: "40m", mode: "FT4", freqHz: 7047500 })]);
    expect(s.heard("K1ABC", 15).heardBy.map((x) => [x.band, x.mode]).sort()).toEqual([["20m", "FT8"], ["40m", "FT4"]]);
    expect(s.heard("K1ABC", 15, "40m").heardBy.map((x) => x.receiverCall)).toEqual(["DL1XYZ"]);
  });

  it("lets go of the oldest spots early when it holds too many, and says so once", async () => {
    const s = make(1e9, { maxHotSpots: 3 });
    await s.add([spot("A1", "R"), spot("A2", "R"), spot("A3", "R")]);
    now += 30_000;
    await s.add([spot("A4", "R"), spot("A5", "R")]);
    expect(s.stats().hotSpots).toBe(3);
    expect(s.heard("A1", 15).heardBy).toHaveLength(0);
    expect(s.heard("A5", 15).heardBy).toHaveLength(1);
    now += 30_000;
    await s.add([spot("A6", "R")]);
    expect(events).toEqual(["hot-trimmed"]);
  });

  it("keeps answering correctly after its fixed space has been reused many times", async () => {
    const s = make(1e9, { maxHotSpots: 4 });
    for (let i = 1; i <= 25; i++) {
      now += 30_000;
      await s.add([spot(`A${i}`, "R1"), spot(`B${i}`, "R2", 0, { snrDb: -i, freqHz: 14074000 + i })]);
    }
    expect(s.stats().hotSpots).toBe(4);
    expect(s.heard("A23", 25).heardBy).toHaveLength(0);
    expect(s.heard("A24", 25).heardBy.map((x) => x.receiverCall)).toEqual(["R1"]);
    expect(s.heard("B25", 25).heardBy[0]).toMatchObject({ receiverCall: "R2", receiverGrid: "PM95", snrDb: -25, freqHz: 14074025, band: "20m", mode: "FT8" });
    expect(s.heard("R2", 25).heardStations.map((x) => x.senderCall)).toEqual(["B25", "B24"]);
  });

  it("drops callsigns it no longer holds, so its name table cannot grow without end", async () => {
    const s = make(1e9, { maxNames: 8 });
    for (let i = 1; i <= 40; i++) {
      now += 10 * 60_000;
      await s.add([spot(`A${i}`, `R${i}`)]);
    }
    expect(s.stats().names).toBeLessThan(30);
    expect(s.heard("A40", 25).heardBy.map((x) => x.receiverCall)).toEqual(["R40"]);
    expect(s.heard("A39", 25).heardBy.map((x) => x.receiverCall)).toEqual(["R39"]);
    expect(s.heard("A1", 25).heardBy).toHaveLength(0);
  });

  it("holds strong and weak reports without bending them", async () => {
    const s = make();
    await s.add([spot("K1ABC", "R1", 0, { snrDb: -30 }), spot("K1ABC", "R2", 1, { snrDb: 35 })]);
    expect(s.heard("K1ABC", 25).heardBy.map((x) => x.snrDb)).toEqual([-30, 35]);
  });

  it("matches callsigns whatever their case", async () => {
    const s = make();
    await s.add([spot("K1ABC", "JA1ZZZ")]);
    expect(s.heard("k1abc", 15).heardBy).toHaveLength(1);
  });

  it("leaves out spots received before the window asked for", async () => {
    const s = make();
    await s.add([spot("K1ABC", "JA1ZZZ", 400), spot("K1ABC", "DL1XYZ", 100)]);
    expect(s.heard("K1ABC", 5).heardBy.map((x) => x.receiverCall)).toEqual(["DL1XYZ"]);
  });

  it("forgets spots 25 minutes after they arrived", async () => {
    const s = make();
    await s.add([spot("K1ABC", "JA1ZZZ")]);
    now += 10 * 60_000;
    await s.add([spot("K1ABC", "DL1XYZ")]);
    now += 16 * 60_000;
    await s.add([]);
    expect(s.heard("K1ABC", 60).heardBy.map((x) => x.receiverCall)).toEqual(["DL1XYZ"]);
    expect(s.stats().hotSpots).toBe(1);
    now += 10 * 60_000;
    await s.add([]);
    expect(s.stats().hotSpots).toBe(0);
  });
});

describe("capture", () => {
  it("writes each batch as one gzip row that reads back as the same spots", async () => {
    const s = make();
    const batch = [spot("K1ABC", "JA1ZZZ"), spot("W9XYZ", "DL1XYZ", 5, { txTime: 1 })];
    await s.add(batch);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({ at: now, spots: 2 });
    expect(await gunzipSpots(rows.rows[0]!.data)).toEqual(batch);
  });

  it("splits a very large batch across rows, losing nothing", async () => {
    const s = make(1e9, { maxRowSpots: 2 });
    const batch = [spot("A", "B"), spot("C", "D"), spot("E", "F"), spot("G", "H"), spot("I", "J")];
    await s.add(batch);
    expect(rows.rows.map((r) => [r.at - now, r.spots])).toEqual([[0, 2], [1, 2], [2, 1]]);
    const back = (await Promise.all(rows.rows.map((r) => gunzipSpots(r.data)))).flat();
    expect(back).toEqual(batch);
  });

  it("writes nothing for an empty batch", async () => {
    await make().add([]);
    expect(rows.rows).toHaveLength(0);
  });

  it("drops rows older than seven days", async () => {
    const s = make();
    await s.add([spot("A", "B")]);
    now += 7 * 24 * 3600_000 + 1;
    await s.add([spot("C", "D")]);
    expect(rows.rows).toHaveLength(1);
    expect(events).toEqual([]);
  });

  it("drops the oldest rows once over the size cap, and says so once", async () => {
    const s = make();
    await s.add([spot("A", "B")]);
    const one = rows.rows[0]!.data.length;
    const capped = new BandStore({ now: () => now, rows, maxBytes: one * 2 + 10, onEvent: (kind) => void events.push(kind) });
    for (let i = 0; i < 4; i++) {
      now += 30_000;
      await capped.add([spot("A", "B")]);
    }
    expect(rows.totalBytes()).toBeLessThanOrEqual(one * 2 + 10);
    expect(rows.rows.at(-1)!.at).toBe(now);
    expect(events).toEqual(["capture-full"]);
  });

  it("hands each row to the archive as well, under the same time and with the same bytes", async () => {
    const archived: { at: number; data: Uint8Array }[] = [];
    const s = new BandStore({ now: () => now, rows, maxBytes: 1e9, onEvent: () => {}, archive: async (at, data) => void archived.push({ at, data }) });
    await s.add([spot("K1ABC", "JA1XYZ")]);
    now += 30_000;
    await s.add([spot("K1ABC", "DL1XYZ")]);
    expect(archived.map((a) => a.at)).toEqual(rows.rows.map((r) => r.at));
    expect(archived[1]!.data).toBe(rows.rows[1]!.data);
  });

  it("keeps capturing when the archive fails, and says so once until it works again", async () => {
    let broken = true;
    const s = new BandStore({
      now: () => now, rows, maxBytes: 1e9, onEvent: (kind) => void events.push(kind),
      archive: async () => { if (broken) throw new Error("no bucket"); },
    });
    for (let i = 0; i < 3; i++) {
      await s.add([spot("K1ABC", "JA1XYZ")]);
      await Promise.resolve();
      now += 30_000;
    }
    expect(rows.rows).toHaveLength(3);
    expect(events).toEqual(["archive-failed"]);
    broken = false;
    await s.add([spot("K1ABC", "JA1XYZ")]);
    await Promise.resolve();
    broken = true;
    await s.add([spot("K1ABC", "JA1XYZ")]);
    await Promise.resolve();
    expect(events).toEqual(["archive-failed", "archive-failed"]);
  });

  it("reloads the last 25 minutes after a restart", async () => {
    const s = make();
    await s.add([spot("OLD", "JA1ZZZ")]);
    now += 30 * 60_000;
    await s.add([spot("K1ABC", "JA1ZZZ")]);
    now += 60_000;
    const fresh = make();
    await fresh.load();
    expect(fresh.heard("K1ABC", 15).heardBy).toHaveLength(1);
    expect(fresh.heard("OLD", 60).heardBy).toHaveLength(0);
    // A reloaded spot leaves 25 minutes after it first arrived, not after the restart.
    now += 24 * 60_000;
    await fresh.add([]);
    expect(fresh.stats().hotSpots).toBe(0);
    expect(fresh.stats().captureBytes).toBe(rows.totalBytes());
  });
});

describe("how likely a station is to hear an operator", () => {
  const flat = Array.from({ length: 21 }, (_, i) => i / 20);
  const curves = { own: { weights: [0, 1, 1, 1], table: flat }, area: { weights: [0, 1, 1], table: flat } };
  const from = (senderCall: string, senderGrid: string, receiverCall: string, receiverGrid: string, extra: Partial<Spot> = {}) =>
    spot(senderCall, receiverCall, 0, { senderGrid, receiverGrid, ...extra });

  it("answers from the reports held for that band and mode, in the order asked", async () => {
    const s = make();
    await s.add([
      from("W9XYZ", "EN52", "DL1ABC", "JO31"), from("W9XYZ", "EN52", "DL2ABC", "JO31"),
      from("K9AAA", "EN52", "DL1ABC", "JO31"), from("DL9TX", "JO31", "DL1ABC", "JO31"),
      // Another band and another mode: not part of the 20 m FT8 picture.
      from("W9XYZ", "EN52", "JA1ZZZ", "PM95", { band: "40m" }), from("W9XYZ", "EN52", "VK2ZZZ", "QF56", { mode: "FT4" }),
    ]);
    const got = await s.hearsYou(curves, { call: "w9xyz", grid: "EN52wa" }, "20m", "FT8", ["DL1ABC", "DL9TX", "JA1ZZZ", "ZZ9ZZ"]);
    expect(got.map((g) => g?.basis ?? null)).toEqual(["own", "area", null, null]);
    expect(got[0]!.h).toBeGreaterThan(got[1]!.h * 0); // a chance, not a count
    expect(got[0]!.h).toBeLessThan(1);
  });

  // Decision 145: this replaces "builds a band's picture at most once a minute", which
  // asserted the opposite (the second answer stayed null for a minute).
  it("answers from the picture of the latest batch, without waiting for the clock", async () => {
    const s = make();
    await s.add([from("W9XYZ", "EN52", "DL1ABC", "JO31")]);
    const me = { call: "W9XYZ", grid: "EN52" };
    expect(await s.hearsYou(curves, me, "20m", "FT8", ["DL2ABC"])).toEqual([null]);
    await s.add([from("W9XYZ", "EN52", "DL2ABC", "JO31")]);
    expect((await s.hearsYou(curves, me, "20m", "FT8", ["DL2ABC"]))[0]?.basis).toBe("own");
  });

  it("builds the pictures after each batch, never on a request, and says how many it built from how many reports", async () => {
    const s = make();
    await s.add([
      from("W9XYZ", "EN52", "DL1ABC", "JO31"), from("K9AAA", "EN52", "DL1ABC", "JO31"),
      from("W9XYZ", "EN52", "JA1ZZZ", "PM95", { band: "40m" }),
      // Not placed, and not scored: in no picture.
      from("K9BAD", "", "DL1ABC", "JO31"), from("W9XYZ", "EN52", "VK2ZZZ", "QF56", { band: "6m" }), from("W9XYZ", "EN52", "VK2ZZZ", "QF56", { mode: "FT4" }),
    ]);
    const built = s.lastBuild;
    expect(built).toEqual({ pictures: 2, reports: 3 });
    const me = { call: "W9XYZ", grid: "EN52" };
    for (let i = 0; i < 3; i++) {
      await s.hearsYou(curves, me, "20m", "FT8", ["DL1ABC"]);
      await s.hearsYou(curves, me, "40m", "FT8", ["JA1ZZZ"]);
      now += 30_000;
    }
    expect(s.lastBuild).toBe(built);
  });

  it("has nothing to say without reports, or for a locator it cannot place", async () => {
    const s = make();
    expect(await s.hearsYou(curves, { call: "W9XYZ", grid: "EN52" }, "20m", "FT8", ["DL1ABC"])).toEqual([null]);
    await s.add([from("W9XYZ", "EN52", "DL1ABC", "JO31"), from("K9BAD", "", "DL1ABC", "JO31")]);
    now += 61_000;
    expect(await s.hearsYou(curves, { call: "W9XYZ", grid: "" }, "20m", "FT8", ["DL1ABC"])).toEqual([null]);
    expect(await s.hearsYou(curves, { call: "W9XYZ", grid: "EN52" }, "20m", "FT8", ["K9BAD"])).toEqual([null]);
    // A scored band with no reports.
    expect(await s.hearsYou(curves, { call: "W9XYZ", grid: "EN52" }, "15m", "FT8", ["DL1ABC"])).toEqual([null]);
  });

  // tasks/portable-check.md: the feed spells K1ABC/P, clients send K1ABC.
  it("takes a slashed callsign as its base station, on both sides", async () => {
    const s = make();
    await s.add([
      from("K1ABC/P", "FN42", "DL1ABC", "JO31"), from("K1ABC/P", "FN42", "DL2ABC", "JO31"),
      from("K1ABC/P", "FN42", "3D2AB/P", "RH91"), from("W9XYZ", "EN52", "DL1ABC", "JO31"),
    ]);
    const ask = async (call: string) => (await s.hearsYou(curves, { call, grid: "FN42" }, "20m", "FT8", ["3D2AB"]))[0];
    const got = await ask("K1ABC");
    expect(got?.basis).toBe("own");
    // Above the prior, which is what a station nobody heard gets.
    expect(got!.x[1]).toBeGreaterThan((await ask("Q9NONE"))!.x[1]!);
    expect((await ask("K1ABC/P"))?.x).toEqual(got!.x);
    expect((await ask("VE3/K1ABC"))?.x).toEqual(got!.x);
  });

  it("merges a station's home and portable reports into one sender", async () => {
    const merged = make(), plain = make();
    await merged.add([from("K1ABC", "FN42", "DL1ABC", "JO31"), from("K1ABC/P", "FN42", "DL2ABC", "JO31"), from("W9XYZ", "EN52", "DL1ABC", "JO31")]);
    await plain.add([from("K1ABC", "FN42", "DL1ABC", "JO31"), from("K1ABC", "FN42", "DL2ABC", "JO31"), from("W9XYZ", "EN52", "DL1ABC", "JO31")]);
    const ask = async (s: BandStore) => (await s.hearsYou(curves, { call: "K1ABC", grid: "FN42" }, "20m", "FT8", ["DL1ABC"]))[0]?.x;
    expect(await ask(merged)).toEqual(await ask(plain));
    // The reports themselves keep the feed's spelling.
    expect(merged.heard("K1ABC/P", 15).heardBy.map((x) => x.receiverCall)).toEqual(["DL2ABC"]);
  });
});

describe("score pictures (decisions 145 to 147)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const flat = Array.from({ length: 21 }, (_, i) => i / 20);
  const curves = { own: { weights: [0, 1, 1, 1], table: flat }, area: { weights: [0, 1, 1], table: flat } };
  const me = { call: "W9XYZ", grid: "EN52" };
  const from = (senderCall: string, senderGrid: string, receiverCall: string, receiverGrid: string, extra: Partial<Spot> = {}) =>
    spot(senderCall, receiverCall, 0, { senderGrid, receiverGrid, ...extra });
  /** A batch on 20 m and 40 m whose stations depend on `k`, so each batch changes the answers. */
  const batch = (k: number) => [
    from("W9XYZ", "EN52", `DL${k}AA`, "JO31"), from("W9XYZ", "EN52", `DL${k}AB`, "JO31", { band: "40m" }),
    from(`K${k}AA`, "FN42", "DL1AA", "JO31"), from(`K${k}AB`, "FN42", "DL1AB", "JO31", { band: "40m" }),
    from(`JA${k}AA`, "PM95", "DL1AA", "JO31"), from("W9XYZ", "EN52", "DL1AA", "JO31"), from("W9XYZ", "EN52", "DL1AB", "JO31", { band: "40m" }),
  ];
  const targets = ["DL1AA", "DL1AB", "DL2AA", "DL3AB", "K1AA", "JA2AA"];

  it("gives, for each scored band, the digits summarise gives over the same reports", async () => {
    const s = make();
    const spots = [...batch(1), ...batch(2), from("K9BAD", "", "DL1AA", "JO31"), from("Q1AA/P", "EN52", "DL2AA", "JO31"), from("W9XYZ", "EN52", "DL5AA", "JO31", { band: "6m" })];
    await s.add(spots);
    for (const band of ["20m", "40m"]) {
      const rows = spots
        .filter((x) => x.band === band && x.mode === "FT8" && /^[A-R]{2}\d{2}/i.test(x.senderGrid) && /^[A-R]{2}\d{2}/i.test(x.receiverGrid))
        .map((x) => ({ sender: base(x.senderCall), receiver: base(x.receiverCall), senderCell: cell(x.senderGrid), receiverCell: cell(x.receiverGrid) }));
      const want = summarise(rows, false);
      const got = await s.hearsYou(curves, me, band, "FT8", targets);
      expect(got).toEqual(targets.map((dx) => hearsYou(want, curves, { call: "W9XYZ", cell: cell(me.grid) }, dx)));
      expect(got.some((g) => g !== null)).toBe(true);
    }
  });

  it("builds no picture of a band or mode that is not scored", async () => {
    const s = make();
    await s.add([from("W9XYZ", "EN52", "DL1AA", "JO31", { band: "6m" }), from("W9XYZ", "EN52", "DL1AA", "JO31", { band: "6m", mode: "FT4" })]);
    expect(await s.hearsYou(curves, me, "6m", "FT8", ["DL1AA"])).toEqual([null]);
    expect(await s.hearsYou(curves, me, "20m", "FT4", ["DL1AA"])).toEqual([null]);
    expect(s.lastBuild).toEqual({ pictures: 0, reports: 0 });
  });

  // H1 of the design: a call during a reload was answered, and its picture kept for a
  // minute, from a part-loaded store.
  it("answers a call made during a reload only after it, from the whole store", async () => {
    const s = make();
    for (let k = 1; k <= 8; k++) {
      await s.add(batch(k));
      now += 30_000;
    }
    const want = await s.hearsYou(curves, me, "20m", "FT8", targets);
    // The call is made from inside the reload, as the fourth row is read.
    let reads = 0, asked: Promise<unknown> | undefined;
    const watched: CaptureRows = {
      insert: (at, n, data) => rows.insert(at, n, data), oldest: () => rows.oldest(), delete: (at) => rows.delete(at), totalBytes: () => rows.totalBytes(),
      after: (at) => {
        if (++reads === 4) asked = fresh.hearsYou(curves, me, "20m", "FT8", targets);
        return rows.after(at);
      },
    };
    const fresh = new BandStore({ now: () => now, rows: watched, maxBytes: 1e9, onEvent: () => {} });
    let loaded = false;
    const load = fresh.load().then(() => void (loaded = true));
    while (!asked && !loaded) await new Promise((r) => setTimeout(r, 0));
    expect(asked).toBeDefined();
    const got = await Promise.resolve(asked).then((v) => ({ v, held: fresh.stats().hotSpots }));
    await load;
    expect(got).toEqual({ v: want, held: s.stats().hotSpots });
    expect(await fresh.hearsYou(curves, me, "20m", "FT8", targets)).toEqual(want);
  });

  // H2 of the design: with the feed down, the store never forgot and its old reports were
  // scored as if current.
  it("gives no scores once the newest batch is more than 90 seconds old, and scores again after the next", async () => {
    const s = make();
    await s.add(batch(1));
    now += 90_000;
    expect((await s.hearsYou(curves, me, "20m", "FT8", ["DL1AA"]))[0]?.basis).toBe("own");
    now += 1;
    expect(await s.hearsYou(curves, me, "20m", "FT8", targets)).toEqual(targets.map(() => null));
    expect(await s.hearsYou(curves, me, "40m", "FT8", targets)).toEqual(targets.map(() => null));
    await s.add(batch(2));
    expect((await s.hearsYou(curves, me, "20m", "FT8", ["DL1AA"]))[0]?.basis).toBe("own");
  });

  it("dates a picture by when its batch was handed on, not by when the store got to it", async () => {
    const s = make();
    // A batch that waited 60 s in the queue behind others.
    await s.add(batch(1), now - 60_000);
    now += 30_000;
    expect((await s.hearsYou(curves, me, "20m", "FT8", ["DL1AA"]))[0]?.basis).toBe("own");
    now += 1;
    expect(await s.hearsYou(curves, me, "20m", "FT8", ["DL1AA"])).toEqual([null]);
  });

  it("still answers after a build that failed following a reload, and scores again after the next batch", async () => {
    const s = make();
    await s.add(batch(1));
    const fresh = make();
    const broken = vi.spyOn(BandStore.prototype as unknown as { summary: () => never }, "summary").mockImplementationOnce(() => {
      throw new Error("build failed");
    });
    await expect(fresh.load()).rejects.toThrow("build failed");
    broken.mockRestore();
    expect(await fresh.hearsYou(curves, me, "20m", "FT8", ["DL1AA"])).toEqual([null]);
    await fresh.add(batch(2));
    expect((await fresh.hearsYou(curves, me, "20m", "FT8", ["DL1AA"]))[0]?.basis).toBe("own");
  });

  it("gives no scores, rather than waiting on, a reload that has not settled after 10 seconds", async () => {
    const s = make();
    await s.add(batch(1));
    // After the batch: its build pauses on the timers between bands.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fresh = make();
    vi.spyOn(BandStore.prototype as unknown as { build: () => Promise<void> }, "build").mockImplementationOnce(() => new Promise(() => {}));
    void fresh.load();
    let got: unknown;
    void fresh.hearsYou(curves, me, "20m", "FT8", ["DL1AA", "K1AA"]).then((v) => void (got = v));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(got).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(got).toEqual([null, null]);
  });

  it("dates a reloaded picture by the newest batch reloaded, not by the restart", async () => {
    const s = make();
    await s.add(batch(1));
    now += 60_000;
    const fresh = make();
    await fresh.load();
    expect((await fresh.hearsYou(curves, me, "20m", "FT8", ["DL1AA"]))[0]?.basis).toBe("own");
    now += 31_000;
    expect(await fresh.hearsYou(curves, me, "20m", "FT8", ["DL1AA"])).toEqual([null]);
  });

  it("answers a call made between two bands' builds from one whole picture of its band, old or new", async () => {
    const before = make(), after = make();
    await before.add(batch(1));
    await after.add(batch(1));
    await after.add(batch(2));
    const answers = async (st: BandStore) => [await st.hearsYou(curves, me, "40m", "FT8", targets), await st.hearsYou(curves, me, "20m", "FT8", targets)];
    const [old40, old20] = await answers(before), [new40, new20] = await answers(after);
    expect(new40).not.toEqual(old40);
    expect(new20).not.toEqual(old20);

    const s = make();
    await s.add(batch(1));
    let done = false;
    const adding = s.add(batch(2)).then(() => void (done = true));
    const seen: string[] = [];
    while (!done) {
      const [a40, a20] = await answers(s);
      expect([old40, new40]).toContainEqual(a40);
      expect([old20, new20]).toContainEqual(a20);
      seen.push(`${JSON.stringify(a40) === JSON.stringify(new40) ? "new" : "old"} ${JSON.stringify(a20) === JSON.stringify(new20) ? "new" : "old"}`);
      await new Promise((r) => setTimeout(r, 0));
    }
    await adding;
    expect(await answers(s)).toEqual([new40, new20]);
    // 40 m is built before 20 m, and a call ran between the two.
    expect(seen).toContain("new old");
  });
});

describe("band counts", () => {
  it("counts distinct senders and receivers per labelled band, a station once per band", async () => {
    const s = make();
    const on = (sender: string, receiver: string, band: string) => spot(sender, receiver, 0, { band });
    await s.add([on("K1ABC", "JA1ZZZ", "20m"), on("K1ABC", "JA1ZZZ", "20m"), on("K1ABC", "DL1XYZ", "40m"), on("W9XYZ", "JA1ZZZ", "9m"), on("W9XYZ", "JA1ZZZ", "7m")]);
    const label = (band: string) => (band === "20m" || band === "40m" ? band : "other");
    expect(s.bandCounts(label)).toEqual([
      { band: "20m", reports: 2, senders: 1, receivers: 1 },
      { band: "other", reports: 2, senders: 1, receivers: 1 },
      { band: "40m", reports: 1, senders: 1, receivers: 1 },
    ]);
  });
});
