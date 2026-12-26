import { describe, expect, it } from "vitest";
import { LATE_MS, MIN_ATTEMPTS, MIN_USERS, UNFOLLOWED_KEPT_MS, WINDOW_S, analyse, attemptKey, base, countCalls, markerCap, type StoredNote } from "../src/gate0";
import { SCORE_USED_MS, type CallOutcome, type QsyOutcome, type StoredOutcome } from "../src/intake";

const T0 = 1_780_000_000;

function call(over: Partial<CallOutcome> = {}): CallOutcome {
  return {
    v: 1, kind: "call", call: "W9XYZ", app: "osn-companion/0.2.3", t: T0, band: "20m", mode: "FT8", me: "EN52", dx: "QA1XYZ",
    snr: -10, snrAge: 5, ntx: 3, init: "me", p: 0.5, shown: false, ok: true, logged: true, ...over,
  };
}
// Each callsign its own address marker unless told: decision 118's marker cap is tested on its own below.
const stored = (record: CallOutcome | QsyOutcome, id = 1, from = `m-${record.call}`): StoredOutcome => ({ id, at: record.t * 1000, from, record });
const note = (atS: number, scores: StoredNote["note"]["scores"], over: Partial<StoredNote["note"]> = {}, id = 1): StoredNote =>
  ({ id, at: atS * 1000, note: { call: "W9XYZ", band: "20m", mode: "FT8", scores, ...over } });

/**
 * A made-up trial. Each attempt has a true chance of success; the operator's own decode
 * strength sees it through heavy noise, and `score` decides what the server said.
 */
function trial(o: { users: number; per: number; seed: number; score: (z: number, gauss: () => number) => number; show?: (i: number) => boolean }) {
  let x = o.seed;
  // mulberry32: a plain LCG in doubles loses its low bits past 2^53 and repeats.
  const rnd = () => {
    x = (x + 0x6d2b79f5) | 0;
    let t = Math.imul(x ^ (x >>> 15), 1 | x);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const outcomes: StoredOutcome[] = [];
  const notes: StoredNote[] = [];
  let id = 0;
  for (let u = 0; u < o.users; u++) {
    const user = `Q${u}ABC`;
    for (let i = 0; i < o.per; i++) {
      const z = gauss() * 1.5;
      const ok = rnd() < 1 / (1 + Math.exp(-z));
      const t = T0 + i * 900;
      const p = o.score(z, gauss);
      const show = o.show?.(i) ?? false;
      const snr = Math.max(-30, Math.min(20, Math.round(-12 + 3 * (z + gauss() * 1.5))));
      id++;
      outcomes.push(stored(call({ call: user, t, dx: `QA${i}XYZ`, snr, p, shown: show, ok, logged: ok }), id));
      notes.push(note(t - 30, [{ call: `QA${i}XYZ`, p, show }], { call: user }, id));
    }
  }
  return { outcomes, notes };
}
/** For the tests that analyse a whole trial, a third of a second to 2.5 s of work on an idle machine: a busy one takes many times that. */
const LONG = { timeout: 60_000 };
const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));
/**
 * The size before decision 151 (1,000 counted attempts from 25 operators), so that the
 * verdict's own rules are tested on worlds of 25 to 30 operators. Decision 151's size, the
 * analysis's default, is tested on its own ("says too few below 3,000 attempts or 150 users").
 */
const SMALL = { attempts: 1000, users: 25 };

/**
 * 40 calls per operator, half contacts, no dB, so both baselines say 0.5 (Brier 0.25); each
 * operator's score is set to gain `gains[u]` in Brier over it. `who` names operator u.
 */
function byGain(gains: number[], who = (u: number) => `Q${u}ABC`) {
  const outcomes: StoredOutcome[] = [];
  const notes: StoredNote[] = [];
  let id = 0;
  gains.forEach((g, u) => {
    const d = 0.5 - Math.sqrt(0.25 - g);
    for (let i = 0; i < 40; i++) {
      const ok = i % 2 === 0;
      const p = ok ? 0.5 + d : 0.5 - d;
      const t = T0 + i * 900 + u;
      id++;
      outcomes.push(stored(call({ call: who(u), t, dx: `QA${i}XYZ`, snr: null, p, ok, logged: ok }), id, `m-${who(u)}`));
      notes.push(note(t, [{ call: `QA${i}XYZ`, p, show: false }], { call: who(u) }, id));
    }
  });
  return analyse(outcomes, notes, { size: SMALL });
}

describe("the base callsign", () => {
  it("is the longest part shaped as an amateur callsign, the later on a tie, else the longest part", () => {
    const got = ["VE3/K1A", "KH6/K4X", "K1A/QRPP", "VK9X/W1AW", "K1ABC/P", "PJ4/K1ABC", "K1ABC/VE3", "DL/G4ABC/P", "K1ABC", "VE3/14QQ999", "14QQ999/P", "VE3/KH6"].map(base);
    expect(got).toEqual(["K1A", "K4X", "K1A", "W1AW", "K1ABC", "K1ABC", "K1ABC", "G4ABC", "K1ABC", "14QQ999", "14QQ999", "VE3"]);
  });

  // Each pins one part of the shape: a digit only fourth, a digit only fifth, a digit only
  // first, six digits, five digits, two digits first. crates/osn-outcome holds the same.
  it("pins each part of the shape", () => {
    const got = ["QQQ0QQ/Q1DX", "Q1A/QQQQ1Q", "Q1A/1QQQQ", "Q1A/Q123456Q", "Q1A/Q12345Q", "Q1A/12QQQ"].map(base);
    expect(got).toEqual(["QQQ0QQ", "Q1A", "Q1A", "Q1A", "Q12345Q", "Q1A"]);
  });
});

describe("the verdict", () => {
  it("passes a score that knows more than the operator's ears", LONG, () => {
    const { outcomes, notes } = trial({ users: 30, per: 40, seed: 3, score: (z, g) => sigmoid(z + g() * 0.3) });
    const r = analyse(outcomes, notes, { size: SMALL });
    expect(r.gate.attempts).toBe(1200);
    expect(r.gate.users).toBe(30);
    expect(r.gate.baseline).toBe("decode strength");
    expect(r.gate.skill).toBeGreaterThan(0.05);
    expect(r.gate.lower).toBeGreaterThan(0);
    expect(r.leaveOneOut.pass).toBe(true);
    expect(r.verdict).toBe("pass");
  });

  it("fails a score that is noise", LONG, () => {
    const { outcomes, notes } = trial({ users: 30, per: 40, seed: 5, score: (_z, g) => sigmoid(g()) });
    const r = analyse(outcomes, notes, { size: SMALL });
    expect(r.gate.skill).toBeLessThan(0);
    expect(r.gate.pass).toBe(false);
    expect(r.verdict).toBe("fail");
  });

  it("judges the bar at 6%: an edge of 5.5% with a sure lower bound fails", LONG, () => {
    const r = byGain(Array(25).fill(0.25 * 0.055));
    expect(r.gate.skill).toBeCloseTo(0.055, 9);
    expect(r.gate.lower).toBeGreaterThan(0);
    expect(r.gate.pass).toBe(false);
    expect(r.verdict).toBe("fail");
    expect(r.reasons).toContain("the score is 5.5% better than the baseline; at least 6.0% is needed");
  });

  it("judges the 6% bar once, on every operator: with one removed only the lower bound must stay above zero (decision 29, 2026-12-07)", LONG, () => {
    // One operator has a perfect score, 24 a faint 4% edge each: 7.8% on every operator, and
    // 4.0% with the perfect one removed, under the bar but a gain still sure.
    const r = byGain([0.25, ...Array(24).fill(0.0099)]);
    expect(r.gate.skill).toBeGreaterThan(0.06);
    expect(r.gate.pass).toBe(true);
    expect(r.leaveOneOut.worst?.skill).toBeLessThan(0.06);
    expect(r.leaveOneOut.worst?.lower).toBeGreaterThan(0);
    expect(r.leaveOneOut.pass).toBe(true);
    expect(r.verdict).toBe("pass");
  });

  it("fails when one user carries the result, through leave-one-out", LONG, () => {
    // One operator gains 0.2 in Brier; the other 24 gain 0.0113 on average, half of them
    // 0.038 more and half 0.038 less. With all, the gain is sure; without the one, it is not.
    const r = byGain([0.2, ...Array.from({ length: 24 }, (_, k) => 0.0113 + (k % 2 ? 0.038 : -0.038))]);
    expect(r.gate.pass).toBe(true);
    expect(r.leaveOneOut.pass).toBe(false);
    expect(r.leaveOneOut.worst?.user).toBe("Q0ABC");
    expect(r.leaveOneOut.worst?.lower).toBeLessThanOrEqual(0);
    expect(r.verdict).toBe("fail");
    expect(r.reasons).toContain("it does not pass with Q0ABC removed");
  });

  it("says too few below the size: decision 151's 3,000 attempts from 150 users unless given another", () => {
    expect([MIN_ATTEMPTS, MIN_USERS]).toEqual([3000, 150]);
    const score = (z: number, g: () => number) => sigmoid(z + g() * 0.3);
    // The old size, 1,000 from 25, is too few now.
    const old = trial({ users: 25, per: 40, seed: 3, score });
    expect(analyse(old.outcomes, old.notes).reasons).toContain("1000 counted attempts from 25 users; at least 3000 from 150 are needed");
    expect(analyse(old.outcomes, old.notes).verdict).toBe("too few");
    expect(analyse(old.outcomes, old.notes, { size: SMALL }).verdict).toBe("pass");
    // Each edge, on a size of 1,000 from 25 (an analysis of 150 users takes minutes; the
    // server's read and tools/grade-version.mjs test decision 151's edges).
    const fewUsers = trial({ users: 24, per: 50, seed: 3, score });
    const fewCalls = trial({ users: 30, per: 40, seed: 3, score });
    fewCalls.outcomes.splice(0, 201); // 999
    expect(analyse(fewUsers.outcomes, fewUsers.notes, { size: SMALL }).verdict).toBe("too few");
    expect(analyse(fewCalls.outcomes, fewCalls.notes, { size: SMALL }).verdict).toBe("too few");
  }, 60_000);

  it("reports success as logged only beside success as recorded", () => {
    const outcomes = [stored(call({ ok: true, logged: false }))];
    const notes = [note(T0, [{ call: "QA1XYZ", p: 0.5, show: false }])];
    const r = analyse(outcomes, notes);
    expect(r.gate.okRate).toBe(1);
    expect(r.gateLogged.okRate).toBe(0);
  });
});

describe("which records count", () => {
  it("leaves out calls answering the user's own CQ and single transmissions", () => {
    const outcomes = [stored(call({ init: "cq" }), 1), stored(call({ ntx: 1, t: T0 + 1 }), 2), stored(call({ init: "tail", t: T0 + 2 }), 3)];
    const notes = [note(T0 + 2, [{ call: "QA1XYZ", p: 0.5, show: false }])];
    const r = analyse(outcomes, notes);
    expect(r.notCounted).toBe(2);
    expect(r.gate.attempts).toBe(1);
  });

  it("leaves out every record of a call when two disagree, and counts them", () => {
    const outcomes = [
      stored(call({ ok: true }), 1), stored(call({ ok: false, logged: false }), 2),
      stored(call({ t: T0 + 60 }), 3),
    ];
    const notes = [note(T0 + 60, [{ call: "QA1XYZ", p: 0.5, show: false }])];
    const r = analyse(outcomes, notes);
    expect(r.conflicting).toBe(2);
    expect(r.gate.attempts).toBe(1);
  });

  it("caps each user at their earliest 100 attempts", () => {
    const outcomes = Array.from({ length: 120 }, (_, i) => stored(call({ t: T0 + (119 - i) * 600, ok: i % 2 === 0 }), i + 1));
    const notes = outcomes.map((s, i) => note(s.record.t, [{ call: "QA1XYZ", p: 0.5, show: false }], {}, i + 1));
    const r = analyse(outcomes, notes);
    expect(r.gate.attempts).toBe(100);
    expect(r.capped).toBe(20);
    // The latest 20 by time were records 0..19, which alternate ok, so ten of each are gone.
    expect(r.gate.okRate).toBe(0.5);
  });

  // Decision 44: every call counts towards the gate; the two halves are reported beside it.
  it("gates on hidden and shown scores together and reports each half beside", () => {
    const outcomes = [stored(call(), 1), stored(call({ dx: "Q1ABC", t: T0 + 1 }), 2), stored(call({ dx: "QA2XYZ", t: T0 + 2 }), 3)];
    const notes = [note(T0, [{ call: "QA1XYZ", p: 0.4, show: false }, { call: "Q1ABC", p: 0.6, show: true }, { call: "QA2XYZ", p: 0.2, show: true }])];
    const r = analyse(outcomes, notes);
    expect(r.gate.attempts).toBe(3);
    expect(r.hidden.attempts).toBe(1);
    expect(r.shown.attempts).toBe(2);
  });

  it("leaves out the deploy check's test callsign", () => {
    const outcomes = [stored(call(), 1), stored(call({ call: "Q0TEST", dx: "Q0DX" }), 2)];
    const notes = [note(T0, [{ call: "QA1XYZ", p: 0.5, show: false }]), note(T0, [{ call: "Q0DX", p: 0.5, show: false }], { call: "Q0TEST" }, 2)];
    expect(analyse(outcomes, notes).gate.attempts).toBe(1);
  });

  it("leaves out the test callsign in any form", () => {
    const forms = ["Q0TEST/P", "VE3/Q0TEST", "Q0TEST/QRP"];
    const outcomes = [stored(call(), 1), ...forms.map((c, i) => stored(call({ call: c, dx: "Q0DX" }), i + 2))];
    const notes = [note(T0, [{ call: "QA1XYZ", p: 0.5, show: false }]), ...forms.map((c, i) => note(T0, [{ call: "Q0DX", p: 0.5, show: false }], { call: c }, i + 2))];
    const r = analyse(outcomes, notes);
    expect(r.gate.attempts).toBe(1);
    expect(r.gate.users).toBe(1);
  });

  // Decision 116: one operator is one base callsign, whatever suffix or prefix they send.
  it("counts Q1ABC, Q1ABC/P and VE3/Q1ABC as one user", LONG, () => {
    const { outcomes, notes } = trial({ users: 30, per: 40, seed: 3, score: (z, g) => sigmoid(z + g() * 0.3) });
    const rename: Record<string, string> = { Q1ABC: "Q0ABC/P", Q2ABC: "VE3/Q0ABC" };
    for (const s of outcomes) s.record = { ...s.record, call: rename[s.record.call] ?? s.record.call };
    for (const n of notes) n.note = { ...n.note, call: rename[n.note.call] ?? n.note.call };
    const r = analyse(outcomes, notes);
    expect(r.gate.users).toBe(28);
    // Three forms of 40 calls each are one operator's 120, capped at 100.
    expect(r.gate.attempts).toBe(30 * 40 - 20);
    expect(r.capped).toBe(20);
  });

  it(`says too few when ${25} callsigns are only 24 operators`, LONG, () => {
    const { outcomes, notes } = trial({ users: 25, per: 50, seed: 3, score: (z, g) => sigmoid(z + g() * 0.3) });
    for (const s of outcomes) if (s.record.call === "Q1ABC") s.record = { ...s.record, call: "Q0ABC/P" };
    for (const n of notes) if (n.note.call === "Q1ABC") n.note = { ...n.note, call: "Q0ABC/P" };
    const r = analyse(outcomes, notes, { size: SMALL });
    expect(r.gate.users).toBe(24);
    expect(r.verdict).toBe("too few");
  });

  it("leaves out an operator's every form together, in leave-one-out", LONG, () => {
    // As "fails when one user carries the result", with the strong user's calls split over two forms.
    const gains = [0.2, 0.2, ...Array.from({ length: 24 }, (_, k) => 0.0113 + (k % 2 ? 0.038 : -0.038))];
    const r = byGain(gains, (u) => (u === 1 ? "Q0ABC/P" : `Q${u}ABC`));
    expect(r.gate.users).toBe(25);
    expect(r.leaveOneOut.worst?.user).toBe("Q0ABC");
    expect(r.leaveOneOut.pass).toBe(false);
  });

  it("keeps only the attempts after the freeze when given one", () => {
    const outcomes = [stored(call(), 1), stored(call({ t: T0 + 600 }), 2)];
    const notes = [note(T0, [{ call: "QA1XYZ", p: 0.5, show: false }]), note(T0 + 600, [{ call: "QA1XYZ", p: 0.5, show: false }])];
    expect(analyse(outcomes, notes, { since: T0 + 1 }).gate.attempts).toBe(1);
  });
});

describe("the marker cap (decision 118, built 2026-12-07)", () => {
  const DAY0 = T0 - (T0 % 86400) + 86400; // a 00:00 UTC, seconds
  /** `users` operators, `per` calls each on the day starting at `day`, one a minute; `marker` gives each its address marker. */
  function day(users: number, per: number, marker: (u: number) => string, day = DAY0, idFrom = 0) {
    const outcomes: StoredOutcome[] = [];
    const notes: StoredNote[] = [];
    for (let u = 0; u < users; u++)
      for (let i = 0; i < per; i++) {
        const t = day + i * 60 + u;
        const id = idFrom + outcomes.length + 1;
        outcomes.push(stored(call({ call: `Q${u}ABC`, t, dx: `QA${i}XYZ`, ok: (i + u) % 3 === 0, p: 0.4 }), id, marker(u)));
        notes.push(note(t - 30, [{ call: `QA${i}XYZ`, p: 0.4, show: false }], { call: `Q${u}ABC` }, id));
      }
    return { outcomes, notes };
  }

  it("grades at most 100 calls a UTC day from one marker, whatever callsigns, after each operator's first 100, in time order", () => {
    // 30 operators, 40 calls each on one day; operators 0 to 4 send through one marker (200 calls).
    const a = day(30, 40, (u) => (u < 5 ? "club" : `m${u}`));
    // The next day the club sends 100 more: a new day, so they are graded.
    const b = day(5, 20, () => "club", DAY0 + 86400, 10_000);
    const c = countCalls([...a.outcomes, ...b.outcomes], [...a.notes, ...b.notes]);
    expect(c.counted.length).toBe(1300);
    expect(c.graded.length).toBe(1200);
    const club = c.graded.filter((x) => x.marker.startsWith("club ") && x.t < DAY0 + 86400);
    expect(club.length).toBe(100);
    // The earliest 100 by time: the club's calls of the first 20 minutes.
    expect(Math.max(...club.map((x) => x.t))).toBeLessThan(DAY0 + 20 * 60);
    expect(c.graded.filter((x) => x.t >= DAY0 + 86400).length).toBe(100);
  });

  it("applies the operator cap first: an operator's 101st call is not graded even under a quiet marker", () => {
    const a = day(1, 120, () => "solo");
    const c = countCalls(a.outcomes, a.notes);
    expect(c.counted.length).toBe(100);
    expect(c.graded.length).toBe(100);
    // One marker shared by two operators of 100 calls each on one day: 100 graded, the earliest.
    const b = day(2, 100, () => "pair");
    const d = countCalls(b.outcomes, b.notes);
    expect(d.counted.length).toBe(200);
    expect(d.graded).toEqual(markerCap(d.counted));
    expect(d.graded.length).toBe(100);
    expect(d.graded.every((x) => x.t < DAY0 + 50 * 60)).toBe(true);
  });

  it("tests the size on the count before the marker cap, and judges the calls left after it", LONG, () => {
    // 25 operators, 1,000 calls; three share a marker: 120 calls through it, 100 graded.
    const a = day(25, 40, (u) => (u < 3 ? "club" : `m${u}`));
    const r = analyse(a.outcomes, a.notes, { size: SMALL });
    expect(r.verdict).not.toBe("too few");
    expect(r.gate.attempts).toBe(980);
    expect(r.markerCapped).toBe(20);
    expect(r.capped).toBe(0);
  });

  it("works the information figures out on the graded calls, after the marker cap", LONG, () => {
    const a = day(25, 40, (u) => (u < 3 ? "club" : `m${u}`));
    const all = new Set(a.outcomes.map((s) => attemptKey(s.record as CallOutcome)));
    const r = analyse(a.outcomes, a.notes, { confirmed: all });
    // Every score hidden, none with a dB, every call confirmed: each figure is the graded set.
    expect([r.hidden.attempts, r.withoutDb.attempts, r.confirmed!.attempts]).toEqual([980, 980, 980]);
    expect([r.shown.attempts, r.withDb.attempts]).toEqual([0, 0]);
  });
});

describe("the server's copy of the score", () => {
  it("takes the latest note at or before the call, within 180 seconds, by base callsign", () => {
    const r = analyse(
      [stored(call({ dx: "QA1XYZ/P", p: 0.9 }))],
      [
        note(T0 - 100, [{ call: "QA1XYZ", p: 0.2, show: false }], {}, 1),
        note(T0 - 10, [{ call: "QA1XYZ", p: 0.3, show: false }], {}, 2),
        note(T0 - 5, [{ call: "Q1ABC", p: 0.7, show: false }], {}, 3),
        note(T0 + 5, [{ call: "QA1XYZ", p: 0.8, show: false }], {}, 4),
      ],
    );
    expect(r.gate.attempts).toBe(1);
    expect(r.gate.scoreBrier).toBeCloseTo((1 - 0.3) ** 2, 10);
    expect(r.disagree).toBe(1);
  });

  it("sets aside a record with no note in the window, for another band or user, or a null score", () => {
    const outcomes = [
      stored(call({ t: T0 }), 1),
      stored(call({ t: T0 + 1000 }), 2),
      stored(call({ t: T0 + 2000 }), 3),
      stored(call({ t: T0 + 3000 }), 4),
    ];
    const notes = [
      note(T0 - 181, [{ call: "QA1XYZ", p: 0.5, show: false }], {}, 1),
      note(T0 + 1000, [{ call: "QA1XYZ", p: 0.5, show: false }], { band: "40m" }, 2),
      note(T0 + 2000, [{ call: "QA1XYZ", p: 0.5, show: false }], { call: "Q1ABC" }, 3),
      note(T0 + 3000, [{ call: "QA1XYZ", p: null, show: false }], {}, 4),
    ];
    const r = analyse(outcomes, notes);
    expect(r.noNote).toBe(3);
    expect(r.noScore).toBe(1);
    expect(r.gate.attempts).toBe(0);
  });

  it("does not pass when the model gave no score for more than 20% of attempts", LONG, () => {
    const { outcomes, notes } = trial({ users: 30, per: 50, seed: 3, score: (z, g) => sigmoid(z + g() * 0.3) });
    // A null score for one call in four of each user's.
    notes.forEach((n, i) => { if (i % 4 === 0) n.note.scores[0]!.p = null; });
    const r = analyse(outcomes, notes, { size: SMALL });
    expect(r.gate.pass).toBe(true);
    expect(r.coverage).toBeCloseTo(0.75, 5);
    expect(r.verdict).toBe("fail");
  });
});

describe("the reports beside the verdict", () => {
  it("gives the result on confirmed attempts only, when told which are", () => {
    const outcomes = [stored(call(), 1), stored(call({ t: T0 + 600 }), 2)];
    const notes = [note(T0, [{ call: "QA1XYZ", p: 0.5, show: false }]), note(T0 + 600, [{ call: "QA1XYZ", p: 0.5, show: false }])];
    const r = analyse(outcomes, notes, { confirmed: new Set([attemptKey(outcomes[0]!.record)]) });
    expect(r.gate.attempts).toBe(2);
    expect(r.confirmed?.attempts).toBe(1);
    expect(analyse(outcomes, notes).confirmed).toBeNull();
  });

  it("breaks the result down by band", () => {
    const outcomes = [stored(call(), 1), stored(call({ band: "40m", ok: false, logged: false }), 2)];
    const notes = [note(T0, [{ call: "QA1XYZ", p: 0.5, show: false }]), note(T0, [{ call: "QA1XYZ", p: 0.5, show: false }], { band: "40m" })];
    const r = analyse(outcomes, notes);
    expect(r.bands.map((b) => [b.band, b.attempts, b.okRate])).toEqual([["20m", 1, 1], ["40m", 1, 0]]);
  });

  it("lists callsigns sending from more than three places in one day, and drops nothing", () => {
    const outcomes = ["a", "b", "c", "d"].map((from, i) => stored(call({ t: T0 + i * 600 }), i + 1, from));
    const notes = outcomes.map((s, i) => note(s.record.t, [{ call: "QA1XYZ", p: 0.5, show: false }], {}, i + 1));
    const r = analyse(outcomes, notes);
    expect(r.manyPlaces).toEqual([{ call: "W9XYZ", day: new Date(T0 * 1000).toISOString().slice(0, 10), places: 4 }]);
    expect(r.gate.attempts).toBe(4);
    expect(analyse(outcomes.slice(1), notes).manyPlaces).toEqual([]);
  });

  // Withdrawn on 2026-12-15: an export made before may still hold some.
  it("leaves band changes out, and reports nothing on them", () => {
    const qsy: QsyOutcome = {
      v: 1, kind: "qsy", call: "W9XYZ", app: "test", t: T0, band: "20m", mode: "FT8", me: "EN52", dx: "QA1XYZ",
      surface: "needed", rule: "near", p: null, shown: null, ok: true, logged: true, decoded: true,
    };
    const calls = [1, 2, 3].map((i) => stored(call({ t: T0 + i * 600, ok: i !== 2, logged: false }), i));
    const notes = calls.map((s, i) => note(s.record.t, [{ call: "QA1XYZ", p: 0.2 * (i + 1), show: false }], {}, i + 1));
    const r = analyse([...calls, stored(qsy, 4), stored({ ...qsy, t: T0 + 600 }, 5)], notes);
    expect(r.gate.attempts).toBe(3);
    expect(r).toEqual(analyse(calls, notes));
    expect(r).not.toHaveProperty("testB");
  });
});

describe("the basis of the score", () => {
  it("reports attempts scored on the station's own reports and on its area's beside the verdict", () => {
    const outcomes = [1, 2, 3, 4].map((i) => stored(call({ dx: `QA${i}XYZ`, t: T0 + i }), i));
    const notes = [note(T0, [
      { call: "QA1XYZ", p: 0.4, show: false, h: 0.3, basis: "own" },
      { call: "QA2XYZ", p: 0.6, show: true, h: 0.5, basis: "own" },
      { call: "QA3XYZ", p: 0.2, show: false, h: 0.1, basis: "area" },
      { call: "QA4XYZ", p: 0.2, show: false },
    ])];
    const r = analyse(outcomes, notes);
    expect(r.gate.attempts).toBe(4);
    expect(r.own.attempts).toBe(2);
    expect(r.area.attempts).toBe(1);
  });
});

// Decision 117 (open point 4, a): a call scored without a dB counts as any other, and the
// report shows the two kinds side by side, as it does hidden and shown.
describe("the dB the score request carried", () => {
  it("reports calls scored with and without a dB beside the verdict, and gates on both", () => {
    const outcomes = [1, 2, 3, 4].map((i) => stored(call({ dx: `QA${i}XYZ`, t: T0 + i }), i));
    const notes = [note(T0, [
      { call: "QA1XYZ", p: 0.4, show: false, h: 0.3, basis: "own", snr: -12 },
      { call: "QA2XYZ", p: 0.6, show: true, h: 0.5, basis: "own", snr: 0 },
      { call: "QA3XYZ", p: 0.2, show: false, h: 0.1, basis: "area", snr: -20 },
      { call: "QA4XYZ", p: 0.2, show: false, h: 0.1, basis: "area" },
    ])];
    const r = analyse(outcomes, notes);
    expect(r.gate.attempts).toBe(4);
    expect(r.withDb.attempts).toBe(3);
    expect(r.withoutDb.attempts).toBe(1);
  });

  it("leaves the baseline on the record's own dB, whatever the request carried", () => {
    const { outcomes, notes } = trial({ users: 30, per: 40, seed: 5, score: (z) => sigmoid(z) });
    const withDb = notes.map((n) => ({ ...n, note: { ...n.note, scores: n.note.scores.map((s) => ({ ...s, snr: 30 })) } }));
    const a = analyse(outcomes, notes), b = analyse(outcomes, withDb);
    expect(b.gate).toEqual(a.gate);
    expect(b.withDb).toEqual(a.withoutDb);
    expect(a.withDb.attempts).toBe(0);
  }, 30_000); // Two full analyses of a 30-user trial: about 5 s on a busy CI runner.
});

import { initRule } from "../src/gate0";

// Decision 112: records made under the old "who called first" rule (decision 110 changed it)
// are labelled by program and version; only new-rule records decide the gate, the other readings are information.
describe("the init rule each record was made under", () => {
  const withApp = (outcomes: StoredOutcome[], app: (s: StoredOutcome, i: number) => string) =>
    outcomes.map((s, i) => ({ ...s, record: { ...s.record, app: app(s, i) } }));
  const good = (z: number, g: () => number) => sigmoid(z + g() * 0.3);

  it("comes from a table of program and version", () => {
    expect(initRule("companion/0.1.0")).toBe("first");
    expect(initRule("companion/0.2.2")).toBe("first");
    expect(initRule("osn-companion/0.2.2")).toBe("first");
    expect(initRule("osn-companion/0.2.3")).toBe("latest5");
    expect(initRule("osn-companion/0.10.0")).toBe("latest5");
    expect(initRule("OSN-Companion/1.0")).toBe("latest5");
    expect(initRule("nexus/1.9.4")).toBe("first");
    expect(initRule("nexus/1.26.0")).toBe("first");
    // Nexus's first build on osn-outcome 0.2.0 sends "1.26.0-beta7"; earlier betas sent plain "1.26.0".
    expect(initRule("nexus/1.25.9")).toBe("first");
    expect(initRule("nexus/1.26.0-beta6")).toBe("first");
    expect(initRule("nexus/1.26.0-beta.6")).toBe("first");
    expect(initRule("nexus/1.26.0-beta7")).toBe("latest5");
    expect(initRule("nexus/1.26.0-beta.7")).toBe("latest5");
    expect(initRule("nexus/1.26.0-beta12")).toBe("latest5");
    expect(initRule("nexus/1.26.1")).toBe("latest5");
    expect(initRule("nexus/1.27.0")).toBe("latest5");
    expect(initRule("nexus/1.26.0-rc1")).toBe("latest5");
    expect(initRule("nexus/1.26.0-rc.2")).toBe("latest5");
    expect(initRule("nexus/1.25.0-beta9")).toBe("first");
    expect(initRule("nexus/1.26.0-alpha1")).toBe("unknown");
    expect(initRule("nexus/junk")).toBe("unknown");
    expect(initRule("osn-companion/0.2.3-beta1")).toBe("unknown");
    expect(initRule("wsjt-x/2.7.0")).toBe("unknown");
    // Decision 207 lists jimmynext as a program; its init rule is not known, so Gate 0 still leaves it out.
    expect(initRule("jimmynext/2.0.95")).toBe("unknown");
    expect(initRule("junk")).toBe("unknown");
    expect(initRule("")).toBe("unknown");
    expect(initRule(undefined)).toBe("unknown");
  });

  it("gives identical readings when every record is made under the new rule", LONG, () => {
    const { outcomes, notes } = trial({ users: 30, per: 40, seed: 3, score: good });
    const r = analyse(outcomes, notes, { size: SMALL });
    expect(r.rules).toEqual({ first: 0, latest5: 1200, unknown: 0 });
    expect(r.readings.asSent.gate).toEqual(r.gate);
    expect(r.readings.uncertainCounted.gate).toEqual(r.gate);
    expect(r.verdict).toBe("pass");
  });

  it("counts no jimmynext call: listing a program (decision 207) does not change which calls Gate 0 grades", LONG, () => {
    const { outcomes, notes } = trial({ users: 30, per: 40, seed: 3, score: good });
    const r = analyse(withApp(outcomes, () => "jimmynext/2.0.95"), notes, { size: SMALL });
    expect(r.rules).toEqual({ first: 0, latest5: 0, unknown: 1200 });
    expect(r.gate.attempts).toBe(0);
  });

  // Owner, 2026-12-06: "Only certain records".
  it("is too few when only old-rule records would make it pass", LONG, () => {
    const { outcomes, notes } = trial({ users: 30, per: 40, seed: 3, score: good });
    // Six of thirty operators run Nexus 1.26.0; without their records 24 remain.
    const r = analyse(withApp(outcomes, (s) => (/^Q[0-5]ABC$/.test(s.record.call) ? "nexus/1.26.0" : "osn-companion/0.2.3")), notes, { size: SMALL });
    expect(r.rules).toEqual({ first: 240, latest5: 960, unknown: 0 });
    expect(r.readings.asSent.verdict).toBe("pass");
    expect(r.gate.users).toBe(24);
    expect(r.verdict).toBe("too few");
  });

  it("follows the new-rule records alone, whatever the old-rule records say", () => {
    // The review's counterexample: every reading of the old records passes, yet a possible
    // true mix of them fails. 30 operators, each with 40 new-rule calls scored fairly well,
    // 30 old-rule `me` calls scored very well and 15 old-rule `cq` calls scored at chance.
    let x = 7;
    const rnd = () => {
      x = (x + 0x6d2b79f5) | 0;
      let t = Math.imul(x ^ (x >>> 15), 1 | x);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
    const outcomes: StoredOutcome[] = [];
    const notes: StoredNote[] = [];
    for (let u = 0; u < 30; u++)
      for (let i = 0; i < 85; i++) {
        const kind = i < 40 ? "new" : i < 70 ? "old me" : "old cq";
        const z = gauss() * 1.5;
        const ok = rnd() < sigmoid(z);
        const t = T0 + i * 900;
        const p = kind === "old cq" ? sigmoid(gauss() * 0.3) : kind === "old me" ? sigmoid(z + gauss() * 0.2) : sigmoid(z + gauss() * 0.8);
        const snr = Math.max(-30, Math.min(20, Math.round(-12 + 3 * (z + gauss() * 1.5))));
        const id = outcomes.length + 1;
        outcomes.push(stored(call({
          call: `Q${u}ABC`, app: kind === "new" ? "osn-companion/0.2.3" : "nexus/1.26.0", t, dx: `QA${i}XYZ`, snr,
          init: kind === "old cq" ? "cq" : "me", p, ok, logged: ok,
        }), id));
        notes.push(note(t - 30, [{ call: `QA${i}XYZ`, p, show: false }], { call: `Q${u}ABC` }, id));
      }
    const r = analyse(outcomes, notes, { size: SMALL });
    const isNew = (s: StoredOutcome) => s.record.app === "osn-companion/0.2.3";
    const alone = analyse(outcomes.filter(isNew), notes, { size: SMALL });
    // The mix the old rule allows that fails: every old `me` now `cq`, every old `cq` now `tail`.
    const mix = analyse(outcomes.map((s) => (isNew(s) ? s : { ...s, record: { ...s.record, init: s.record.kind === "call" && s.record.init === "cq" ? "tail" : "cq" } }) as StoredOutcome), notes, { size: SMALL });
    expect(r.readings.asSent.verdict).toBe("pass");
    expect(r.readings.uncertainCounted.verdict).toBe("pass");
    expect(mix.readings.asSent.verdict).toBe("fail");
    expect(r.gate).toEqual(alone.gate);
    expect(mix.gate).toEqual(alone.gate);
    expect(r.verdict).toBe(alone.verdict);
    expect(mix.verdict).toBe(alone.verdict);
  }, 30_000); // four full analyses of 2,550 calls, each with its bootstrap: about 5 s on CI

  it("treats an old-rule `tail` like `me`, and counts an old-rule `cq` in the widest reading", () => {
    // The old rule kept the first address's "after my CQ" flag, the new one the latest's, so
    // `tail` and `cq` can swap as well.
    const recs = [
      stored(call({ app: "nexus/1.26.0", init: "tail" }), 1),
      stored(call({ app: "nexus/1.26.0", init: "cq", t: T0 + 1 }), 2),
      stored(call({ app: "osn-companion/0.2.3", init: "cq", t: T0 + 2 }), 3),
      stored(call({ app: "osn-companion/0.2.3", init: "tail", t: T0 + 3 }), 4),
    ];
    const notes = [note(T0 - 1, [{ call: "QA1XYZ", p: 0.5, show: false }])];
    const r = analyse(recs, notes);
    expect(r.gate.attempts).toBe(1);
    expect(r.readings.asSent.gate.attempts).toBe(2);
    expect(r.readings.uncertainCounted.gate.attempts).toBe(3);
  });

  it("never counts unknown-rule records toward the verdict", LONG, () => {
    const { outcomes, notes } = trial({ users: 30, per: 40, seed: 3, score: good });
    const apps = ["wsjt-x/2.7.0", "junk", "osn-companion/0.2.3"];
    const r = analyse(withApp(outcomes, (s) => (/^Q[0-5]ABC$/.test(s.record.call) ? apps[+s.record.call[1]! % 2]! : apps[2]!)), notes, { size: SMALL });
    expect(r.rules).toEqual({ first: 0, latest5: 960, unknown: 240 });
    expect(r.readings.asSent.gate.users).toBe(30);
    expect(r.gate.users).toBe(24);
    expect(r.verdict).toBe("too few");
    const unknown = analyse(withApp(outcomes, () => "wsjt-x/2.7.0"), notes, { size: SMALL });
    expect(unknown.readings.asSent.verdict).toBe("pass");
    expect(unknown.gate.attempts).toBe(0);
    expect(unknown.verdict).toBe("too few");
  });
});

describe("a call received about two days late or more has no copy", () => {
  /** A call at T0 received `lateMs` after it, its copy made `age` seconds before it. */
  const got = (lateMs: number, age = 30) => countCalls([{ ...stored(call()), at: T0 * 1000 + lateMs }], [note(T0 - age, [{ call: "QA1XYZ", p: 0.7, show: false }])]);

  it("draws the line where the trim could first have deleted a copy the call can use", () => {
    expect(SCORE_USED_MS).toBe(WINDOW_S * 1000);
    expect(LATE_MS).toBe(UNFOLLOWED_KEPT_MS! - SCORE_USED_MS);
    expect(LATE_MS).toBe(2 * 86_400_000 - 180_000);
  });

  it("matches its copy one ms before the line, and none at it or after", () => {
    for (const age of [0, 30, 180]) {
      expect(got(LATE_MS - 1, age).matched.map((m) => m.score.p)).toEqual([0.7]);
      for (const late of [LATE_MS, LATE_MS + 1, 7 * 86_400_000]) expect(got(late, age)).toMatchObject({ matched: [], noNote: 1 });
    }
  });

  it("is neither a missing score nor a place in the operator's 100, so it lowers no coverage", LONG, () => {
    const { outcomes, notes } = trial({ users: 30, per: 40, seed: 3, score: (z) => sigmoid(z) });
    const onTime = analyse(outcomes, notes, { size: SMALL });
    // Every operator also sends 100 earlier calls, three days late, half of them with a copy that gave no score.
    const extra = Array.from({ length: 30 * 100 }, (_, i) => {
      const user = `Q${i % 30}ABC`, t = T0 - 900 * (1 + Math.floor(i / 30)), dx = `QB${i}XYZ`;
      return { o: { ...stored(call({ call: user, t, dx }), 10_000 + i), at: t * 1000 + 3 * 86_400_000 }, n: note(t - 30, [{ call: dx, p: i % 2 ? null : 0.5, show: false }], { call: user }, 10_000 + i) };
    });
    const both = analyse([...outcomes, ...extra.map((e) => e.o)], [...notes, ...extra.map((e) => e.n)], { size: SMALL });
    expect(both).toMatchObject({ verdict: onTime.verdict, reasons: onTime.reasons, coverage: 1, noNote: 3000, noScore: 0, capped: 0, gate: onTime.gate });
  });
});
