// The station report card's model (decisions 161 and 170): report dB = the path's mean that
// hour (band, sender field, receiver field) + the sender's offset + the receiver's offset.
// Every world here is made up, with Q-prefixed calls, which no country is given.
import { describe, expect, it } from "vitest";
import {
  BANDS,
  FLOORS,
  HourBuilder,
  MINIMUMS,
  MIN_JUDGED,
  PASSES,
  bearing,
  cardParts,
  checkCoverage,
  checkDayNight,
  checkDirection,
  checkNextDay,
  decodeHour,
  encodeHour,
  fit,
  gridCode,
  judge,
  measurePlusMinus,
  pooled,
  profiles,
  sunElevation,
  type HourTable,
  type Hours,
  type SpotRow,
  type StationModel,
} from "../src/station-model";

/** A small fixed random sequence (mulberry32), so a world is the same on every machine. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const GRIDS = ["FN42", "JO31", "EM12", "PM95", "QF56", "GG66", "KP20"];
const H0 = 1_796_342_400; // a UTC midnight
const WORLD_BANDS = ["20m", "40m"];

interface World {
  calls: string[];
  grids: string[];
  /** True offsets, [station][band], integers. */
  S: number[][];
  H: number[][];
  hours: SpotRow[][];
}

/**
 * Stations spread over the grids; every hour each path gets its own integer mean and each
 * sender-receiver pair is heard with probability p. With noise 0 every report is exactly
 * path + S + H. `boost` adds dB to one sender's reports at receivers in the given grids.
 */
function world(seed: number, o: { stations?: number; hours?: number; from?: number; noise?: number; p?: number; boost?: { station: number; grids: string[]; db: number } } = {}): World {
  const r = random(seed);
  const n = o.stations ?? 63, nh = o.hours ?? 24, from = o.from ?? 0, p = o.p ?? 0.5, noise = o.noise ?? 0;
  const calls = Array.from({ length: n }, (_, i) => `Q${i % 10}${String.fromCharCode(65 + Math.floor(i / 10))}${"ABCDEFGHIJ"[i % 10]}`);
  const grids = calls.map((_, i) => GRIDS[i % GRIDS.length]!);
  const S = calls.map(() => WORLD_BANDS.map(() => Math.floor(r() * 13) - 6));
  const H = calls.map(() => WORLD_BANDS.map(() => Math.floor(r() * 11) - 5));
  const pr = random(seed + 1);
  const hours: SpotRow[][] = [];
  for (let h = from; h < from + nh; h++) {
    const path = new Map<string, number>();
    const spots: SpotRow[] = [];
    for (let b = 0; b < WORLD_BANDS.length; b++)
      for (let s = 0; s < n; s++)
        for (let q = 0; q < n; q++) {
          if (s === q || pr() >= p) continue;
          const key = `${b}|${h}|${grids[s]}|${grids[q]}`;
          const m = path.get(key) ?? path.set(key, Math.floor(pr() * 21) - 20).get(key)!;
          const extra = o.boost && o.boost.station === s && o.boost.grids.includes(grids[q]!) ? o.boost.db : 0;
          const e = noise ? Math.round((pr() * 2 - 1) * noise) : 0;
          spots.push({ band: WORLD_BANDS[b]!, mode: "FT8", senderCall: calls[s]!, receiverCall: calls[q]!, senderGrid: grids[s]!, receiverGrid: grids[q]!, snrDb: m + S[s]![b]! + H[q]![b]! + extra + e, rxTime: H0 + h * 3600 + 7 });
        }
    hours.push(spots);
  }
  return { calls, grids, S, H, hours };
}

function tables(w: World): HourTable[] {
  return w.hours.map((spots) => {
    const b = new HourBuilder(Math.floor(spots[0]!.rxTime / 3600) * 3600, "FT8");
    for (const s of spots) b.add(s);
    return b.table();
  });
}
const source = (ts: HourTable[]): Hours => (visit) => ts.forEach(visit);

const at = (m: StationModel, call: string, band: string) => m.index.get(call)! * BANDS.length + (BANDS as readonly string[]).indexOf(band);

/** Offsets less their mean over the stations of the same field and band: what the model can know. */
function centred(values: (call: string, band: number) => number, w: World) {
  const out = new Map<string, number>();
  for (let b = 0; b < WORLD_BANDS.length; b++)
    for (const g of new Set(w.grids)) {
      const members = w.calls.filter((_, i) => w.grids[i] === g);
      const mean = members.reduce((a, c) => a + values(c, b), 0) / members.length;
      for (const c of members) out.set(`${c}|${b}`, values(c, b) - mean);
    }
  return out;
}
function worstGap(m: StationModel, w: World, which: "S" | "H") {
  const got = centred((c, b) => (which === "S" ? m.sending : m.hearing)[at(m, c, WORLD_BANDS[b]!)]!, w);
  const want = centred((c, b) => w[which][w.calls.indexOf(c)]![b]!, w);
  let worst = 0;
  for (const [k, v] of want) worst = Math.max(worst, Math.abs(v - got.get(k)!));
  return worst;
}

describe("hour tables", () => {
  it("keep one row per band, sender and receiver, with the sum and count of reports and the first grids", () => {
    const b = new HourBuilder(H0, "FT8");
    const spot = (o: Partial<SpotRow>): SpotRow => ({ band: "20m", mode: "FT8", senderCall: "Q1AA", receiverCall: "Q2BB", senderGrid: "FN42ab", receiverGrid: "JO31", snrDb: -10, rxTime: H0 + 100, ...o });
    expect(b.add(spot({}))).toBe(true);
    expect(b.add(spot({ snrDb: -4, rxTime: H0 + 50, senderGrid: "FN31" }))).toBe(true); // earlier: its grid is the first
    expect(b.add(spot({ senderCall: "q1aa/p", snrDb: -1, rxTime: H0 + 200 }))).toBe(true); // the same station
    expect(b.add(spot({ band: "40m" }))).toBe(true);
    expect(b.add(spot({ band: "2m" }))).toBe(false);
    expect(b.add(spot({ receiverGrid: "" }))).toBe(false);
    expect(b.add(spot({ senderGrid: "ZZ99" }))).toBe(false);
    expect(b.add(spot({ snrDb: null }))).toBe(false);
    expect(b.add(spot({ receiverCall: "" }))).toBe(false);
    expect(b.add(spot({ rxTime: H0 + 3600 }))).toBe(false); // the next hour
    const t = decodeHour(encodeHour(b.table()));
    expect(t.hour).toBe(H0);
    expect(t.mode).toBe("FT8");
    expect(t.calls).toEqual(["Q1AA", "Q2BB"]);
    // Rows in order of sender, receiver and band.
    expect([...t.band]).toEqual([BANDS.indexOf("40m"), BANDS.indexOf("20m")]);
    expect([...t.sender]).toEqual([0, 0]);
    expect([...t.receiver]).toEqual([1, 1]);
    expect([...t.snrSum]).toEqual([-10, -15]);
    expect([...t.count]).toEqual([1, 3]);
    expect([...t.senderGrid]).toEqual([gridCode("FN42")!, gridCode("FN31")!]);
    expect([...t.receiverGrid]).toEqual([gridCode("JO31")!, gridCode("JO31")!]);
  });

  it("refuse and count a call that is not letters, digits and slashes once the station rule has run", () => {
    // The receiver's call is free text from its reporting program, and the stored table joins calls with "\n".
    const b = new HourBuilder(H0, "FT8");
    const spot = (o: Partial<SpotRow>): SpotRow => ({ band: "20m", mode: "FT8", senderCall: "Q1AA", receiverCall: "Q2BB", senderGrid: "FN42", receiverGrid: "JO31", snrDb: -10, rxTime: H0 + 100, ...o });
    expect(b.add(spot({ receiverCall: "Q2BB\nQ3CC" }))).toBe(false);
    expect(b.add(spot({ senderCall: "Q1 AA" }))).toBe(false);
    expect(b.add(spot({ receiverCall: "Q2BB-1" }))).toBe(true); // the station rule drops the suffix first
    expect(b.add(spot({}))).toBe(true);
    // A hyphen the station rule leaves is junk: a trailing one, a bare one, one inside a call
    // ("Q1-AA-1" becomes "Q1-AA"; "Q1-AA" itself becomes "Q1", its "-AA" read as a suffix).
    for (const c of ["Q1AA-", "-", "--", "Q1-AA-1"]) expect(b.add(spot({ senderCall: c }))).toBe(false);
    expect(b.refused).toEqual({ call: 6, db: 0 });
    expect(decodeHour(encodeHour(b.table())).calls).toEqual(["Q1AA", "Q2BB"]);
    // The capability study's rule keeps a skimmer's suffix; its reproduction passes the pattern that keeps the hyphen.
    const kept = new HourBuilder(H0, "FT8", (c) => c, Infinity, /^[A-Z0-9/-]+$/);
    expect(kept.add(spot({ receiverCall: "Q2BB-1" }))).toBe(true);
    expect(kept.add(spot({ receiverCall: "Q1-AA" }))).toBe(true);
    expect(kept.refused).toEqual({ call: 0, db: 0 });
    // The identity alone does not let a hyphen through.
    const identityOnly = new HourBuilder(H0, "FT8", (c) => c);
    for (const c of ["Q2BB-1", "Q1-AA", "Q1AA-", "-"]) expect(identityOnly.add(spot({ receiverCall: c }))).toBe(false);
    expect(identityOnly.refused).toEqual({ call: 4, db: 0 });
  });

  it("refuse and count a dB report that is not a whole number from -60 to +60", () => {
    const b = new HourBuilder(H0, "FT8");
    const spot = (snrDb: number): SpotRow => ({ band: "20m", mode: "FT8", senderCall: "Q1AA", receiverCall: "Q2BB", senderGrid: "FN42", receiverGrid: "JO31", snrDb, rxTime: H0 + 100 });
    for (const db of [1e6, 2.5, NaN, 61, -61, Infinity]) expect(b.add(spot(db))).toBe(false);
    for (const db of [60, -60]) expect(b.add(spot(db))).toBe(true);
    expect(b.refused).toEqual({ call: 0, db: 6 });
    expect([...b.table().snrSum]).toEqual([0]);
    // The capability study kept any whole number; its reproduction may too.
    const wide = new HourBuilder(H0, "FT8", undefined, Infinity);
    expect(wide.add(spot(-90))).toBe(true);
    expect(wide.add(spot(2.5))).toBe(false);
    expect(wide.refused).toEqual({ call: 0, db: 1 });
  });

  it("are refused on reading when a row names a call the table does not have", () => {
    const b = new HourBuilder(H0, "FT8");
    b.add({ band: "20m", mode: "FT8", senderCall: "Q1AA", receiverCall: "Q2BB", senderGrid: "FN42", receiverGrid: "JO31", snrDb: -10, rxTime: H0 + 100 });
    const bad = (column: "sender" | "receiver") => {
      const t = b.table();
      t[column][0] = t.calls.length;
      return () => decodeHour(encodeHour(t));
    };
    expect(bad("sender")).toThrow(/call/);
    expect(bad("receiver")).toThrow(/call/);
  });

  it("code a grid as field and square", () => {
    expect(gridCode("AA00")).toBe(0);
    expect(gridCode("fn42xx")).toBe((5 * 18 + 13) * 100 + 42);
    expect(gridCode("RR99")).toBe((17 * 18 + 17) * 100 + 99);
    expect(gridCode("SA00")).toBeUndefined();
    expect(gridCode("FN4")).toBeUndefined();
  });
});

describe("promise 1: the fit recovers known offsets", () => {
  it("exactly, run to convergence on a world with no noise", () => {
    const w = world(1);
    const m = fit(source(tables(w)), { iterations: 400, shrink: 0 });
    expect(worstGap(m, w, "S")).toBeLessThan(0.01);
    expect(worstGap(m, w, "H")).toBeLessThan(0.01);
    // 400 rounds: about 1.7 s on a desktop, over 5 s on a busy CI runner.
  }, 30_000);

  it("within 0.3 dB with the study's settings (4 rounds, shrink 5) on a world with ±3 dB of noise", () => {
    const w = world(2, { noise: 3 });
    const m = fit(source(tables(w)));
    expect(worstGap(m, w, "S")).toBeLessThan(0.3);
    expect(worstGap(m, w, "H")).toBeLessThan(0.3);
    // Counts are pair-hours in paths of 10+ pairs.
    expect(m.sendingN[at(m, w.calls[0]!, "20m")]).toBeGreaterThan(300);
  });
});

/** The capability study's fit, over every row of every hour held at once. */
function inMemoryFit(ts: HourTable[], iterations = 4, k = 5) {
  const index = new Map<string, number>();
  const si: number[] = [], ri: number[] = [], ci: number[] = [], y: number[] = [];
  let cells = 0;
  for (const t of ts) {
    const g = t.calls.map((c) => index.get(c) ?? index.set(c, index.size).get(c)!);
    const key = (i: number) => (t.band[i]! * 324 + Math.floor(t.senderGrid[i]! / 100)) * 324 + Math.floor(t.receiverGrid[i]! / 100);
    const size = new Map<number, number>();
    for (let i = 0; i < t.band.length; i++) size.set(key(i), (size.get(key(i)) ?? 0) + 1);
    const id = new Map<number, number>();
    for (let i = 0; i < t.band.length; i++) {
      if (size.get(key(i))! < 10) continue;
      ci.push(id.get(key(i)) ?? id.set(key(i), cells++).get(key(i))!);
      si.push(g[t.sender[i]!]! * BANDS.length + t.band[i]!);
      ri.push(g[t.receiver[i]!]! * BANDS.length + t.band[i]!);
      y.push(Math.fround(t.snrSum[i]! / t.count[i]!));
    }
  }
  const K = index.size * BANDS.length;
  const S = new Float64Array(K), H = new Float64Array(K), nS = new Float64Array(K), nH = new Float64Array(K), nc = new Float64Array(cells);
  for (let i = 0; i < y.length; i++) nS[si[i]!]!++, nH[ri[i]!]!++, nc[ci[i]!]!++;
  const means = () => {
    const m = new Float64Array(cells);
    for (let i = 0; i < y.length; i++) m[ci[i]!]! += y[i]! - S[si[i]!]! - H[ri[i]!]!;
    return m.map((v, c) => Math.fround(v / nc[c]!));
  };
  for (let it = 0; it < iterations; it++) {
    const m = means();
    const a = new Float64Array(K), b = new Float64Array(K);
    for (let i = 0; i < y.length; i++) a[si[i]!]! += y[i]! - m[ci[i]!]! - H[ri[i]!]!;
    for (let j = 0; j < K; j++) S[j] = Math.fround(a[j]! / (nS[j]! + k));
    for (let i = 0; i < y.length; i++) b[ri[i]!]! += y[i]! - m[ci[i]!]! - S[si[i]!]!;
    for (let j = 0; j < K; j++) H[j] = Math.fround(b[j]! / (nH[j]! + k));
  }
  return { index, S, H, nS, nH };
}

describe("promise 2: streaming one hour at a time", () => {
  it("gives the offsets of the fit that holds every row at once", () => {
    const ts = tables(world(3, { noise: 4, p: 0.4 }));
    const m = fit(source(ts));
    const want = inMemoryFit(ts);
    expect(m.calls.length).toBe(want.index.size);
    for (const [c, i] of want.index)
      for (const b of WORLD_BANDS) {
        const j = i * BANDS.length + (BANDS as readonly string[]).indexOf(b);
        expect(m.sending[at(m, c, b)]).toBeCloseTo(want.S[j]!, 4);
        expect(m.hearing[at(m, c, b)]).toBeCloseTo(want.H[j]!, 4);
        expect(m.sendingN[at(m, c, b)]).toBe(want.nS[j]);
        expect(m.hearingN[at(m, c, b)]).toBe(want.nH[j]);
      }
  });

  it("holds no hour: a source that reuses one buffer for every hour, and spoils it after, gives the same fit", () => {
    const ts = tables(world(4, { noise: 2 }));
    const rows = Math.max(...ts.map((t) => t.band.length));
    const cols = ["band", "sender", "receiver", "snrSum", "count", "senderGrid", "receiverGrid"] as const;
    const one = { band: new Uint8Array(rows), sender: new Uint32Array(rows), receiver: new Uint32Array(rows), snrSum: new Int32Array(rows), count: new Uint16Array(rows), senderGrid: new Uint16Array(rows), receiverGrid: new Uint16Array(rows) };
    const reused: Hours = (visit) => {
      for (const t of ts) {
        const n = t.band.length, calls = [...t.calls];
        for (const k of cols) one[k].set(t[k]);
        visit({ hour: t.hour, mode: t.mode, calls, band: one.band.subarray(0, n), sender: one.sender.subarray(0, n), receiver: one.receiver.subarray(0, n), snrSum: one.snrSum.subarray(0, n), count: one.count.subarray(0, n), senderGrid: one.senderGrid.subarray(0, n), receiverGrid: one.receiverGrid.subarray(0, n) });
        for (const k of cols) one[k].fill(7);
        calls.fill("Q9ZZ");
      }
    };
    const a = fit(source(ts)), b = fit(reused);
    expect([...b.sending]).toEqual([...a.sending]);
    expect([...b.hearing]).toEqual([...a.hearing]);
  });

});

describe("promise 4: the daily checks (decision 170)", () => {
  it("next-day error cut: the figure, and the 10% floor", () => {
    expect(FLOORS.nextDayCut).toBe(0.1);
    // The balance's mutual-pair check (decision 208): 65%, where a balance that means nothing holds about half the time.
    expect(FLOORS.balance).toBe(0.65);
    expect([PASSES.balance(0.65), PASSES.balance(0.649)]).toEqual([true, false]);
    expect(checkNextDay({ rows: 100, senders: 5, before: 100, after: 85 })).toEqual({ figure: 0.15, n: 100, pass: true });
    expect(checkNextDay({ rows: 100, senders: 5, before: 100, after: 95 })).toEqual({ figure: expect.closeTo(0.05, 9), n: 100, pass: false });
    expect(checkNextDay({ rows: 0, senders: 0, before: 0, after: 0 })).toEqual({ figure: null, n: 0, pass: false });
  });

  it("next-day error cut on a world: the offsets cut the error when stations stay the same, and not when they change", () => {
    const fitted = fit(source(tables(world(6, { noise: 3 }))));
    const same = judge(source(tables(world(6, { noise: 3, hours: 30 })).slice(24)), fitted);
    expect(same.rows).toBeGreaterThan(1000);
    expect(checkNextDay(same).pass).toBe(true);
    const changed = judge(source(tables(world(99, { noise: 3, hours: 6 }))), fitted); // same calls, new offsets
    expect(checkNextDay(changed).pass).toBe(false);
  });

  it("next-day error cut counts only rows whose two stations have 30+ pair-hours", () => {
    const fitted = fit(source(tables(world(7, { hours: 1, p: 0.3 }))));
    const later = source(tables(world(7, { hours: 2, p: 0.3 })).slice(1));
    expect(judge(later, fitted).rows).toBe(0);
    expect(judge(later, fitted, { minPairs: 1 }).rows).toBeGreaterThan(1000);
  });

  it("± measured as the range 8 in 10 stations stayed inside, by pair-hours, and its coverage floor of 75-85%", () => {
    const n = 100;
    const earlier = Float32Array.from({ length: n }, (_, i) => i / 10);
    const later = Float32Array.from({ length: n }, (_, i) => i / 10 + (i % 10) * 0.5); // changes 0, 0.5 .. 4.5 dB
    const counts = new Uint32Array(n).fill(60);
    const pm = measurePlusMinus({ value: earlier, n: counts }, { value: later, n: counts });
    expect(pm[0]).toBeCloseTo(3.5, 5); // the 50-99 class: 80% changed 3.5 dB or less
    expect(pm.slice(1)).toEqual([null, null, null]);
    const inside = (shift: number) => checkCoverage({ value: earlier, n: counts }, { value: Float32Array.from(earlier, (v, i) => v + (i % 10 < shift ? 1 : 5)), n: counts }, [2, null, null, null]);
    expect(inside(8)).toEqual({ figure: 0.8, n: 100, held: 80, pass: true });
    expect(inside(9)).toEqual({ figure: 0.9, n: 100, held: 90, pass: false });
    expect(inside(5)).toEqual({ figure: 0.5, n: 100, held: 50, pass: false });
    // Station-bands under 50 pair-hours in either window are not judged.
    const few = checkCoverage({ value: earlier, n: new Uint32Array(n).fill(49) }, { value: earlier, n: counts }, [2, null, null, null]);
    expect(few).toEqual({ figure: null, n: 0, held: 0, pass: false });
  });

  it("direction: patterns of 6+ dB that held, and the 80% floor", () => {
    // Ten sender-bands, 8 sectors each. Fit window: sector 0 is 8 dB above sector 4 for all ten.
    const prof = (n: number, sec: (k: number, s: number) => number) => {
      const sum = new Float64Array(10 * 8), cnt = new Uint32Array(10 * 8);
      for (let k = 0; k < 10; k++) for (let s = 0; s < 8; s++) (cnt[k * 8 + s] = n), (sum[k * 8 + s] = sec(k, s) * n);
      return { sum, n: cnt };
    };
    const fitP = prof(25, (_, s) => (s === 0 ? 4 : s === 4 ? -4 : 0));
    const held = (k: number) => prof(12, (j, s) => (s === 0 ? (j < k ? 2 : -2) : s === 4 ? (j < k ? -2 : 2) : 0));
    expect(checkDirection(fitP, held(9))).toEqual({ figure: 0.9, n: 10, held: 9, pass: true });
    expect(checkDirection(fitP, held(7))).toEqual({ figure: 0.7, n: 10, held: 7, pass: false });
    // Best and worst sectors seen fewer than 10 times on the judged day are not judged.
    expect(checkDirection(fitP, prof(9, () => 0))).toEqual({ figure: null, n: 0, held: 0, pass: false });
    // Sectors under 20 pair-hours do not count, and 4+ sectors are needed.
    const thin = { sum: fitP.sum, n: fitP.n.map((v, i) => (i % 8 < 5 ? 19 : v)) };
    expect(checkDirection(thin, held(9)).n).toBe(0);
    // A spread under 6 dB is no pattern.
    expect(checkDirection(prof(25, (_, s) => (s === 0 ? 2.9 : s === 4 ? -2.9 : 0)), held(9)).n).toBe(0);
  });

  it("day against night: differences of 3+ dB that held, and the 80% floor", () => {
    // Ten receiver-bands; [day, night] each.
    const dn = (n: number, diff: (k: number) => number) => {
      const sum = new Float64Array(20), cnt = new Uint32Array(20).fill(n);
      for (let k = 0; k < 10; k++) (sum[k * 2] = (diff(k) / 2) * n), (sum[k * 2 + 1] = (-diff(k) / 2) * n);
      return { sum, n: cnt };
    };
    const fitDN = dn(120, (k) => (k < 5 ? -4 : 4)); // five worse by day, five worse by night
    expect(checkDayNight(fitDN, dn(100, (k) => (k === 0 ? 1 : k < 5 ? -1 : 1)))).toEqual({ figure: 0.9, n: 10, held: 9, pass: true });
    expect(checkDayNight(fitDN, dn(100, (k) => (k < 3 ? 1 : k < 5 ? -1 : 1)))).toEqual({ figure: 0.7, n: 10, held: 7, pass: false });
    // Under 100 pair-hours by day or by night, in either window: not judged.
    expect(checkDayNight(fitDN, dn(99, () => -1))).toEqual({ figure: null, n: 0, held: 0, pass: false });
    // Under 3 dB: no difference to hold.
    expect(checkDayNight(dn(120, () => 2.9), dn(100, () => 1)).n).toBe(0);
  });

  it("a check judges at least 100 items (direction, day and night, the balance's mutual pairs) or 250 (coverage), or is withheld", () => {
    expect(MIN_JUDGED).toEqual({ direction: 100, dayNight: 100, coverage: 250, balance: 100 });
    const passes = (f: number) => f >= 0.8;
    for (const min of [MIN_JUDGED.direction, MIN_JUDGED.coverage]) {
      expect(pooled({ held: min, n: min }, [], min, passes)).toEqual({ figure: 1, n: min, held: min, pass: true, runs: 1 });
      expect(pooled({ held: min - 1, n: min - 1 }, [], min, passes)).toEqual({ figure: 1, n: min - 1, held: min - 1, pass: false, runs: 1, why: "too few to judge" });
    }
    // Enough today: earlier runs are not pooled, and a figure under its floor fails as before.
    expect(pooled({ held: 70, n: 100 }, [{ held: 900, n: 900 }], 100, passes)).toEqual({ figure: 0.7, n: 100, held: 70, pass: false, runs: 1 });
  });

  it("a thin check pools the last 7 daily runs (today and the 6 before), most recent first, and is withheld if still short", () => {
    const passes = (f: number) => f >= 0.8;
    const earlier = Array.from({ length: 7 }, () => ({ held: 14, n: 15 }));
    // 10 today + 6 x 15 = 100: lifted over the minimum.
    expect(pooled({ held: 10, n: 10 }, earlier, 100, passes)).toEqual({ figure: 94 / 100, n: 100, held: 94, pass: true, runs: 7 });
    // 9 today + 6 x 15 = 99: the seventh earlier run is not taken, so still short.
    expect(pooled({ held: 9, n: 9 }, earlier, 100, passes)).toMatchObject({ n: 99, pass: false, runs: 7, why: "too few to judge" });
    expect(pooled({ held: 0, n: 0 }, [], 100, passes)).toEqual({ figure: null, n: 0, held: 0, pass: false, runs: 1, why: "too few to judge" });
  });

  it("profiles find a sender that is stronger toward some receivers, by sector", () => {
    const w = world(8, { noise: 1, boost: { station: 0, grids: ["JO31"], db: 8 } });
    const ts = tables(w);
    const m = fit(source(ts));
    const p = profiles(source(ts), m);
    const k = at(m, w.calls[0]!, "20m");
    const toward = Math.floor(bearing(gridCode(w.grids[0]!)!, gridCode("JO31")!) / 45);
    const mean = (s: number) => p.sector.sum[k * 8 + s]! / p.sector.n[k * 8 + s]!;
    const seen = [0, 1, 2, 3, 4, 5, 6, 7].filter((s) => p.sector.n[k * 8 + s]! > 0);
    expect(seen.length).toBeGreaterThanOrEqual(4);
    for (const s of seen) if (s !== toward) expect(mean(toward)).toBeGreaterThan(mean(s) + 3);
  });

  it("profiles count a receiver's reports of senders the model never saw by day and night, as the study did", () => {
    const later = source(tables(world(9, { stations: 63 })));
    const few = fit(source(tables(world(9, { stations: 40 })))), all = fit(later);
    const call = world(9).calls[0]!;
    const dn = (m: StationModel) => {
      const p = profiles(later, m).dayNight, k = at(m, call, "20m");
      return p.n[k * 2]! + p.n[k * 2 + 1]!;
    };
    expect(dn(all)).toBeGreaterThan(0);
    expect(dn(few)).toBe(dn(all));
  });

  it("sun elevation by the study's simple formula", () => {
    const noon = Date.UTC(2026, 11, 21, 12) / 1000;
    expect(sunElevation(gridCode("JN00")!, noon)).toBeCloseTo(90 - 40.5 - 23.4, 0);
    expect(sunElevation(gridCode("JN00")!, noon - 12 * 3600)).toBeLessThan(-60);
  });
});

describe("promise 5: below each minimum of decision 170, not enough data", () => {
  const sectors = (n: number[], v: number[] = [3, -3, 0, 0, 0, 0, 0, 0]) => n.map((c, i) => ({ sum: v[i]! * c, n: c }));
  const full = {
    sending: { value: 2, n: 50 },
    hearing: { value: -1, n: 50 },
    sectors: sectors([20, 20, 20, 20, 0, 0, 0, 0]),
    day: { sum: -400, n: 100 },
    night: { sum: 0, n: 100 },
    hours: Array.from({ length: 24 }, (_, h) => ({ sum: h === 3 ? -140 : 0, n: h < 12 ? 20 : 0 })),
    areaStations: 20,
    weeks: [1, 1],
  };
  it("shows every part at its minimum", () => {
    expect(MINIMUMS).toEqual({ sending: 50, hearing: 50, sectorPairs: 20, sectors: 4, patternSpread: 6, dayNightPairs: 100, hourPairs: 20, hours: 12, hourSwing: 6, reachArea: 5, middleHalfArea: 20, weeks: 2 });
    const p = cardParts(full);
    expect(p.sending).toBe(2);
    expect(p.hearing).toBe(-1);
    expect(p.balance).toBe(3);
    expect(p.direction).toEqual([3, -3, 0, 0, null, null, null, null]);
    expect(p.pattern).toEqual({ best: 0, worst: 1, spread: 6 });
    expect(p.dayNight).toBe(-4);
    expect(p.worstHours).toEqual({ worst: 3, swing: 7 });
    expect(p.reach).toBe(true);
    expect(p.middleHalf).toBe(true);
    expect(p.weekly).toBe(true);
    expect(p.why).toEqual({});
  });
  it("withholds each part one below its minimum, with the reason", () => {
    const p = cardParts({
      ...full,
      sending: { value: 2, n: 49 },
      sectors: sectors([20, 20, 20, 19, 0, 0, 0, 0]),
      night: { sum: 0, n: 99 },
      hours: full.hours.map((h, i) => (i === 11 ? { sum: 0, n: 19 } : h)),
      areaStations: 4,
      weeks: [1],
    });
    const none = "not enough data";
    expect(p.sending).toBeNull();
    expect(p.balance).toBeNull();
    expect(p.hearing).toBe(-1);
    expect(p.direction).toBeNull();
    expect(p.pattern).toBeNull();
    expect(p.dayNight).toBeNull();
    expect(p.worstHours).toBeNull();
    expect(p.reach).toBe(false);
    expect(p.middleHalf).toBe(false);
    expect(p.weekly).toBe(false);
    expect(p.why).toEqual({ sending: none, balance: none, direction: none, pattern: none, dayNight: none, worstHours: none, reach: none, middleHalf: none, weekly: none });
    expect(cardParts({ ...full, hearing: { value: 0, n: 49 } }).why).toEqual({ hearing: none, balance: none });
    expect(cardParts({ ...full, areaStations: 19 }).why).toEqual({ middleHalf: none });
  });
  it("names no pattern under a 6 dB spread, and no worst-hours block under a 6 dB swing", () => {
    const p = cardParts({ ...full, sectors: sectors([20, 20, 20, 20, 0, 0, 0, 0], [2.9, -2.9, 0, 0, 0, 0, 0, 0]), hours: full.hours.map((h, i) => (i === 3 ? { sum: -119, n: 20 } : h)) });
    expect(p.direction).not.toBeNull();
    expect(p.pattern).toBe("no clear pattern");
    expect(p.worstHours).toBeNull();
    expect(p.why).toEqual({ worstHours: "no swing of 6 dB" });
  });
});
