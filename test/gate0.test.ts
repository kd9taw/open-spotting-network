import { describe, expect, it } from "vitest";
import { analyse, attemptKey, type StoredNote } from "../src/gate0";
import type { CallOutcome, QsyOutcome, StoredOutcome } from "../src/intake";

const T0 = 1_780_000_000;

function call(over: Partial<CallOutcome> = {}): CallOutcome {
  return {
    v: 1, kind: "call", call: "W9XYZ", app: "test", t: T0, band: "20m", mode: "FT8", me: "EN52", dx: "JA1XYZ",
    snr: -10, snrAge: 5, ntx: 3, init: "me", p: 0.5, shown: false, ok: true, logged: true, ...over,
  };
}
const stored = (record: CallOutcome | QsyOutcome, id = 1, from = "aa"): StoredOutcome => ({ id, at: record.t * 1000, from, record });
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
    const user = `K${u}ABC`;
    for (let i = 0; i < o.per; i++) {
      const z = gauss() * 1.5;
      const ok = rnd() < 1 / (1 + Math.exp(-z));
      const t = T0 + i * 900;
      const p = o.score(z, gauss);
      const show = o.show?.(i) ?? false;
      const snr = Math.max(-30, Math.min(20, Math.round(-12 + 3 * (z + gauss() * 1.5))));
      id++;
      outcomes.push(stored(call({ call: user, t, dx: `JA${i}XYZ`, snr, p, shown: show, ok, logged: ok }), id));
      notes.push(note(t - 30, [{ call: `JA${i}XYZ`, p, show }], { call: user }, id));
    }
  }
  return { outcomes, notes };
}
const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

describe("the verdict", () => {
  it("passes a score that knows more than the operator's ears", () => {
    const { outcomes, notes } = trial({ users: 30, per: 40, seed: 3, score: (z, g) => sigmoid(z + g() * 0.3) });
    const r = analyse(outcomes, notes);
    expect(r.gate.attempts).toBe(1200);
    expect(r.gate.users).toBe(30);
    expect(r.gate.baseline).toBe("decode strength");
    expect(r.gate.skill).toBeGreaterThan(0.05);
    expect(r.gate.lower).toBeGreaterThan(0);
    expect(r.leaveOneOut.pass).toBe(true);
    expect(r.verdict).toBe("pass");
  });

  it("fails a score that is noise", () => {
    const { outcomes, notes } = trial({ users: 30, per: 40, seed: 5, score: (_z, g) => sigmoid(g()) });
    const r = analyse(outcomes, notes);
    expect(r.gate.skill).toBeLessThan(0);
    expect(r.gate.pass).toBe(false);
    expect(r.verdict).toBe("fail");
  });

  it("fails when one user carries the result, through leave-one-out", () => {
    // Every user succeeds on exactly half their calls and has no decode strength, so both
    // baselines say 0.5. Ordinary users get a faint edge (4%); one gets a perfect score.
    const outcomes: StoredOutcome[] = [];
    const notes: StoredNote[] = [];
    let id = 0;
    for (let u = 0; u < 25; u++)
      for (let i = 0; i < 40; i++) {
        const ok = i % 2 === 0;
        const p = u === 0 ? (ok ? 1 : 0) : ok ? 0.51 : 0.49;
        const t = T0 + i * 900;
        id++;
        outcomes.push(stored(call({ call: `K${u}ABC`, t, dx: `JA${i}XYZ`, snr: null, p, ok, logged: ok }), id));
        notes.push(note(t, [{ call: `JA${i}XYZ`, p, show: false }], { call: `K${u}ABC` }, id));
      }
    const r = analyse(outcomes, notes);
    expect(r.gate.pass).toBe(true);
    expect(r.leaveOneOut.pass).toBe(false);
    expect(r.leaveOneOut.worst?.user).toBe("K0ABC");
    expect(r.verdict).toBe("fail");
  });

  it("says too few below 1,000 attempts or 25 users", () => {
    const score = (z: number, g: () => number) => sigmoid(z + g() * 0.3);
    const fewUsers = trial({ users: 24, per: 50, seed: 3, score });
    const fewCalls = trial({ users: 30, per: 33, seed: 3, score });
    expect(analyse(fewUsers.outcomes, fewUsers.notes).verdict).toBe("too few");
    expect(analyse(fewCalls.outcomes, fewCalls.notes).verdict).toBe("too few");
  });

  it("reports success as logged only beside success as recorded", () => {
    const outcomes = [stored(call({ ok: true, logged: false }))];
    const notes = [note(T0, [{ call: "JA1XYZ", p: 0.5, show: false }])];
    const r = analyse(outcomes, notes);
    expect(r.gate.okRate).toBe(1);
    expect(r.gateLogged.okRate).toBe(0);
  });
});

describe("which records count", () => {
  it("leaves out calls answering the user's own CQ and single transmissions", () => {
    const outcomes = [stored(call({ init: "cq" }), 1), stored(call({ ntx: 1, t: T0 + 1 }), 2), stored(call({ init: "tail", t: T0 + 2 }), 3)];
    const notes = [note(T0 + 2, [{ call: "JA1XYZ", p: 0.5, show: false }])];
    const r = analyse(outcomes, notes);
    expect(r.notCounted).toBe(2);
    expect(r.gate.attempts).toBe(1);
  });

  it("leaves out every record of a call when two disagree, and counts them", () => {
    const outcomes = [
      stored(call({ ok: true }), 1), stored(call({ ok: false, logged: false }), 2),
      stored(call({ t: T0 + 60 }), 3),
    ];
    const notes = [note(T0 + 60, [{ call: "JA1XYZ", p: 0.5, show: false }])];
    const r = analyse(outcomes, notes);
    expect(r.conflicting).toBe(2);
    expect(r.gate.attempts).toBe(1);
  });

  it("caps each user at their earliest 100 attempts", () => {
    const outcomes = Array.from({ length: 120 }, (_, i) => stored(call({ t: T0 + (119 - i) * 600, ok: i % 2 === 0 }), i + 1));
    const notes = outcomes.map((s, i) => note(s.record.t, [{ call: "JA1XYZ", p: 0.5, show: false }], {}, i + 1));
    const r = analyse(outcomes, notes);
    expect(r.gate.attempts).toBe(100);
    expect(r.capped).toBe(20);
    // The latest 20 by time were records 0..19, which alternate ok, so ten of each are gone.
    expect(r.gate.okRate).toBe(0.5);
  });

  // Decision 44: every call counts towards the gate; the two halves are reported beside it.
  it("gates on hidden and shown scores together and reports each half beside", () => {
    const outcomes = [stored(call(), 1), stored(call({ dx: "K1ABC", t: T0 + 1 }), 2), stored(call({ dx: "JA2XYZ", t: T0 + 2 }), 3)];
    const notes = [note(T0, [{ call: "JA1XYZ", p: 0.4, show: false }, { call: "K1ABC", p: 0.6, show: true }, { call: "JA2XYZ", p: 0.2, show: true }])];
    const r = analyse(outcomes, notes);
    expect(r.gate.attempts).toBe(3);
    expect(r.hidden.attempts).toBe(1);
    expect(r.shown.attempts).toBe(2);
  });

  it("leaves out the deploy check's test callsign", () => {
    const outcomes = [stored(call(), 1), stored(call({ call: "Q0TEST", dx: "Q0DX" }), 2)];
    const notes = [note(T0, [{ call: "JA1XYZ", p: 0.5, show: false }]), note(T0, [{ call: "Q0DX", p: 0.5, show: false }], { call: "Q0TEST" }, 2)];
    expect(analyse(outcomes, notes).gate.attempts).toBe(1);
  });

  it("keeps only the attempts after the freeze when given one", () => {
    const outcomes = [stored(call(), 1), stored(call({ t: T0 + 600 }), 2)];
    const notes = [note(T0, [{ call: "JA1XYZ", p: 0.5, show: false }]), note(T0 + 600, [{ call: "JA1XYZ", p: 0.5, show: false }])];
    expect(analyse(outcomes, notes, { since: T0 + 1 }).gate.attempts).toBe(1);
  });
});

describe("the server's copy of the score", () => {
  it("takes the latest note at or before the call, within 180 seconds, by base callsign", () => {
    const r = analyse(
      [stored(call({ dx: "JA1XYZ/P", p: 0.9 }))],
      [
        note(T0 - 100, [{ call: "JA1XYZ", p: 0.2, show: false }], {}, 1),
        note(T0 - 10, [{ call: "JA1XYZ", p: 0.3, show: false }], {}, 2),
        note(T0 - 5, [{ call: "K1ABC", p: 0.7, show: false }], {}, 3),
        note(T0 + 5, [{ call: "JA1XYZ", p: 0.8, show: false }], {}, 4),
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
      note(T0 - 181, [{ call: "JA1XYZ", p: 0.5, show: false }], {}, 1),
      note(T0 + 1000, [{ call: "JA1XYZ", p: 0.5, show: false }], { band: "40m" }, 2),
      note(T0 + 2000, [{ call: "JA1XYZ", p: 0.5, show: false }], { call: "K1ABC" }, 3),
      note(T0 + 3000, [{ call: "JA1XYZ", p: null, show: false }], {}, 4),
    ];
    const r = analyse(outcomes, notes);
    expect(r.noNote).toBe(3);
    expect(r.noScore).toBe(1);
    expect(r.gate.attempts).toBe(0);
  });

  it("does not pass when the model gave no score for more than 20% of attempts", () => {
    const { outcomes, notes } = trial({ users: 30, per: 50, seed: 3, score: (z, g) => sigmoid(z + g() * 0.3) });
    // A null score for one call in four of each user's.
    notes.forEach((n, i) => { if (i % 4 === 0) n.note.scores[0]!.p = null; });
    const r = analyse(outcomes, notes);
    expect(r.gate.pass).toBe(true);
    expect(r.coverage).toBeCloseTo(0.75, 5);
    expect(r.verdict).toBe("fail");
  });
});

describe("the reports beside the verdict", () => {
  it("gives the result on confirmed attempts only, when told which are", () => {
    const outcomes = [stored(call(), 1), stored(call({ t: T0 + 600 }), 2)];
    const notes = [note(T0, [{ call: "JA1XYZ", p: 0.5, show: false }]), note(T0 + 600, [{ call: "JA1XYZ", p: 0.5, show: false }])];
    const r = analyse(outcomes, notes, { confirmed: new Set([attemptKey(outcomes[0]!.record)]) });
    expect(r.gate.attempts).toBe(2);
    expect(r.confirmed?.attempts).toBe(1);
    expect(analyse(outcomes, notes).confirmed).toBeNull();
  });

  it("breaks the result down by band", () => {
    const outcomes = [stored(call(), 1), stored(call({ band: "40m", ok: false, logged: false }), 2)];
    const notes = [note(T0, [{ call: "JA1XYZ", p: 0.5, show: false }]), note(T0, [{ call: "JA1XYZ", p: 0.5, show: false }], { band: "40m" })];
    const r = analyse(outcomes, notes);
    expect(r.bands.map((b) => [b.band, b.attempts, b.okRate])).toEqual([["20m", 1, 1], ["40m", 1, 0]]);
  });

  it("lists callsigns sending from more than three places in one day, and drops nothing", () => {
    const outcomes = ["a", "b", "c", "d"].map((from, i) => stored(call({ t: T0 + i * 600 }), i + 1, from));
    const notes = outcomes.map((s, i) => note(s.record.t, [{ call: "JA1XYZ", p: 0.5, show: false }], {}, i + 1));
    const r = analyse(outcomes, notes);
    expect(r.manyPlaces).toEqual([{ call: "W9XYZ", day: new Date(T0 * 1000).toISOString().slice(0, 10), places: 4 }]);
    expect(r.gate.attempts).toBe(4);
    expect(analyse(outcomes.slice(1), notes).manyPlaces).toEqual([]);
  });

  it("reports band changes (test B) apart from calls", () => {
    const qsy = (over: Partial<QsyOutcome>): QsyOutcome => ({
      v: 1, kind: "qsy", call: "W9XYZ", app: "test", t: T0, band: "17m", mode: "FT8", me: "EN52", dx: "JA1XYZ",
      surface: "needed", rule: "near", p: null, shown: null, ok: false, logged: false, decoded: true, ...over,
    });
    const r = analyse([stored(qsy({ ok: true, logged: true }), 1), stored(qsy({ t: T0 + 60, rule: "continent", decoded: false }), 2)], []);
    expect(r.testB).toMatchObject({ events: 2, users: 1, okRate: 0.5, decodedRate: 0.5, thin: true });
    expect(r.testB.rules).toEqual({ near: { events: 1, okRate: 1, decodedRate: 1 }, continent: { events: 1, okRate: 0, decodedRate: 0 } });
    expect(r.gate.attempts).toBe(0);
  });
});

describe("the basis of the score", () => {
  it("reports attempts scored on the station's own reports and on its area's beside the verdict", () => {
    const outcomes = [1, 2, 3, 4].map((i) => stored(call({ dx: `JA${i}XYZ`, t: T0 + i }), i));
    const notes = [note(T0, [
      { call: "JA1XYZ", p: 0.4, show: false, h: 0.3, basis: "own" },
      { call: "JA2XYZ", p: 0.6, show: true, h: 0.5, basis: "own" },
      { call: "JA3XYZ", p: 0.2, show: false, h: 0.1, basis: "area" },
      { call: "JA4XYZ", p: 0.2, show: false },
    ])];
    const r = analyse(outcomes, notes);
    expect(r.gate.attempts).toBe(4);
    expect(r.own.attempts).toBe(2);
    expect(r.area.attempts).toBe(1);
  });
});
