// The 30-minute spot window (decision 154) and the score inputs it
// gives (the frozen test's SPEC.md, inputs 5 to 11 and the dx's place). Callsigns here are
// made up, all under the Q0 prefix.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BandStore, type CaptureRows, type PlaceSnapshot } from "../src/band-store";
import { base } from "../src/gate0";
import { cell, hearsYou, summarise } from "../src/live-score";
import type { Spot } from "../src/spot";

class FakeSnapshot implements PlaceSnapshot {
  saved: Uint8Array[] = [];
  read() {
    return this.saved.at(-1);
  }
  write(data: Uint8Array) {
    this.saved.push(data);
  }
}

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

const T0 = 1_800_000_000; // seconds
let now: number;
let rows: FakeRows;
let events: string[];
let sq = 0;
/** The stores the running test made. */
let stores: Set<BandStore>;
/** For the tests that work for a third of a second to 1.5 s on an idle machine: a busy one takes many times that. */
const LONG = { timeout: 60_000 };

const spot = (senderCall: string, receiverCall: string, extra: Partial<Spot> = {}): Spot => ({
  sq: ++sq, freqHz: 14074000, band: "20m", mode: "FT8", snrDb: -10, rxTime: Math.floor(now / 1000),
  senderCall, senderGrid: "FN31", senderDxcc: 291, receiverCall, receiverGrid: "JO31", receiverDxcc: 230, ...extra,
});

/** A window is ready here however few spots these small fixtures hold; "a quiet feed" below tests the server's own floor. */
const make = (extra: { quietSpots?: number; maxHotSpots?: number; maxNames?: number; maxRowSpots?: number; rows?: CaptureRows; snapshot?: PlaceSnapshot } = {}) => {
  const s = new BandStore({ now: () => now, rows, maxBytes: 1e9, onEvent: (kind) => void events.push(kind), quietSpots: 0, ...extra });
  stores.add(s);
  return s;
};

/** A store on a capture of its own that has known every row for over two hours: loaded empty, long ago. */
async function warm(extra: Parameters<typeof make>[0] = {}) {
  rows = new FakeRows();
  now = (T0 - 3 * 3600) * 1000;
  const s = make(extra);
  await s.load();
  return s;
}

/** Hands `spots` to the store as one batch at second `sec` (and `ms` past it). */
async function at(s: BandStore, sec: number, spots: Spot[], ms = 0) {
  // A test that ran out of time goes on running: it may not move the next one's clock.
  if (!stores.has(s)) throw new Error("the test this store belongs to is over");
  now = sec * 1000 + ms;
  await s.add(spots);
}

beforeEach(() => {
  rows = new FakeRows();
  events = [];
  stores = new Set();
});

const ln = Math.log;

/**
 * The hand-worked fixture. Asked at Ti = T0 for operator Q0OP on 20 m, targets Q0DX,
 * Q0NONE. Each spot's row second is written beside it.
 */
async function fixture(s: BandStore) {
  // The dx's place: on another band, two hours back at most, latest as receiver (JO21).
  await at(s, T0 - 7000, [spot("Q0DX", "Q0R9", { band: "40m", senderGrid: "PM95" })]);
  // Exactly 1,800 s before Ti: outside every 30-minute input (the window is (Ti - 1800, Ti]).
  await at(s, T0 - 1800, [
    spot("Q0OP", "Q0RA", { snrDb: 20 }),
    spot("Q0OP", "Q0DX", { snrDb: 9, receiverGrid: "JO21" }),
    spot("Q0DX", "Q0R8", { snrDb: 30, senderGrid: "JO21" }),
  ]);
  await at(s, T0 - 1700, [spot("Q0OP", "Q0RA", { snrDb: -5 }), spot("Q0DX", "Q0R1", { snrDb: -8, senderGrid: "JO21" })]);
  await at(s, T0 - 1500, [spot("Q0OP", "Q0DX", { snrDb: -12, receiverGrid: "JO21" })]);
  await at(s, T0 - 1000, [
    spot("Q0OP", "Q0RB", { snrDb: -15, receiverGrid: "JO62" }),
    // Another band, and a mode that is not FT8 or FT4: in no input.
    spot("Q0OP", "Q0RA", { snrDb: 10, band: "40m" }),
    spot("Q0OP", "Q0RA", { snrDb: 10, mode: "WSPR" }),
    spot("Q0OP", "Q0DX", { snrDb: 5, band: "40m", receiverGrid: "JO21" }),
  ]);
  // Exactly 900 s before Ti: in dxs_n30, not in dxs_snr_med.
  await at(s, T0 - 900, [spot("Q0DX", "Q0R2", { snrDb: 25, senderGrid: "JO21" })]);
  await at(s, T0 - 800, [spot("Q0DX", "Q0R2", { snrDb: -10, senderGrid: "JO21" })]);
  await at(s, T0 - 400, [spot("Q0DX", "Q0R2", { snrDb: -4, senderGrid: "JO21", mode: "FT4" })]);
  await at(s, T0 - 200, [spot("Q0OP", "Q0DX", { snrDb: -3, receiverGrid: "JO21" })]);
  await at(s, T0 - 100, [spot("Q0OP", "Q0RA", { snrDb: -9 }), spot("Q0DX", "Q0R3", { snrDb: -1, senderGrid: "JO21" })]);
  await at(s, T0 - 60, [spot("Q0OP", "Q0RD", { snrDb: 0, receiverGrid: "" })]);
  await at(s, T0 - 50, [
    // Portable spellings: the same stations by base callsign; a receiver is counted as written.
    spot("Q0OP/P", "Q0RC", { snrDb: -20, receiverGrid: "FN42" }),
    spot("Q0DX/P", "Q0R3/P", { snrDb: -2, senderGrid: "JO21" }),
  ]);
  // A spot whose locator would move the dx, on a mode the inputs do not read.
  await at(s, T0 - 10, [spot("Q0DX", "Q0R7", { mode: "WSPR", senderGrid: "QF56" })]);
}

const HAND = {
  // -20, -15, -12, -9, -5, -3, 0
  ops_snr_med: -9,
  // Under 1,500 km of JO21 (51.5 N, 5 E): Q0RA in JO31 (-5, -9), Q0RB in JO62 (-15), Q0DX in
  // JO21 (-12, -3). Not Q0RC in FN42, not Q0RD with no locator.
  ops_near1500_snr: -3,
  ops_near1500_n: ln(1 + 3),
  dx_heard_me30: 1,
  dx_heard_me_snr: -3,
  // -10, -4 (FT4 counts on the band), -1, -2: the middle two -4 and -2.
  dxs_snr_med: -3,
  // Q0R1, Q0R2, Q0R3, Q0R3/P
  dxs_n30: ln(1 + 4),
};
const NOBODY = { ops_snr_med: -9, ops_near1500_snr: null, ops_near1500_n: null, dx_heard_me30: 0, dx_heard_me_snr: null, dxs_snr_med: null, dxs_n30: 0 };

describe("inputs 5 to 11 (SPEC.md), from a hand-worked fixture", () => {
  it("gives the hand-worked values, the newest row held, and a ready window", async () => {
    const s = await warm();
    await fixture(s);
    now = T0 * 1000 + 400;
    const got = await s.windowInputs({ at: T0, call: "q0op", band: "20m", targets: ["Q0DX", "Q0NONE", "q0dx/p"] });
    expect(got.state).toBe("ready");
    expect(got.row).toBe((T0 - 10) * 1000);
    expect(got.inputs).toEqual([HAND, NOBODY, HAND]);
  });

  it("gives an operator with no spots no median and 0 receivers near the dx", async () => {
    const s = await warm();
    await fixture(s);
    const got = await s.windowInputs({ at: T0, call: "Q0LONE", band: "20m", targets: ["Q0DX"] });
    expect(got.inputs).toEqual([{ ops_snr_med: null, ops_near1500_snr: null, ops_near1500_n: 0, dx_heard_me30: 0, dx_heard_me_snr: null, dxs_snr_med: -3, dxs_n30: ln(1 + 4) }]);
  });

  it("leaves every input missing on a band outside the study's twelve", async () => {
    const s = await warm();
    await at(s, T0 - 10, [spot("Q0OP", "Q0DX", { band: "4m" })]);
    const got = await s.windowInputs({ at: T0, call: "Q0OP", band: "4m", targets: ["Q0DX"] });
    expect(got.state).toBe("ready");
    expect(got.inputs).toEqual([{ ops_snr_med: null, ops_near1500_snr: null, ops_near1500_n: null, dx_heard_me30: null, dx_heard_me_snr: null, dxs_snr_med: null, dxs_n30: null }]);
  });

  it("counts a spot from its row's second, and none from a row after Ti", async () => {
    const s = await warm({ maxRowSpots: 1 });
    // A batch split over two rows that straddle a second: the second row is second T0 + 1.
    await at(s, T0, [spot("Q0OP", "Q0RA", { snrDb: -7 }), spot("Q0OP", "Q0RB", { snrDb: 3 })], 999);
    const med = async (Ti: number) => (await s.windowInputs({ at: Ti, call: "Q0OP", band: "20m", targets: ["Q0DX"] })).inputs[0]?.ops_snr_med;
    expect(await med(T0)).toBe(-7);
    expect(await med(T0 + 1)).toBe(-2);
    // Rows held 1,800 s before Ti are out of the window, 1,799 s before are in.
    await at(s, T0 + 1799, [spot("Q0ZZ", "Q0RA")]);
    expect(await med(T0 + 1799)).toBe(-2);
    expect(await med(T0 + 1800)).toBe(3);
  });

  it("takes a spot with no dB as 0, as the store keeps it (SPEC revision 1)", async () => {
    const s = await warm();
    await at(s, T0 - 10, [spot("Q0OP", "Q0RA", { snrDb: undefined as unknown as number }), spot("Q0OP", "Q0RB", { snrDb: null as unknown as number }), spot("Q0OP", "Q0RC", { snrDb: -4.5 })]);
    const got = await s.windowInputs({ at: T0, call: "Q0OP", band: "20m", targets: ["Q0DX"] });
    // 0, 0 and -4 (rounded half up)
    expect(got.inputs[0]!.ops_snr_med).toBe(0);
  });
});

describe("the dx's place (SPEC.md)", () => {
  const near = async (s: BandStore, Ti = T0) => (await s.windowInputs({ at: Ti, call: "Q0OP", band: "20m", targets: ["Q0DX"] })).inputs[0]!.ops_near1500_n;
  // The operator is heard in JO21 and in PM95 (Japan), so where the dx is decides which counts.
  const heard = () => [spot("Q0OP", "Q0RA", { receiverGrid: "JO21" }), spot("Q0OP", "Q0RJ", { receiverGrid: "PM95" }), spot("Q0OP", "Q0RK", { receiverGrid: "PM96" })];
  const EUROPE = ln(2), JAPAN = ln(3);

  it("is the latest locator the dx carried, as sender or receiver, on any listed band", async () => {
    const s = await warm();
    await at(s, T0 - 3000, [spot("Q0DX", "Q0R1", { band: "160m", senderGrid: "JO21" })]);
    await at(s, T0 - 60, heard());
    expect(await near(s)).toBe(EUROPE);
    await at(s, T0 - 30, [spot("Q0R2", "Q0DX/P", { band: "6m", receiverGrid: "PM95xx" })]);
    expect(await near(s)).toBe(JAPAN);
  });

  it("is missing once its latest spot is 7,200 s old, and ignores other bands and modes", async () => {
    const s = await warm();
    await at(s, T0 - 7200, [spot("Q0DX", "Q0R1", { senderGrid: "PM95" })]);
    await at(s, T0 - 7199, [spot("Q0DX", "Q0R1", { senderGrid: "JO21" })]);
    await at(s, T0 - 60, [...heard(), spot("Q0DX", "Q0R1", { senderGrid: "PM95", mode: "WSPR" }), spot("Q0DX", "Q0R1", { senderGrid: "PM95", band: "4m" })]);
    expect(await near(s, T0)).toBe(EUROPE);
    expect(await near(s, T0 + 1)).toBeNull();
  });

  it("goes, within one second, to the later spot of a role and then to the larger square number", async () => {
    const s = await warm();
    // As sender: PM95 then JO21 in the same second; the later wins within a role.
    await at(s, T0 - 100, [spot("Q0DX", "Q0R1", { senderGrid: "PM95" }), spot("Q0DX", "Q0R1", { senderGrid: "JO21" })]);
    await at(s, T0 - 60, heard());
    expect(await near(s)).toBe(EUROPE);
    // As receiver in the same second as the sender spot: PM96 is a larger square number than JO21.
    const t = await warm();
    await at(t, T0 - 100, [spot("Q0DX", "Q0R1", { senderGrid: "JO21" }), spot("Q0R5", "Q0DX", { receiverGrid: "PM96" })]);
    await at(t, T0 - 60, heard());
    expect(await near(t)).toBe(JAPAN);
    // ...and the same the other way round.
    const u = await warm();
    await at(u, T0 - 100, [spot("Q0R5", "Q0DX", { receiverGrid: "PM96" }), spot("Q0DX", "Q0R1", { senderGrid: "JO21" })]);
    await at(u, T0 - 60, heard());
    expect(await near(u)).toBe(JAPAN);
  });
});

describe("the 30-minute ring", () => {
  it("holds up to 1,400,000 spots by default", () => {
    now = T0 * 1000;
    expect(make().stats().ringCapacity).toBe(1_400_000);
  });

  it("holds every spot of the last 30 minutes, not only 25", async () => {
    const s = await warm();
    await at(s, T0 - 1799, [spot("Q0OP", "Q0RA", { snrDb: -1 })]);
    await at(s, T0 - 30, [spot("Q0OP", "Q0RB", { snrDb: -3 })]);
    const got = await s.windowInputs({ at: T0, call: "Q0OP", band: "20m", targets: [] });
    expect(got.state).toBe("ready");
    const one = await s.windowInputs({ at: T0, call: "Q0OP", band: "20m", targets: ["Q0DX"] });
    expect(one.inputs[0]!.ops_snr_med).toBe(-2);
    expect(s.stats().ringSpots).toBe(2);
    // Held a few seconds past the window, for a request asked just before the newest row's second.
    await at(s, T0 + 5, []);
    expect(s.stats().ringSpots).toBe(2);
    await at(s, T0 + 6, []);
    expect(s.stats().ringSpots).toBe(1);
  });

  it("drops the oldest past its size, says so once, and reports the window short while a dropped spot is inside it", async () => {
    const s = await warm({ maxHotSpots: 3 });
    await at(s, T0 - 1000, [spot("Q0OP", "Q0RA"), spot("Q0OP", "Q0RB"), spot("Q0OP", "Q0RC"), spot("Q0OP", "Q0RD")]);
    expect(s.stats().ringSpots).toBe(3);
    const ask = (Ti: number) => s.windowInputs({ at: Ti, call: "Q0OP", band: "20m", targets: ["Q0DX"] });
    expect(await ask(T0 - 1000)).toEqual({ state: "short", row: (T0 - 1000) * 1000, inputs: [null] });
    await at(s, T0 + 795, [spot("Q0OP", "Q0RE")]);
    expect(events).toEqual(["hot-trimmed"]);
    expect((await ask(T0 + 799)).state).toBe("short");
    // The spots dropped were held at T0 - 1000: from Ti = T0 + 800 they are outside the window.
    await at(s, T0 + 800, [spot("Q0OP", "Q0RF")]);
    expect((await ask(T0 + 800)).state).toBe("ready");
  });

  it("reports the window stale once the newest row is more than 90 seconds before Ti", async () => {
    const s = await warm();
    await at(s, T0, [spot("Q0OP", "Q0RA")], 500);
    const ask = (Ti: number) => s.windowInputs({ at: Ti, call: "Q0OP", band: "20m", targets: ["Q0DX"] });
    expect((await ask(T0 + 90)).state).toBe("ready");
    expect(await ask(T0 + 91)).toEqual({ state: "stale", row: T0 * 1000 + 500, inputs: [null] });
  });

  describe("a quiet feed: short while any 5 minutes of the window held under 5,000 spots", () => {
    const ask = (s: BandStore, Ti: number) => s.windowInputs({ at: Ti, call: "Q0OP", band: "20m", targets: ["Q0DX"] });
    /** Rows every 30 s over (from, to], `n` spots a row: `n` times ten in 5 minutes. */
    const feed = async (s: BandStore, from: number, to: number, n: number) => {
      const row = Array.from({ length: n }, () => spot("Q0AA", "Q0RA"));
      for (let t = from + 30; t <= to; t += 30) await at(s, t, row);
    };
    const own = () => warm({ quietSpots: undefined });

    it("is ready at the floor in every 5 minutes, and short below it", LONG, async () => {
      const enough = await own();
      await feed(enough, T0 - 1800, T0, 500);
      expect((await ask(enough, T0)).state).toBe("ready");
      const under = await own();
      await feed(under, T0 - 1800, T0, 499);
      expect(await ask(under, T0)).toEqual({ state: "short", row: T0 * 1000, inputs: [null] });
    });

    it("stays short once spots are back after an outage, until the outage has left the window", LONG, async () => {
      const s = await own();
      await feed(s, T0 - 3600, T0, 600);
      await feed(s, T0, T0 + 1800, 1); // nearly silent, and never stale
      expect((await ask(s, T0 + 1800)).state).toBe("short");
      const back = T0 + 1800, seen: [number, string][] = [];
      for (let t = back; t < back + 2100; t += 60) {
        await feed(s, t, t + 60, 600);
        seen.push([t + 60 - back, (await ask(s, t + 60)).state]);
      }
      // 30 minutes less what a 5-minute stretch may lose and still hold 5,000 of its 6,000.
      const ready = seen.find(([, state]) => state === "ready")![0];
      expect(ready).toBeGreaterThanOrEqual(1740);
      expect(ready).toBeLessThanOrEqual(1860);
      expect(seen.every(([after, state]) => state === (after < ready ? "short" : "ready"))).toBe(true);
    });

    it("sees 6 silent minutes anywhere in the window, and not a gap of three", LONG, async () => {
      for (const from of [T0 - 1800, T0 - 1500, T0 - 1110, T0 - 600, T0 - 410]) {
        const s = await own();
        await feed(s, T0 - 1800, from, 600);
        await feed(s, from + 360, T0, 600);
        expect((await ask(s, T0)).state, String(from - T0)).toBe("short");
      }
      const s = await own();
      await feed(s, T0 - 1800, T0 - 900, 1500);
      await feed(s, T0 - 720, T0, 1500);
      expect((await ask(s, T0)).state).toBe("ready");
    });

    it("is worked out for the request's own second: with nothing new, an outage leaves the window as time goes on", LONG, async () => {
      const s = await own();
      await feed(s, T0 - 3600, T0 - 1710, 1);
      await feed(s, T0 - 1710, T0 - 1410, 600);
      await feed(s, T0 - 1410, T0, 1_000);
      // Rows of 600 from T0 - 1680: the window's first 5 minutes hold 7 of them at T0, 8 at T0 + 30 and 9 at T0 + 60.
      for (const [after, state] of [[0, "short"], [30, "short"], [60, "ready"], [91, "stale"], [0, "short"]] as const) expect((await ask(s, T0 + after)).state, String(after)).toBe(state);
    });

    it("costs a request a few hundred reads of the ring, however full it is: 60 at once read less than a twentieth of it", async () => {
      const s = await own();
      for (let t = T0 - 1800; t <= T0; t += 30) await at(s, t, Array.from({ length: 20_000 }, () => spot("Q0AA", "Q0RA", { band: "40m" })));
      const inner = s as unknown as { arrivedS: Uint32Array }, ring = inner.arrivedS;
      let reads = 0;
      inner.arrivedS = new Proxy(ring, { get: (a, k) => (reads++, Reflect.get(a, k, a)) });
      for (let i = 0; i < 60; i++) expect((await ask(s, T0)).state).toBe("ready");
      expect(reads / 60).toBeLessThan(750); // 31 + 3 searches of at most 21 reads
      expect(reads).toBeLessThan(s.stats().ringSpots / 20);
    }, 60_000);

    it("says stale, not short, when the feed has stopped", async () => {
      const s = await own();
      await feed(s, T0 - 1800, T0, 600);
      expect((await ask(s, T0 + 400)).state).toBe("stale");
    });
  });
});

describe("after a restart (promise 3)", () => {
  /** Two and a half hours of batches every 30 s, with the fixture's last 2 hours at the end. */
  async function history(s: BandStore) {
    for (let t = T0 - 9000; t < T0 - 7100; t += 30) await at(s, t, [spot(`Q0A${t % 7}`, "Q0RA"), spot("Q0DX", "Q0R1", { senderGrid: "QF56" })]);
    await fixture(s);
  }

  it("refills the window and the place table from the capture, then answers as before", async () => {
    // The live store has run since well before the history.
    now = (T0 - 4 * 3600) * 1000;
    const live = make();
    await live.load();
    await history(live);
    now = T0 * 1000 + 400;
    const ask = (st: BandStore) => st.windowInputs({ at: T0, call: "Q0OP", band: "20m", targets: ["Q0DX", "Q0NONE", "Q0R9"] });
    const want = await ask(live);
    expect(want.inputs.slice(0, 2)).toEqual([HAND, NOBODY]);
    // Q0R9's place (JO31) is from a spot 7,000 s back: in the reload, though outside the ring.
    expect(want.inputs[2]!.ops_near1500_n).toBe(ln(1 + 3));
    const fresh = make();
    await fresh.load();
    expect(await ask(fresh)).toEqual(want);
  });

  it("answers a call made during the reload only after it, from the whole window", async () => {
    now = (T0 - 4 * 3600) * 1000;
    const live = make();
    await live.load();
    await history(live);
    now = T0 * 1000 + 400;
    const q = { at: T0, call: "Q0OP", band: "20m", targets: ["Q0DX"] };
    const want = await live.windowInputs(q);
    let reads = 0, asked: Promise<unknown> | undefined;
    const watched: CaptureRows = {
      insert: (a, n, d) => rows.insert(a, n, d), oldest: () => rows.oldest(), delete: (a) => rows.delete(a), totalBytes: () => rows.totalBytes(),
      after: (a) => {
        if (++reads === 5) asked = fresh.windowInputs(q);
        return rows.after(a);
      },
    };
    const fresh = make({ rows: watched });
    await fresh.load();
    expect(asked).toBeDefined();
    expect(await asked).toEqual(want);
  });

  describe("with timers faked", () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });
    it("reports cold, rather than waiting on, a reload that has not settled after 10 seconds", async () => {
      now = T0 * 1000;
      await make().add([spot("Q0OP", "Q0RA")]);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const fresh = make();
      vi.spyOn(BandStore.prototype as unknown as { build: () => Promise<void> }, "build").mockImplementationOnce(() => new Promise(() => {}));
      void fresh.load();
      let got: unknown;
      void fresh.windowInputs({ at: T0, call: "Q0OP", band: "20m", targets: ["Q0DX"] }).then((v) => void (got = v));
      await vi.advanceTimersByTimeAsync(9_999);
      expect(got).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(got).toMatchObject({ state: "cold", inputs: [null] });
    });
  });

  it("reports cold until it has known every row for two hours, when the capture was empty", async () => {
    now = T0 * 1000;
    const s = make();
    await s.load();
    const ask = (Ti: number) => s.windowInputs({ at: Ti, call: "Q0OP", band: "20m", targets: ["Q0DX"] });
    for (let t = T0; t <= T0 + 7200; t += 60) await at(s, t, [spot("Q0OP", "Q0RA")]);
    // Every row whose second is after Ti - 7200 is known from Ti = T0 + 7199.
    expect((await ask(T0 + 7198)).state).toBe("cold");
    expect((await ask(T0 + 7199)).state).toBe("ready");
  });

  it("reports cold after a reload that failed part-way, until two hours of rows have come since", LONG, async () => {
    now = T0 * 1000;
    const live = make();
    await live.load();
    for (let t = T0; t < T0 + 3 * 3600; t += 60) await at(live, t, [spot("Q0OP", "Q0RA")]);
    let reads = 0;
    const failing: CaptureRows = {
      insert: (a, n, d) => rows.insert(a, n, d), oldest: () => rows.oldest(), delete: (a) => rows.delete(a), totalBytes: () => rows.totalBytes(),
      after: (a) => {
        if (++reads === 5) throw new Error("read failed");
        return rows.after(a);
      },
    };
    now = (T0 + 3 * 3600) * 1000;
    const fresh = make({ rows: failing });
    await expect(fresh.load()).rejects.toThrow("read failed");
    const ask = (Ti: number) => fresh.windowInputs({ at: Ti, call: "Q0OP", band: "20m", targets: ["Q0DX"] });
    expect((await ask(T0 + 3 * 3600)).state).toBe("cold");
    const from = T0 + 3 * 3600;
    for (let t = from; t <= from + 7200; t += 60) await at(fresh, t, [spot("Q0OP", "Q0RA")]);
    expect((await ask(from + 7198)).state).toBe("cold");
    expect((await ask(from + 7199)).state).toBe("ready");
  });

  describe("from the place snapshot (promises 1 to 3)", () => {
    const flat = Array.from({ length: 21 }, (_, i) => i / 20);
    const curves = { own: { weights: [0, 1, 1, 1], table: flat }, area: { weights: [0, 1, 1], table: flat } };
    /** Everything a restart shows: the window's answers, the pictures, the ring and the place table. */
    async function view(s: BandStore) {
      const ask = (Ti: number, call: string) => s.windowInputs({ at: Ti, call, band: "20m", targets: ["Q0DX", "Q0NONE", "Q0R9", "Q0A3", "Q0R1"] });
      return {
        inputs: [await ask(T0, "Q0OP"), await ask(T0, "Q0DX"), await ask(T0 - 60, "Q0OP"), await ask(T0 + 30, "Q0A1")],
        hears: await s.hearsYou(curves, { call: "Q0OP", grid: "FN31" }, "20m", "FT8", ["Q0RA", "Q0RB", "Q0DX", "Q0R2"]),
        heard: s.heard("Q0DX", 30),
        stats: s.stats(),
        places: (s as unknown as { places: Map<string, unknown> }).places,
      };
    }
    /** The capture, read through a log of the rows handed out. */
    const logged = (read: number[]): CaptureRows => ({
      insert: (a, n, d) => rows.insert(a, n, d), oldest: () => rows.oldest(), delete: (a) => rows.delete(a), totalBytes: () => rows.totalBytes(),
      after: (a) => {
        const r = rows.after(a);
        if (r) read.push(r.at);
        return r;
      },
    });
    /** The live store's run, saving its places as it goes; then the clock at the restart. */
    async function run() {
      now = (T0 - 4 * 3600) * 1000;
      const saved = new FakeSnapshot();
      const live = make({ snapshot: saved });
      await live.load();
      await history(live);
      now = T0 * 1000 + 400;
      return saved;
    }
    // The ring's first second at the restart: 1,800 s and the 5 s kept past it.
    const ringFrom = (T0 - 1804) * 1000;
    const full = async () => {
      const s = make();
      await s.load();
      return view(s);
    };

    it("saves the place table every 5 minutes of rows", async () => {
      const saved = await run();
      // After the first row, then each row 5 minutes or more after the last save: T0 - 9000
      // to T0 - 7200 every 300 s (7), then the fixture's T0 - 1800, - 1500, - 1000, - 400 and - 100.
      expect(saved.saved.length).toBe(12);
    });

    it("reads only the last 30 minutes after a fresh one, and gives exactly a full reload's window and places", async () => {
      const saved = await run();
      const want = await full();
      const read: number[] = [];
      events = [];
      const fresh = make({ rows: logged(read), snapshot: saved });
      await fresh.load();
      expect(await view(fresh)).toEqual(want);
      expect(want.inputs[0]!.inputs.slice(0, 2)).toEqual([HAND, NOBODY]);
      // Q0R9's place is from a spot 7,000 s back: from the snapshot, outside the ring.
      expect(want.inputs[0]!.inputs[2]!.ops_near1500_n).toBe(ln(1 + 3));
      // (The snapshot's own row is read once more, to check the capture still holds it.)
      expect([...new Set(read)].sort((a, b) => a - b)).toEqual(rows.rows.map((r) => r.at).filter((a) => a >= ringFrom));
      expect(events).toEqual([]);
    });

    it("gives a full reload's result from every snapshot the run saved, reading two hours only for those older than two hours", LONG, async () => {
      const saved = await run();
      const want = await full();
      let used = 0, fell = 0;
      for (const data of saved.saved) {
        const read: number[] = [];
        events = [];
        const fresh = make({ rows: logged(read), snapshot: { read: () => data, write() {} } });
        await fresh.load();
        expect(await view(fresh)).toEqual(want);
        if (events.includes("full-reload")) fell++;
        else {
          used++;
          // The ring's rows, and before them only rows after the snapshot's.
          expect([...new Set(read.filter((a) => a >= ringFrom))].sort((a, b) => a - b)).toEqual(rows.rows.map((r) => r.at).filter((a) => a >= ringFrom));
          expect(read[0]).toBeGreaterThan((T0 - 7200) * 1000);
        }
      }
      // The five fixture saves are inside two hours; the seven history saves are not.
      expect(used).toBe(5);
      expect(fell).toBe(7);
    });

    it("falls back to the full two-hour reload, with the same result, when the snapshot is missing, stale or unreadable", LONG, async () => {
      const saved = await run();
      const good = saved.read()!;
      const gz = async (text: string) => new Uint8Array(await new Response(new Blob([new TextEncoder().encode(text)]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
      const cases: [string, Uint8Array | undefined][] = [
        ["missing", undefined],
        ["stale", saved.saved[0]],
        ["not gzip", new Uint8Array([1, 2, 3, 4])],
        ["cut short", good.slice(0, good.length >> 1)],
        ["not JSON", await gz("{nope")],
        ["wrong shape", await gz(JSON.stringify({ v: 1, row: (T0 - 400) * 1000, knownFrom: 0, places: [["Q0DX", "x", 1, null, null]] }))],
        ["another version", await gz(JSON.stringify({ v: 2, row: (T0 - 400) * 1000, knownFrom: 0, places: [] }))],
      ];
      const want = await full();
      for (const [why, data] of cases) {
        const read: number[] = [];
        events = [];
        const fresh = make({ rows: logged(read), snapshot: { read: () => data, write() {} } });
        await fresh.load();
        expect(await view(fresh), why).toEqual(want);
        expect(read[0], why).toBeLessThan(ringFrom - 5000 * 1000);
        expect(events, why).toEqual(["full-reload"]);
      }
      // A snapshot whose row the capture no longer holds.
      rows.delete((T0 - 100) * 1000);
      const without = await full();
      events = [];
      const fresh = make({ snapshot: { read: () => good, write() {} } });
      await fresh.load();
      expect(await view(fresh)).toEqual(without);
      expect(events).toEqual(["full-reload"]);
    });

    it("has \"hears you\" back once the last 30 minutes are read", async () => {
      const saved = await run();
      const want = await full();
      const read: number[] = [];
      let readAtBuild = -1;
      const build = (BandStore.prototype as unknown as { build: () => Promise<void> }).build;
      const spy = vi.spyOn(BandStore.prototype as unknown as { build: () => Promise<void> }, "build").mockImplementation(function (this: BandStore, ...a: unknown[]) {
        if (readAtBuild < 0) readAtBuild = new Set(read).size;
        return (build as (...x: unknown[]) => Promise<void>).apply(this, a);
      });
      try {
        const fresh = make({ rows: logged(read), snapshot: saved });
        await fresh.load();
        expect(await fresh.hearsYou(curves, { call: "Q0OP", grid: "FN31" }, "20m", "FT8", ["Q0RA", "Q0RB", "Q0DX", "Q0R2"])).toEqual(want.hears);
      } finally {
        spy.mockRestore();
      }
      expect(readAtBuild).toBe(rows.rows.filter((r) => r.at >= ringFrom).length);
    });

    it("keeps a place last seen exactly two hours before the restart, as the full reload does", async () => {
      const saved = new FakeSnapshot();
      const s = await warm({ snapshot: saved });
      await at(s, T0 - 7200, [spot("Q0EDGE", "Q0RA", { senderGrid: "PM95" })]);
      await at(s, T0 - 600, [spot("Q0OP", "Q0RB")]);
      // The cut is now - 7,200 s to the millisecond: the edge row's own time.
      now = T0 * 1000;
      events = [];
      const fresh = make({ snapshot: saved });
      await fresh.load();
      const placesOf = (st: BandStore) => (st as unknown as { places: Map<string, unknown> }).places;
      expect(events).not.toContain("full-reload");
      expect(placesOf(fresh).has("Q0EDGE")).toBe(true);
      const whole = make();
      await whole.load();
      expect(placesOf(fresh)).toEqual(placesOf(whole));
    });

    it("keeps adding when the snapshot cannot be saved, and says so", async () => {
      now = T0 * 1000;
      const s = make({ snapshot: { read: () => undefined, write: () => { throw new Error("too big"); } } });
      await s.load();
      await at(s, T0, [spot("Q0OP", "Q0RA")]);
      await at(s, T0 + 400, [spot("Q0OP", "Q0RB")]);
      expect(s.stats().ringSpots).toBe(2);
      expect(events).toEqual(["full-reload", "snapshot-failed", "snapshot-failed"]);
    });
  });
});

describe("replaying the capture (promise 4: one implementation)", () => {
  it("gives, at each request's second and row, exactly the window the live store gave", LONG, async ({ signal }) => {
    // Loaded on an empty capture just before the first batch, as the replay will see it.
    now = (T0 - 3 * 3600) * 1000;
    const live = make({ maxRowSpots: 2 });
    await live.load();
    const calls = ["Q0OP", "Q0DX", "Q0R1", "Q0R2/P", "Q0R3"];
    const grids = ["JO21", "PM95", "FN42", "", "QF56", "JO62xx"];
    const bands = ["20m", "40m", "4m"];
    const asked: { at: number; call: string; band: string; targets: string[]; want: unknown }[] = [];
    let k = 0;
    const pick = <T>(xs: T[]) => xs[k++ % xs.length]!;
    // Three hours of uneven batches, some split over rows that straddle a second.
    for (let t = T0 - 3 * 3600, i = 0; t < T0; t += 17 + (i % 23), i++) {
      const batch = Array.from({ length: 1 + (i % 5) }, () =>
        spot(pick(calls), pick(calls), { band: pick(bands), senderGrid: pick(grids), receiverGrid: pick(grids), snrDb: (k % 41) - 25, mode: i % 7 === 0 ? "FT4" : "FT8" }));
      await at(live, t, batch, i % 3 === 0 ? 999 : i % 1000);
      if (i % 9 === 0) {
        const q = { at: Math.floor(now / 1000) + (i % 2), call: pick(calls), band: pick(bands), targets: [pick(calls), pick(calls), "Q0NONE"] };
        asked.push({ ...q, want: await live.windowInputs(q) });
      }
    }
    const states = asked.map((a) => (a.want as { state: string }).state);
    expect(states.filter((x) => x === "ready").length).toBeGreaterThan(10);
    expect(states).toContain("cold");

    // The replay: a new store over the same rows, its clock set to each request's second,
    // taking the rows up to the one the live store had when it answered.
    const replay = make({ maxRowSpots: 2 });
    for (const a of asked) {
      signal.throwIfAborted(); // out of time: the clock is the next test's
      now = a.at * 1000;
      const row = (a.want as { row: number }).row;
      await replay.follow(row);
      expect(await replay.windowInputs(a)).toEqual(a.want);
    }
  });

  it("gives the hand-worked values when replayed", async () => {
    const s = await warm();
    // So the capture is known from more than two hours before Ti.
    await at(s, T0 - 7300, [spot("Q0ZZ", "Q0RZ")]);
    await fixture(s);
    now = T0 * 1000;
    const replay = make();
    await replay.follow((T0 - 10) * 1000);
    const got = await replay.windowInputs({ at: T0, call: "Q0OP", band: "20m", targets: ["Q0DX", "Q0NONE"] });
    expect(got).toEqual({ state: "ready", row: (T0 - 10) * 1000, inputs: [HAND, NOBODY] });
  });
});

describe("hears you reads 25 minutes only (promise 2)", () => {
  const flat = Array.from({ length: 21 }, (_, i) => i / 20);
  const curves = { own: { weights: [0, 1, 1, 1], table: flat }, area: { weights: [0, 1, 1], table: flat } };
  const me = { call: "Q0OP", grid: "FN31" };
  const targets = ["Q0RA", "Q0RB", "Q0RC", "Q0X1"];
  const older = () => [spot("Q0OP", "Q0RA"), spot("Q0X1", "Q0RB"), spot("Q0X2", "Q0RC", { senderGrid: "JO21" })];
  const newer = () => [spot("Q0OP", "Q0RB"), spot("Q0X1", "Q0RA"), spot("Q0X3", "Q0RA", { senderGrid: "PM95" })];
  const want = (spots: Spot[]) => {
    const pic = summarise(spots.map((x) => ({ sender: base(x.senderCall), receiver: base(x.receiverCall), senderCell: cell(x.senderGrid), receiverCell: cell(x.receiverGrid) })), false);
    return targets.map((dx) => hearsYou(pic, curves, { call: "Q0OP", cell: cell(me.grid) }, dx));
  };

  it("leaves out spots 25 to 30 minutes old, which the window still holds", async () => {
    const s = await warm();
    const a = older(), b = newer();
    await at(s, T0 - 26 * 60, a);
    await at(s, T0, b);
    expect(await s.hearsYou(curves, me, "20m", "FT8", targets)).toEqual(want(b));
    expect(await s.hearsYou(curves, me, "20m", "FT8", targets)).not.toEqual(want([...a, ...b]));
    expect((await s.windowInputs({ at: T0, call: "Q0OP", band: "20m", targets: ["Q0DX"] })).inputs[0]!.ops_snr_med).toBe(-10);
    expect(s.stats().hotSpots).toBe(3);
    expect(s.stats().ringSpots).toBe(6);
  });

  it("after a reload, reads the rows of the last 25 minutes to the millisecond, as before", async () => {
    const s = await warm();
    const a = older(), b = newer(), c = [spot("Q0X4", "Q0RC", { senderGrid: "QF56" })];
    await at(s, T0 - 1500, a, 1);
    await at(s, T0 - 1500, b, 2);
    await at(s, T0, c);
    now = T0 * 1000 + 2;
    const fresh = make();
    await fresh.load();
    expect(await fresh.hearsYou(curves, me, "20m", "FT8", targets)).toEqual(want([...b, ...c]));
    expect(fresh.stats().hotSpots).toBe(4);
    expect(fresh.stats().ringSpots).toBe(7);
  });
});

describe("a request's work in a burst", () => {
  it("reads what the operator and the asked stations sent, each station once until the window moves, never the ring", LONG, async () => {
    const s = await warm();
    const asked = Array.from({ length: 100 }, (_, i) => `Q0A${i}`), sent = (n: number) => asked.flatMap((c) => Array.from({ length: n }, (_, i) => spot(c, `Q0R${i}`)));
    await at(s, T0 - 60, [...Array.from({ length: 20_000 }, (_, i) => spot(`Q0Z${i % 900}`, `Q0A${i % 100}`)), ...sent(5), ...Array.from({ length: 7 }, (_, i) => spot("Q0OP", `Q0R${i}`))]);
    const burst = async () => {
      const before = s.sentSpotsRead;
      const got = await Promise.all(Array.from({ length: 60 }, () => s.windowInputs({ at: Math.floor(now / 1000), call: "Q0OP", band: "20m", targets: asked })));
      for (const g of got) expect(g).toEqual(got[0]);
      return { read: s.sentSpotsRead - before, n30: Math.round(Math.expm1(got[0]!.inputs[0]!.dxs_n30!)) };
    };
    expect(await burst()).toEqual({ read: 100 * 5 + 60 * 7, n30: 5 });
    now += 20_000;
    expect(await burst()).toEqual({ read: 60 * 7, n30: 5 });
    await at(s, T0 - 30, sent(6));
    expect(await burst()).toEqual({ read: 100 * 11 + 60 * 7, n30: 6 });
  });

  it("gives what a pass over every spot gives, while the ring goes round and names are dropped", LONG, async () => {
    const s = await warm({ maxHotSpots: 300, maxNames: 20 });
    const all: { s: number; x: Spot }[] = [];
    let seed = 1;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const calls = ["Q0A", "Q0B", "Q0B/P", "Q0C", "Q0D", "Q0E/QRP"], mid = (xs: number[]) => {
      const v = [...xs].sort((a, b) => a - b), m = v.length >> 1;
      return v.length ? (v.length % 2 ? v[m]! : (v[m - 1]! + v[m]!) / 2) : null;
    };
    for (let k = 0; k < 60; k++) {
      const sec = T0 + k * 290, batch = Array.from({ length: 25 + rnd(15) }, () => spot(calls[rnd(6)]!, rnd(4) ? `Q0R${k % 7}${rnd(30)}` : calls[rnd(6)]!, { band: rnd(3) ? "20m" : "40m", mode: ["FT8", "FT4", "WSPR"][rnd(3)]!, snrDb: rnd(40) - 25 }));
      await at(s, sec, batch);
      all.push(...batch.map((x) => ({ s: sec, x })));
      for (const [Ti, band] of [[sec, "20m"], [sec, "40m"], [sec + 45, "20m"], [sec + 80, "40m"]] as const) {
        const got = await s.windowInputs({ at: Ti, call: "Q0B", band, targets: ["Q0A", "Q0B", "Q0E", "Q0R11"] });
        expect(got.state).toBe("ready");
        const on = all.filter(({ s: t, x }) => t > Ti - 1800 && x.band === band && x.mode !== "WSPR"), mine = on.filter(({ x }) => base(x.senderCall) === "Q0B");
        ["Q0A", "Q0B", "Q0E", "Q0R11"].forEach((dx, i) => {
          const heard = mine.filter(({ x }) => base(x.receiverCall) === dx).map(({ x }) => x.snrDb), sent = on.filter(({ x }) => base(x.senderCall) === dx);
          expect(got.inputs[i]).toMatchObject({
            ops_snr_med: mid(mine.map(({ x }) => x.snrDb)), dx_heard_me30: heard.length ? 1 : 0, dx_heard_me_snr: heard.length ? Math.max(...heard) : null,
            dxs_snr_med: mid(sent.filter(({ s: t }) => t > Ti - 900).map(({ x }) => x.snrDb)), dxs_n30: Math.log1p(new Set(sent.map(({ x }) => x.receiverCall)).size),
          });
        });
      }
    }
    expect(all.length).toBeGreaterThan(1_500);
    // Stations whose spots have all left are let go.
    await at(s, now / 1000 + 1900, [spot("Q0NEW", "Q0RA")]);
    expect([...(s as unknown as { lastSent: Map<string, number> }).lastSent.keys()]).toEqual(["Q0NEW"]);
  });
});
