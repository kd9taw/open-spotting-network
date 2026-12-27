// The station report card's assembly (decisions 161 and 170): each station-band's parts from
// the daily run's fit, with decision 170's minimums and daily checks applied, stored in shards.
// Every callsign here is made up (Q prefix), and every world is made up.
import { describe, expect, it } from "vitest";
import { GATES, bandCard, buildCards, checkBalance, fitAtOtherEnd, judgeAtOtherEnd, rbnStationCheck, wsprHearingCheck, type BandInput, type CardChecks, type RbnRow, type WsprRow } from "../src/card-build";
import { SHARDS, WHY, shardOf, type BandCard } from "../src/cards";
import { ATTRIBUTION } from "../src/intake";
import { HourBuilder, fit, type HourTable, type Hours, type SpotRow } from "../src/station-model";

const NOT = "not enough data";
const pass = { figure: 0.9, n: 400, pass: true };
const pm = { "50+": 2.5, "100+": 2.1, "200+": 1.6, "500+": 1.1 };
const CHECKS: CardChecks = {
  nextDay: { figure: 0.16, n: 2000, pass: true },
  coverage: { sending: { ...pass, figure: 0.8, plusMinus: pm }, hearing: { ...pass, figure: 0.8, plusMinus: pm }, balance: { ...pass, figure: 0.8, plusMinus: { "50+": 3.4, "100+": 2.9, "200+": 2.3, "500+": 1.6 } } },
  direction: pass,
  dayNight: pass,
  balance: { figure: 0.74, n: 5000, pass: true },
};
const sectors = (v: number[]) => v.map((x) => ({ sum: x * 20, n: 20 }));
const FULL: BandInput = {
  sending: { value: 2, n: 120 },
  hearing: { value: -1, n: 60 },
  sectors: sectors([3, -3, 0, 0.5, 0, 0, 0, 0]),
  day: { sum: -400, n: 100 },
  night: { sum: 0, n: 100 },
  hours: Array.from({ length: 24 }, (_, h) => ({ sum: h === 3 ? -140 : 0, n: h < 12 ? 20 : 0 })),
  areaStations: 20,
  reach: { receivers: 41, far: 12 },
  areaReach: { receivers: 30, far: 9 },
  middleHalf: { sending: [-1.8, 1.9], hearing: [-1.2, 1.4] },
  asOf: 200,
  weekly: [{ to: 100, sending: -2, hearing: -1 }],
};
/** FULL's series with this run's point: its shown figures. */
const SERIES = [{ to: 100, sending: -2, hearing: -1 }, { to: 200, sending: 2, hearing: -1 }];
const PARTS = ["sending", "hearing", "balance", "direction", "pattern", "dayNight", "worstHours", "reach", "middleHalf", "weekly"] as const;
const shown = (c: BandCard) => PARTS.filter((p) => c[p] !== null);

describe("promise 1: a card shows exactly the parts whose checks passed; each withheld part carries its reason", () => {
  it("every check passed: every part, with ± by pair-hours and dB to one decimal", () => {
    const c = bandCard(FULL, CHECKS);
    expect(shown(c)).toEqual([...PARTS]);
    expect(c.why).toEqual({});
    expect(c.sending).toEqual({ db: 2, pm: 2.1, pairHours: 120 });
    expect(c.hearing).toEqual({ db: -1, pm: 2.5, pairHours: 60 });
    // Its ± is the balance's own, by the fewer of its two figures' pair-hours (60: the 50+ class).
    expect(c.balance).toEqual({ db: 3, pm: 3.4 });
    expect(c.direction).toEqual({ db: [3, -3, 0, 0.5, 0, 0, 0, 0] });
    expect(c.pattern).toEqual({ best: "N", worst: "NE", spread: 6 });
    expect(c.dayNight).toEqual({ db: -4 });
    expect(c.worstHours).toEqual({ worst: 3, swing: 7 });
    expect(c.reach).toEqual({ receivers: 41, far: 12, area: { receivers: 30, far: 9 } });
    expect(c.middleHalf).toEqual({ sending: [-1.8, 1.9], hearing: [-1.2, 1.4] });
    expect(c.weekly).toEqual({ weeks: SERIES, changed: { sending: true, hearing: false } });
  });

  it("names which daily check holds back which parts", () => {
    expect(GATES).toEqual({
      sending: ["nextDay", "coverage.sending"], hearing: ["nextDay", "coverage.hearing"], balance: ["nextDay", "coverage.sending", "coverage.hearing", "coverage.balance", "balance"],
      direction: ["direction"], pattern: ["direction"], dayNight: ["dayNight"], worstHours: ["dayNight"], reach: [], middleHalf: ["nextDay"], weekly: ["nextDay"],
    });
  });

  it.each([
    ["the next-day cut failed", { nextDay: { figure: 0.05, n: 2000, pass: false } }, ["sending", "hearing", "balance", "middleHalf", "weekly"], WHY.failed],
    ["sending's ± coverage failed", { coverage: { ...CHECKS.coverage, sending: { ...CHECKS.coverage.sending, figure: 0.6, pass: false } } }, ["sending", "balance"], WHY.failed],
    ["hearing's ± coverage had too few to judge", { coverage: { ...CHECKS.coverage, hearing: { ...CHECKS.coverage.hearing, n: 100, pass: false, why: "too few to judge" } } }, ["hearing", "balance"], WHY.tooFew],
    ["the balance's mutual-pair check failed", { balance: { figure: 0.6, n: 5000, pass: false } }, ["balance"], WHY.failed],
    ["the balance's ± coverage had too few to judge", { coverage: { ...CHECKS.coverage, balance: { ...CHECKS.coverage.balance, n: 100, pass: false, why: "too few to judge" } } }, ["balance"], WHY.tooFew],
    ["direction failed", { direction: { figure: 0.7, n: 400, pass: false } }, ["direction", "pattern"], WHY.failed],
    ["day and night had too few to judge", { dayNight: { figure: 1, n: 20, pass: false, why: "too few to judge" } }, ["dayNight", "worstHours"], WHY.tooFew],
  ] as const)("%s: those parts are withheld with the reason, the rest shown", (_, over, held, why) => {
    const c = bandCard(FULL, { ...CHECKS, ...over } as CardChecks);
    expect(PARTS.filter((p) => c[p] === null)).toEqual(held);
    expect(c.why).toEqual(Object.fromEntries(held.map((p) => [p, why])));
  });

  it("a mode with no checks yet shows nothing measured by the model", () => {
    const c = bandCard(FULL, null);
    expect(shown(c)).toEqual(["reach"]);
    for (const p of PARTS.filter((p) => p !== "reach")) expect(c.why[p]).toBe(WHY.unchecked);
  });

  it("no ± measured for the station's pair-hours: the figure is withheld, never shown bare", () => {
    const c = bandCard(FULL, { ...CHECKS, coverage: { ...CHECKS.coverage, sending: { ...CHECKS.coverage.sending, plusMinus: { ...pm, "100+": null } } } });
    expect(c.sending).toBeNull();
    expect(c.why.sending).toBe(WHY.noPlusMinus);
    expect(c.balance).toBeNull();
  });

  it("no ± measured for the balance's pair-hours: the balance alone is withheld, never shown bare", () => {
    const c = bandCard(FULL, { ...CHECKS, coverage: { ...CHECKS.coverage, balance: { ...CHECKS.coverage.balance, plusMinus: { ...pm, "50+": null } } } });
    expect(c.balance).toBeNull();
    expect(c.why).toEqual({ balance: WHY.noPlusMinus });
    expect(c.sending).not.toBeNull();
  });

  it("checks from a run before the balance had its own: the balance is not yet checked, the rest shown", () => {
    const { balance: _, ...old } = CHECKS;
    const c = bandCard(FULL, { ...old, coverage: { sending: CHECKS.coverage.sending, hearing: CHECKS.coverage.hearing } } as unknown as CardChecks);
    expect(c.balance).toBeNull();
    expect(c.why).toEqual({ balance: WHY.unchecked });
  });
});

describe("the weekly series is held back exactly as the card's figures are", () => {
  // This run's sending is far from last week's: ungated, the series would say "changed".
  const moved: BandInput = { ...FULL, sending: { value: 4.2, n: 120 } };

  it("sending's ± coverage failed: no sending point in any week, no sending change; hearing's column kept", () => {
    const c = bandCard(moved, { ...CHECKS, coverage: { ...CHECKS.coverage, sending: { ...CHECKS.coverage.sending, figure: 0.6, pass: false } } });
    expect(c.sending).toBeNull();
    expect(c.weekly).toEqual({ weeks: [{ to: 100, sending: null, hearing: -1 }, { to: 200, sending: null, hearing: -1 }], changed: { sending: false, hearing: false } });
  });

  it("no ± measured for this run's pair-hours: this run's sending point is null too, and nothing has changed", () => {
    const c = bandCard(moved, { ...CHECKS, coverage: { ...CHECKS.coverage, sending: { ...CHECKS.coverage.sending, plusMinus: { ...pm, "100+": null } } } });
    expect(c.sending).toBeNull();
    expect(c.why.sending).toBe(WHY.noPlusMinus);
    expect(c.weekly).toEqual({ weeks: [{ to: 100, sending: -2, hearing: -1 }, { to: 200, sending: null, hearing: -1 }], changed: { sending: false, hearing: false } });
    // The same when it is the week before that has no figure.
    expect(bandCard({ ...moved, weekly: [{ to: 100, sending: null, hearing: -1 }] }, CHECKS).weekly!.changed).toEqual({ sending: false, hearing: false });
  });

  it("a column held back leaves too few weeks: the series is not enough data", () => {
    const c = bandCard({ ...FULL, weekly: [{ to: 100, sending: -2, hearing: null }], hearing: { value: -1, n: 40 } }, { ...CHECKS, coverage: { ...CHECKS.coverage, sending: { ...CHECKS.coverage.sending, pass: false } } });
    expect(c.weekly).toBeNull();
    expect(c.why.weekly).toBe(NOT);
  });
});

describe("promise 2: below section 1's minimums, not enough data, not a guess", () => {
  it("every part one below its minimum is null, the reason not enough data", () => {
    const c = bandCard({
      ...FULL,
      sending: { value: 2, n: 49 }, hearing: { value: -1, n: 49 },
      sectors: [...sectors([3, -3, 0]), ...Array.from({ length: 5 }, () => ({ sum: 0, n: 19 }))],
      night: { sum: 0, n: 99 },
      hours: FULL.hours.map((h, i) => (i === 11 ? { sum: 0, n: 19 } : h)),
      areaStations: 4,
      weekly: [],
    }, CHECKS);
    expect(shown(c)).toEqual([]);
    expect(c.why).toEqual(Object.fromEntries(PARTS.map((p) => [p, NOT])));
  });

  it("the middle half needs 20 area stations, reach 5", () => {
    expect(bandCard({ ...FULL, areaStations: 19 }, CHECKS).why).toEqual({ middleHalf: NOT });
    expect(bandCard({ ...FULL, areaStations: 5 }, CHECKS).reach).not.toBeNull();
  });
});

// ---- a made-up world, as the model's own tests build one -------------------------------
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const H0 = 1_796_342_400; // a UTC midnight
const GRIDS = ["FN42", "JO31", "EM12", "PM95", "QF56", "GG66", "KP20"];
const CALLS = Array.from({ length: 63 }, (_, i) => `Q${i % 10}${String.fromCharCode(65 + Math.floor(i / 10))}${"ABCDEFGHIJ"[i % 10]}`);
/** 24 hours of FT8 on 20m and 40m, every report path + S + H + noise; `drop` takes a station's reports out. */
function world(drop?: string): HourTable[] {
  const r = random(7), pr = random(8);
  const S = CALLS.map(() => [Math.floor(r() * 13) - 6, Math.floor(r() * 13) - 6]);
  const Hh = CALLS.map(() => [Math.floor(r() * 11) - 5, Math.floor(r() * 11) - 5]);
  const out: HourTable[] = [];
  for (let h = 0; h < 24; h++) {
    const b = new HourBuilder(H0 + h * 3600, "FT8");
    const path = new Map<string, number>();
    for (const [bi, band] of ["20m", "40m"].entries())
      for (let s = 0; s < CALLS.length; s++)
        for (let q = 0; q < CALLS.length; q++) {
          if (s === q || pr() >= 0.5) continue;
          const sg = GRIDS[s % 7]!, rg = GRIDS[q % 7]!, key = `${bi}|${sg}|${rg}`;
          const m = path.get(key) ?? path.set(key, Math.floor(pr() * 21) - 20).get(key)!;
          const e = Math.round((pr() * 2 - 1) * 2);
          if (CALLS[s] === drop || CALLS[q] === drop) continue;
          const row: SpotRow = { band, mode: "FT8", senderCall: CALLS[s]!, receiverCall: CALLS[q]!, senderGrid: sg, receiverGrid: rg, snrDb: m + S[s]![bi]! + Hh[q]![bi]! + e, rxTime: H0 + h * 3600 + 7 };
          b.add(row);
        }
    out.push(b.table());
  }
  return out;
}
const source = (ts: HourTable[]): Hours => (visit) => ts.forEach(visit);
const W = world();
const ASOF = H0 + 86400;
const run = (o: { withheld?: string[]; tables?: HourTable[]; checks?: CardChecks | null } = {}) =>
  buildCards([{ mode: "FT8", hours: source(o.tables ?? W), checks: o.checks === undefined ? CHECKS : o.checks, atOtherEnd: null, history: [] }], { asOf: ASOF, withheld: o.withheld ?? [] });

describe("cards from a fitted world", () => {
  const built = run();
  it("every station in the run has a card in its own shard, with its parts by mode and band", () => {
    const all = [...built.shards.values()].flatMap((s) => Object.keys(s.stations));
    expect(all.sort()).toEqual([...CALLS].sort());
    for (const call of CALLS) {
      const st = built.shards.get(shardOf(call))!.stations[call]!;
      expect(st.status).toBe("full");
      expect(Object.keys(st.modes!.FT8!)).toEqual(["40m", "20m"]);
      expect(st.modes!.FT8!["20m"]!.sending).not.toBeNull();
    }
  }, 30_000);

  it("compares each station with its field's middle station: the middle station of each field-band is 0 dB", () => {
    for (const band of ["20m", "40m"])
      for (const g of new Set(GRIDS.map((x) => x.slice(0, 2)))) {
        const members = CALLS.filter((_, i) => GRIDS[i % 7]!.startsWith(g));
        const dbs = members.map((c) => built.shards.get(shardOf(c))!.stations[c]!.modes!.FT8![band]!.sending!.db).sort((a, b) => a - b);
        expect(Math.abs(dbs[Math.floor(dbs.length / 2)]!)).toBeLessThanOrEqual(0.05);
      }
  });

  it("gives area tables with no callsign: each field-band's middle, middle half and station count", () => {
    expect(built.areas.length).toBe(2 * 7);
    expect(JSON.stringify(built.areas)).not.toMatch(/Q[0-9][A-Z]/);
    expect(built.areas[0]).toMatchObject({ mode: "FT8", band: "40m", field: expect.stringMatching(/^[A-R]{2}$/), sending: { stations: 9 }, hearing: { stations: 9 } });
  });

  it("each shard records the run's end and the at-other-end line per mode", () => {
    const s = built.shards.get(shardOf(CALLS[0]!))!;
    expect(s).toMatchObject({ v: 1, asOf: ASOF, shard: shardOf(CALLS[0]!), models: { FT8: { atOtherEnd: null, why: WHY.notMeasured } } });
  });
});

describe("status from the minimums alone, before the checks", () => {
  it.each([
    ["the next-day cut failed", { ...CHECKS, nextDay: { figure: 0.05, n: 2000, pass: false } }, WHY.failed],
    ["sending's coverage failed", { ...CHECKS, coverage: { ...CHECKS.coverage, sending: { ...CHECKS.coverage.sending, pass: false }, hearing: { ...CHECKS.coverage.hearing, pass: false } } }, WHY.failed],
    ["no checks yet", null, WHY.unchecked],
  ] as const)("%s: a station above the minimums is full, its withheld figures carrying the reason", (_, checks, why) => {
    const built = run({ checks: checks as CardChecks | null });
    for (const call of CALLS) {
      const st = built.shards.get(shardOf(call))!.stations[call]!;
      expect(st.status).toBe("full");
      const c = st.modes!.FT8!["20m"]!;
      expect(c.sending).toBeNull();
      expect(c.why.sending).toBe(why);
    }
    expect(built.counts).toMatchObject({ full: CALLS.length, thin: 0 });
  }, 30_000);
});

describe("promise 2 in a run: a station under every minimum", () => {
  it("is kept as thin, every figure null with not enough data", () => {
    // One more station, heard three times: far under 50 pair-hours.
    const extra = W.map((t, h) => {
      if (h > 2) return t;
      const b = new HourBuilder(t.hour, "FT8");
      for (let i = 0; i < t.band.length; i++) b.add({ band: ["160m", "80m", "60m", "40m", "30m", "20m"][t.band[i]!]!, mode: "FT8", senderCall: t.calls[t.sender[i]!]!, receiverCall: t.calls[t.receiver[i]!]!, senderGrid: "FN42", receiverGrid: "JO31", snrDb: Math.round(t.snrSum[i]! / t.count[i]!), rxTime: t.hour + 7 });
      b.add({ band: "20m", mode: "FT8", senderCall: "Q9NEW", receiverCall: CALLS[1]!, senderGrid: "FN42", receiverGrid: "JO31", snrDb: -12, rxTime: t.hour + 9 });
      return b.table();
    });
    const st = run({ tables: extra }).shards.get(shardOf("Q9NEW"))!.stations.Q9NEW!;
    expect(st.status).toBe("thin");
    const c = st.modes!.FT8!["20m"]!;
    expect(c.sending).toBeNull();
    expect(c.hearing).toBeNull();
    expect(c.why.sending).toBe(NOT);
    expect(c.why.hearing).toBe(NOT);
  }, 30_000);
});

describe("promise 5: shards are deterministic", () => {
  it("the same run gives the same shards, byte for byte, and all 4,096 of them", () => {
    const a = run(), b = run();
    expect(a.shards.size).toBe(SHARDS);
    expect([...a.shards.keys()]).toEqual([...b.shards.keys()]);
    for (const [k, s] of a.shards) expect(JSON.stringify(s)).toBe(JSON.stringify(b.shards.get(k)));
    // Stations in a shard in call order.
    for (const s of a.shards.values()) expect(Object.keys(s.stations)).toEqual(Object.keys(s.stations).sort());
  }, 60_000);
});

describe("promise 6: a withheld station still counts in its area's figures", () => {
  it("its card is withheld with no figures; every other card and every area table is as if it were not withheld", () => {
    const gone = CALLS[5]!;
    const a = run({ withheld: [gone] }), b = run();
    expect(a.shards.get(shardOf(gone))!.stations[gone]).toEqual({ status: "withheld" });
    expect(a.areas).toEqual(b.areas);
    for (const c of CALLS.filter((c) => c !== gone)) expect(a.shards.get(shardOf(c))!.stations[c]).toEqual(b.shards.get(shardOf(c))!.stations[c]);
    // And it does count: its field's tables change when its reports are taken out.
    const field = GRIDS[5 % 7]!.slice(0, 2);
    const without = run({ tables: world(gone) });
    const area = (x: typeof a) => x.areas.find((r) => r.band === "20m" && r.field === field)!;
    expect(area(a).sending.stations).toBe(9);
    expect(area(without).sending.stations).toBe(8);
  }, 60_000);

  it("is withheld by its base call, whatever form the list gives", () => {
    const gone = CALLS[5]!;
    expect(run({ withheld: [`${gone.toLowerCase()}/p`] }).shards.get(shardOf(gone))!.stations[gone]).toEqual({ status: "withheld" });
  }, 30_000);
});

describe("promise 7: the WSPR hearing check carries no callsign and its own licence", () => {
  // Three stations in field FN heard senders in field JO; their WSPR figures differ from the
  // middle of their peers by +4, -3 and 0 dB.
  const rows: WsprRow[] = [
    { day: "2026-12-06", band: 14, call: "Q1AA", loc4: "FN42", txf: "JO", n: 10, senders: 4, snrPerDbm: -20 },
    { day: "2026-12-06", band: 14, call: "Q2BB", loc4: "FN31", txf: "JO", n: 10, senders: 4, snrPerDbm: -27 },
    { day: "2026-12-06", band: 14, call: "Q3CC", loc4: "FN20", txf: "JO", n: 10, senders: 4, snrPerDbm: -24 },
  ].flatMap((r) => [r, { ...r, day: "2026-12-07" }, { ...r, day: "2026-12-08" }, { ...r, day: "2026-12-09" }, { ...r, day: "2026-12-10" }]);
  const hearing = new Map([["Q1AA|20m", 3], ["Q2BB|20m", 2.5], ["Q3CC|20m", -1], ["Q4DD|20m", 1]]);

  it("gives the share of stations on the same side of their area's middle, overall and where both are 2+ dB from it", () => {
    const out = wsprHearingCheck(rows, hearing, { from: "2026-12-06", to: "2026-12-12" });
    expect(out).toEqual({
      v: 1, licence: "CC BY-NC 4.0", source: WHY.wsprSource, mode: "FT8", days: ["2026-12-06", "2026-12-12"],
      // Q1AA +4 vs +3 (same, clear); Q2BB -3 vs +2.5 (opposite, clear); Q3CC 0 vs -1 (not counted on a side: 0).
      matched: 3, sameSide: 0.333, clear: { n: 2, sameSide: 0.5 },
    });
    expect(JSON.stringify(out)).not.toMatch(/Q[0-9][A-Z]/);
  });

  it("matches a WSPR station by its base call, and needs 5 WSPR rows and a group of 3 peers", () => {
    const portable = rows.map((r) => (r.call === "Q1AA" ? { ...r, call: "Q1AA/P" } : r));
    expect(wsprHearingCheck(portable, hearing, { from: "2026-12-06", to: "2026-12-12" }).matched).toBe(3);
    expect(wsprHearingCheck(rows.filter((r) => r.day !== "2026-12-10"), hearing, { from: "2026-12-06", to: "2026-12-12" }).matched).toBe(0);
    expect(wsprHearingCheck(rows.filter((r) => r.call !== "Q3CC"), hearing, { from: "2026-12-06", to: "2026-12-12" }).matched).toBe(0);
  });

  it("is not part of any card or shard", () => {
    const text = [...run().shards.values()].map((s) => JSON.stringify(s)).join("");
    expect(text).not.toMatch(/CC BY-NC|wspr/i);
    expect(ATTRIBUTION).not.toMatch(/wspr/i);
  }, 30_000);
});

describe("the RBN station check: hearing and sending, direction only, no callsign, never on a card", () => {
  // A made-up month. Hearing: three skimmers in prefix K heard senders in prefix DL every day
  // for 5 days, at medians 20, 13 and 16 dB: +4, -3 and 0 against their middle (16).
  const DAYS = ["2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28"];
  const rx = (call: string, dbMed: number, o: Partial<RbnRow> = {}): RbnRow[] =>
    DAYS.map((day) => ({ day, band: "20m", call, pfx: "K", otherPfx: "DL", n: 30, others: 4, dbMed, ...o }));
  const receivers = [...rx("Q1AA-2", 20), ...rx("Q2BB", 13), ...rx("Q3CC", 16)];
  // Sending: four senders in prefix DL heard by skimmers in two prefixes. In K (heard by 4
  // skimmers, weight 4): Q4DD 22, Q5EE 16, Q6FF 10, Q7GG 12 -> middle 14: +8, +2, -4, -2.
  // In JA (heard by 25, weight capped at 10): 9, 11, 13, 12 -> middle 11.5: -2.5, -0.5, +1.5, +0.5.
  // Weighted: Q4DD (4*8 + 10*-2.5)/14 = 0.5; Q5EE (8 - 5)/14 = 0.214; Q6FF (-16 + 15)/14 = -0.071;
  // Q7GG (-8 + 5)/14 = -0.214. Three days each: 6 rows per sender.
  const tx = (call: string, inK: number, inJA: number): RbnRow[] =>
    DAYS.slice(0, 3).flatMap((day) => [
      { day, band: "40m", call, pfx: "DL", otherPfx: "K", n: 12, others: 4, dbMed: inK },
      { day, band: "40m", call, pfx: "DL", otherPfx: "JA", n: 40, others: 25, dbMed: inJA },
    ]);
  const senders = [...tx("Q4DD", 22, 9), ...tx("Q5EE", 16, 11), ...tx("Q6FF", 10, 13), ...tx("Q7GG", 12, 12)];
  const ft8 = {
    hearing: new Map([["Q1AA|20m", 3], ["Q2BB|20m", 2.5], ["Q3CC|20m", -1], ["Q9ZZ|20m", 5]]),
    sending: new Map([["Q4DD|40m", 4], ["Q5EE|40m", 2], ["Q6FF|40m", 3], ["Q7GG|40m", -2.5]]),
  };
  const days = { from: "2026-11-24", to: "2026-11-30" };

  it("matches a hand computation: same side, clear cases (2+ dB both) and same third", () => {
    const out = rbnStationCheck(receivers, senders, ft8, days);
    expect(out).toEqual({
      v: 1, terms: WHY.rbnTerms, source: WHY.rbnSource, credit: "CW spots from the Reverse Beacon Network (reversebeacon.net).",
      mode: "FT8", days: ["2026-11-24", "2026-11-30"],
      // Q1AA +4 vs +3 (same, clear); Q2BB -3 vs +2.5 (opposite, clear); Q3CC 0 vs -1 (no side).
      // Thirds by FT8: Q3CC, Q2BB, Q1AA; by RBN: Q2BB, Q3CC, Q1AA: Q1AA alone in the same third.
      hearing: { matched: 3, sameSide: 0.333, clear: { n: 2, sameSide: 0.5 }, tercile: 0.333 },
      // Q4DD +0.5 vs +4, Q5EE +0.214 vs +2, Q6FF -0.071 vs +3, Q7GG -0.214 vs -2.5: 3 of 4 the same side.
      // None is 2+ dB from the middle on RBN: no clear case. Thirds of 4 (by rank 0, 0, 1, 2):
      // FT8 Q7GG 0, Q5EE 0, Q6FF 1, Q4DD 2; RBN Q7GG 0, Q6FF 0, Q5EE 1, Q4DD 2: Q7GG and Q4DD.
      sending: { matched: 4, sameSide: 0.75, clear: { n: 0, sameSide: null }, tercile: 0.5 },
    });
    expect(JSON.stringify(out)).not.toMatch(/Q[0-9][A-Z]/);
  });

  it("needs 5 rows, a group of 3, days inside the window, and both prefixes", () => {
    const hearingOf = (rows: RbnRow[]) => rbnStationCheck(rows, [], ft8, days).hearing.matched;
    expect(hearingOf(receivers.filter((r) => r.day !== "2026-11-28"))).toBe(0);
    expect(hearingOf(receivers.filter((r) => r.call !== "Q3CC"))).toBe(0);
    expect(hearingOf(receivers.map((r) => ({ ...r, day: r.day.replace("11-28", "11-23") })))).toBe(0);
    expect(hearingOf(receivers.map((r) => ({ ...r, otherPfx: "" })))).toBe(0);
    expect(rbnStationCheck([], [], ft8, days).hearing).toEqual({ matched: 0, sameSide: null, clear: { n: 0, sameSide: null }, tercile: null });
  });

  it("gives no dB: every number is a count or a share", () => {
    const out = rbnStationCheck(receivers, senders, ft8, days);
    for (const side of [out.hearing, out.sending]) for (const x of [side.sameSide, side.clear.sameSide, side.tercile]) if (x !== null) expect(x).toBeGreaterThanOrEqual(0), expect(x).toBeLessThanOrEqual(1);
  });

  it("is not part of any card or shard", () => {
    const text = [...run().shards.values()].map((s) => JSON.stringify(s)).join("");
    expect(text).not.toMatch(/reverse beacon|rbn|skimmer/i);
    expect(ATTRIBUTION).not.toMatch(/reverse beacon|rbn/i);
  }, 30_000);
});

describe("the weekly series", () => {
  it("joins the earlier runs' figures, oldest first, a week apart, with this run's last", () => {
    const call = CALLS[0]!;
    const now = run().shards.get(shardOf(call))!.stations[call]!.modes!.FT8!["20m"]!;
    const history = [
      { asOf: ASOF - 7 * 86400, figures: {}, shown: { [call]: { "20m": [now.sending!.db - 4, null] as [number, null] } } },
      { asOf: ASOF - 14 * 86400, figures: {}, shown: { [call]: { "20m": [now.sending!.db, null] as [number, null] } } },
    ];
    const c = buildCards([{ mode: "FT8", hours: source(W), checks: CHECKS, atOtherEnd: null, history }], { asOf: ASOF, withheld: [] }).shards.get(shardOf(call))!.stations[call]!.modes!.FT8!["20m"]!;
    expect(c.weekly!.weeks.map((w) => w.to)).toEqual([ASOF - 14 * 86400, ASOF - 7 * 86400, ASOF]);
    expect(c.weekly!.weeks.at(-1)).toEqual({ to: ASOF, sending: now.sending!.db, hearing: now.hearing!.db });
    expect(c.weekly!.changed.sending).toBe(true);
  }, 30_000);

  it("takes each earlier run's figures as its card showed them, never the figures it held back", () => {
    const call = CALLS[0]!;
    const now = run().shards.get(shardOf(call))!.stations[call]!.modes!.FT8!["20m"]!;
    // A week ago the figure passed its minimum but its check failed: kept, not shown.
    const history = [{ asOf: ASOF - 7 * 86400, figures: { [call]: { "20m": [now.sending!.db - 4, now.hearing!.db] as [number, number] } }, shown: { [call]: { "20m": [null, now.hearing!.db] as [null, number] } } }];
    const c = buildCards([{ mode: "FT8", hours: source(W), checks: CHECKS, atOtherEnd: null, history }], { asOf: ASOF, withheld: [] }).shards.get(shardOf(call))!.stations[call]!.modes!.FT8!["20m"]!;
    expect(c.weekly!.weeks[0]).toEqual({ to: ASOF - 7 * 86400, sending: null, hearing: now.hearing!.db });
    expect(c.weekly!.changed.sending).toBe(false);
  }, 30_000);

  it("records this run's shown figures for later runs: a figure held back by its check is null there, kept in the raw figures", () => {
    const failing = { ...CHECKS, coverage: { ...CHECKS.coverage, sending: { ...CHECKS.coverage.sending, pass: false } } };
    const f = run({ checks: failing }).figures.FT8!;
    const call = CALLS[0]!;
    expect(f.figures[call]!["20m"]![0]).not.toBeNull();
    expect(f.shown[call]!["20m"]![0]).toBeNull();
    expect(f.shown[call]!["20m"]![1]).not.toBeNull();
  }, 30_000);
});

describe("the balance's mutual-pair check", () => {
  it("on the next hours, the station with the higher balance is the one heard better in most clear mutual pairs", () => {
    const m = fit(source(W.slice(0, 12)));
    const c = checkBalance(source(W.slice(12)), m);
    expect(c.n).toBeGreaterThanOrEqual(100);
    // This world's paths are not the same both ways (each direction draws its own), so not every pair holds.
    expect(c.figure!).toBeGreaterThan(0.7);
    expect(c.pass).toBe(true);
  }, 30_000);

  it("fails when the balances point the wrong way (sending and hearing swapped)", () => {
    const m = fit(source(W.slice(0, 12)));
    const c = checkBalance(source(W.slice(12)), { ...m, sending: m.hearing, hearing: m.sending, sendingN: m.hearingN, hearingN: m.sendingN });
    expect(c.n).toBeGreaterThanOrEqual(100);
    expect(c.figure!).toBeLessThan(0.3);
    expect(c.pass).toBe(false);
  }, 30_000);

  it("counts each pair of stations once an hour, only where both have a balance and the two differ by 3 dB or more", () => {
    // Three stations on 20m (band 5 of 11): Q1A balance +4, Q1B 0, Q1C +1.5; Q1D has too few pair-hours.
    const NB = 11, calls = ["Q1A", "Q1B", "Q1C", "Q1D"], at = (i: number) => i * NB + 5;
    const m = { calls, index: new Map(calls.map((c, i) => [c, i])), sending: new Float32Array(4 * NB), hearing: new Float32Array(4 * NB), sendingN: new Uint32Array(4 * NB), hearingN: new Uint32Array(4 * NB) };
    [[4, 0], [0, 0], [1.5, 0], [9, 0]].forEach(([s, h], i) => ((m.sending[at(i)] = s!), (m.hearing[at(i)] = h!), (m.sendingN[at(i)] = 50), (m.hearingN[at(i)] = i === 3 ? 49 : 50)));
    const hour = (h: number, rows: [string, string, number][]) => {
      const b = new HourBuilder(H0 + h * 3600, "FT8");
      for (const [s, r, snr] of rows) b.add({ band: "20m", mode: "FT8", senderCall: s, receiverCall: r, senderGrid: "FN42", receiverGrid: "FN42", snrDb: snr, rxTime: H0 + h * 3600 + 7 });
      return b.table();
    };
    const c = checkBalance(source([
      // Hour 0: A and B heard each other, A better (held); A and C differ by 2.5 dB (not judged); B heard C (one way only).
      hour(0, [["Q1A", "Q1B", -5], ["Q1B", "Q1A", -9], ["Q1A", "Q1C", -1], ["Q1C", "Q1A", -1], ["Q1B", "Q1C", -3]]),
      // Hour 1: A and B again, B heard better (not held); A and D both ways (D has no balance).
      hour(1, [["Q1A", "Q1B", -12], ["Q1B", "Q1A", -4], ["Q1A", "Q1D", -2], ["Q1D", "Q1A", -20]]),
    ]), m);
    expect(c).toEqual({ figure: 0.5, n: 2, held: 1, pass: false });
  });
});

describe("the at-other-end line", () => {
  it("fitted on one day and judged on the next, beats taking the report heard as the report there", () => {
    const m = fit(source(W.slice(0, 12)));
    const line = fitAtOtherEnd(source(W.slice(0, 12)), m)!;
    expect(line).not.toBeNull();
    const { line: judged, check } = judgeAtOtherEnd(source(W.slice(12)), m, line);
    expect(check.n).toBeGreaterThanOrEqual(100);
    expect(check.after!).toBeLessThan(check.before!);
    expect(check.pass).toBe(true);
    expect(judged.full.error).toBeGreaterThan(0);
    expect(judged.plain.error).toBeGreaterThan(0);
  }, 30_000);

  it("is too few to judge under 100 pairs", () => {
    const m = fit(source(W.slice(0, 12)));
    const one = W[12]!;
    const few: HourTable = { ...one, band: one.band.subarray(0, 50), sender: one.sender.subarray(0, 50), receiver: one.receiver.subarray(0, 50), snrSum: one.snrSum.subarray(0, 50), count: one.count.subarray(0, 50), senderGrid: one.senderGrid.subarray(0, 50), receiverGrid: one.receiverGrid.subarray(0, 50) };
    const { check } = judgeAtOtherEnd(source([few]), m, fitAtOtherEnd(source(W.slice(0, 12)), m)!);
    expect(check).toMatchObject({ pass: false, why: WHY.tooFew });
  }, 30_000);
});
