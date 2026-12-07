import { describe, expect, it } from "vitest";
import { fitContact } from "../src/contact";
import { fitLogistic } from "../src/workability";
import type { StoredNote } from "../src/gate0";
import type { CallOutcome, StoredOutcome } from "../src/intake";

const T0 = 1_780_000_000;
type Entry = StoredNote["note"]["scores"][number];

function call(over: Partial<CallOutcome> = {}): CallOutcome {
  return {
    v: 1, kind: "call", call: "W9XYZ", app: "test", t: T0, band: "20m", mode: "FT8", me: "EN52", dx: "JA1XYZ",
    snr: -10, snrAge: 5, ntx: 3, init: "me", p: null, shown: false, ok: true, logged: true, ...over,
  };
}
const stored = (record: CallOutcome, id = 1): StoredOutcome => ({ id, at: record.t * 1000, from: "aa", record });
const note = (atS: number, scores: Entry[], over: Partial<StoredNote["note"]> = {}, id = 1): StoredNote =>
  ({ id, at: atS * 1000, note: { call: "W9XYZ", band: "20m", mode: "FT8", scores, ...over } });
const entry = (over: Partial<Entry> = {}): Entry => ({ call: "JA1XYZ", p: null, show: false, h: 0.5, basis: "own", ...over });

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));
const logit = (p: number) => Math.log(p / (1 - p));

/** Calls whose contact chance follows a known curve in logit(h), with a separate constant for "area". */
function trial(o: { users: number; per: number; seed: number; own: [number, number]; area: [number, number] }) {
  let x = o.seed;
  const rnd = () => {
    x = (x + 0x6d2b79f5) | 0;
    let t = Math.imul(x ^ (x >>> 15), 1 | x);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const outcomes: StoredOutcome[] = [];
  const notes: StoredNote[] = [];
  let id = 0;
  for (let u = 0; u < o.users; u++)
    for (let i = 0; i < o.per; i++) {
      const h = 0.02 + 0.96 * rnd();
      const basis = rnd() < 0.3 ? "area" : "own";
      const [a, b] = basis === "own" ? o.own : o.area;
      const ok = rnd() < sigmoid(a + b * logit(h));
      const t = T0 + i * 900;
      id++;
      outcomes.push(stored(call({ call: `K${u}ABC`, t, dx: `JA${i}XYZ`, ok, logged: ok }), id));
      notes.push(note(t - 30, [entry({ call: `JA${i}XYZ`, h, basis })], { call: `K${u}ABC` }, id));
    }
  return { outcomes, notes };
}

describe("the fit", () => {
  it("recovers a known curve, with a separate constant for area", () => {
    const { outcomes, notes } = trial({ users: 60, per: 100, seed: 11, own: [-0.5, 1.2], area: [-1.2, 1.2] });
    const r = fitContact(outcomes, notes);
    expect(r.calls).toBe(6000);
    expect(r.users).toBe(60);
    expect(r.own[0]).toBeCloseTo(-0.5, 0);
    expect(r.own[1]).toBeCloseTo(1.2, 0);
    expect(r.area[0]).toBeCloseTo(-1.2, 0);
    expect(r.area[1]).toBe(r.own[1]);
    expect(Math.abs(r.own[1] - 1.2)).toBeLessThan(0.15);
    expect(r.slope.lo).toBeGreaterThan(0);
    expect(r.slope.lo).toBeLessThan(1.2);
    expect(r.slope.hi).toBeGreaterThan(1.2);
    expect(r.brier.fit).toBeLessThan(r.brier.rate);
  });

  it("finds no slope when being heard does not matter", () => {
    const { outcomes, notes } = trial({ users: 30, per: 20, seed: 4, own: [0, 0], area: [0, 0] });
    const r = fitContact(outcomes, notes);
    expect(r.slope.lo).toBeLessThan(0);
    expect(r.slope.hi).toBeGreaterThan(0);
  });

  it("gives the same uncertainty on a rerun", () => {
    const { outcomes, notes } = trial({ users: 20, per: 20, seed: 4, own: [0, 1], area: [0, 1] });
    expect(fitContact(outcomes, notes).slope).toEqual(fitContact(outcomes, notes).slope);
  });

  it("keeps h of exactly 0 or 1 finite", () => {
    const outcomes = [stored(call({ ok: true }), 1), stored(call({ t: T0 + 600, ok: false, logged: false }), 2)];
    const notes = [note(T0, [entry({ h: 1 })], {}, 1), note(T0 + 600, [entry({ h: 0 })], {}, 2)];
    const r = fitContact(outcomes, notes);
    expect(r.calls).toBe(2);
    expect([...r.own, ...r.area].every(Number.isFinite)).toBe(true);
  });

  it("clamps h at 1e-6 before the logit, as scoreReply applies it and fit-version fits it (D7)", () => {
    const hs = [1e-5, 2e-4, 0.3, 0.6, 1 - 1e-5, 1e-4];
    const outcomes = hs.map((_, i) => stored(call({ t: T0 + i * 600, dx: `JA${i}XYZ`, ok: i % 2 === 0, logged: i % 2 === 0 }), i + 1));
    const notes = hs.map((h, i) => note(T0 + i * 600, [entry({ call: `JA${i}XYZ`, h })], {}, i + 1));
    const r = fitContact(outcomes, notes);
    const x = hs.map((h) => {
      const c = Math.min(1 - 1e-6, Math.max(1e-6, h));
      return Math.log(c / (1 - c));
    });
    const [a, b] = fitLogistic(x.map((v) => [v, 0]), hs.map((_, i) => +(i % 2 === 0)));
    expect(r.own).toEqual([a, b]);
  });

  it("tabulates what the curve said against what happened, in 10% bands", () => {
    const { outcomes, notes } = trial({ users: 20, per: 50, seed: 9, own: [-0.5, 1.2], area: [-1.2, 1.2] });
    const r = fitContact(outcomes, notes);
    expect(r.table.map((b) => b.from)).toEqual([0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]);
    expect(r.table.reduce((n, b) => n + b.calls, 0)).toBe(r.calls);
    for (const b of r.table) if (b.calls) expect(b.said).toBeGreaterThanOrEqual(b.from), expect(b.said).toBeLessThan(b.from + 0.1);
  });
});

// Decision 117: where the request carried the operator's dB, the step takes it as a second
// input: contact = logistic(a + b * logit(h) + c * dB / 10), fitted on those calls only.
describe("the fit with the dB", () => {
  function withDb(o: { users: number; per: number; seed: number; a: number; b: number; c: number; share: number }) {
    let x = o.seed;
    const rnd = () => {
      x = (x + 0x6d2b79f5) | 0;
      let t = Math.imul(x ^ (x >>> 15), 1 | x);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    const outcomes: StoredOutcome[] = [];
    const notes: StoredNote[] = [];
    let id = 0;
    for (let u = 0; u < o.users; u++)
      for (let i = 0; i < o.per; i++) {
        const h = 0.02 + 0.96 * rnd();
        const db = Math.round(-30 + 40 * rnd());
        const sent = rnd() < o.share;
        const ok = rnd() < sigmoid(o.a + o.b * logit(h) + o.c * db / 10);
        const t = T0 + i * 900;
        id++;
        // The record's own dB is not what the step is fitted on: the request's is.
        outcomes.push(stored(call({ call: `K${u}ABC`, t, dx: `JA${i}XYZ`, snr: 0, ok, logged: ok }), id));
        notes.push(note(t - 30, [entry({ call: `JA${i}XYZ`, h, ...(sent && { snr: db }) })], { call: `K${u}ABC` }, id));
      }
    return { outcomes, notes };
  }

  it("recovers the dB term on the calls whose request carried one", () => {
    const { outcomes, notes } = withDb({ users: 60, per: 100, seed: 3, a: -0.3, b: 1, c: 0.8, share: 0.7 });
    const r = fitContact(outcomes, notes);
    expect(r.calls).toBe(6000);
    expect(r.snr.calls).toBeGreaterThan(4000);
    expect(r.snr.calls).toBeLessThan(r.calls);
    expect(r.snr.own[2]).toBeCloseTo(0.8, 0);
    expect(Math.abs(r.snr.own[2] - 0.8)).toBeLessThan(0.15);
    expect(r.snr.own[1]).toBeCloseTo(1, 0);
    expect(r.snr.area[1]).toBe(r.snr.own[1]);
    expect(r.snr.area[2]).toBe(r.snr.own[2]);
    // On the same calls, h with the dB beats h alone.
    expect(r.snr.brier.fit).toBeLessThan(r.snr.brier.withoutDb);
  });

  // The dB starts mid-trial, when each program updates: an operator's earliest 100 calls
  // may carry none. The cap is taken on the calls that carry a dB, not on all of them.
  it("caps each operator's calls that carry a dB, not their earliest calls", () => {
    const { outcomes, notes } = withDb({ users: 3, per: 150, seed: 5, a: -0.3, b: 1, c: 0.8, share: 1 });
    const later = notes.map((n, i) => (i % 150 < 120 ? { ...n, note: { ...n.note, scores: n.note.scores.map(({ snr: _, ...s }) => s) } } : n));
    const r = fitContact(outcomes, later);
    expect(r.calls).toBe(300);
    expect(r.snr.calls).toBe(90);
  });

  it("has no dB fit when no request carried one", () => {
    const { outcomes, notes } = withDb({ users: 5, per: 10, seed: 3, a: 0, b: 1, c: 0.8, share: 0 });
    expect(fitContact(outcomes, notes).snr.calls).toBe(0);
  });
});

describe("which calls it uses (Gate 0's matching)", () => {
  it("takes h and basis from the note's entry for the station called, by base callsign", () => {
    const outcomes = [stored(call({ dx: "JA1XYZ/P" }))];
    const notes = [note(T0 - 10, [entry({ call: "K1ABC", h: 0.9, basis: "area" }), entry({ call: "JA1XYZ", h: 0.3, basis: "area" })])];
    const r = fitContact(outcomes, notes);
    expect(r.calls).toBe(1);
    expect(r.areaCalls).toBe(1);
  });

  it("drops calls with no note, no h or no basis, and counts why", () => {
    const outcomes = [1, 2, 3, 4, 5].map((i) => stored(call({ t: T0 + i * 1000 }), i));
    const notes = [
      note(T0 + 1000 - 181, [entry()], {}, 1),
      note(T0 + 2000, [entry({ h: null })], {}, 2),
      note(T0 + 3000, [entry({ h: undefined, basis: undefined })], {}, 3),
      note(T0 + 4000, [entry({ basis: null })], {}, 4),
      note(T0 + 5000, [entry()], {}, 5),
    ];
    const r = fitContact(outcomes, notes);
    expect(r.dropped).toMatchObject({ noNote: 1, noH: 2, noBasis: 1 });
    expect(r.calls).toBe(1);
  });

  it("drops disagreeing records, uncounted calls and the test callsign", () => {
    const outcomes = [
      stored(call({ ok: true }), 1), stored(call({ ok: false, logged: false }), 2),
      stored(call({ t: T0 + 60, init: "cq" }), 3),
      stored(call({ t: T0 + 120, call: "Q0TEST" }), 4),
      stored(call({ t: T0 + 180 }), 5),
    ];
    const notes = [note(T0 + 180, [entry()]), note(T0 + 120, [entry()], { call: "Q0TEST" })];
    const r = fitContact(outcomes, notes);
    expect(r.dropped).toMatchObject({ conflicting: 2, notCounted: 1 });
    expect(r.calls).toBe(1);
    expect(r.users).toBe(1);
  });

  it("caps each user at their earliest 100 calls", () => {
    const outcomes = Array.from({ length: 120 }, (_, i) => stored(call({ t: T0 + i * 600 }), i + 1));
    const notes = outcomes.map((s, i) => note(s.record.t, [entry()], {}, i + 1));
    const r = fitContact(outcomes, notes);
    expect(r.calls).toBe(100);
    expect(r.dropped.capped).toBe(20);
  });
});
