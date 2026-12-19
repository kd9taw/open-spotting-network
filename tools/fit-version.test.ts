// The offline fit of a score version (decisions 117 and 118): made-up calls only, never
// the trial's. The made-up contacts are drawn from the p the server's own scoring step
// gives under a known contact curve, and the copies are the entries that step keeps, so
// the fit is tied to what scoreReply applies at both ends. The golden test feeds the
// tool's numbers through the server's own scoring step and wants the very same p.
import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { scoreReply, type ContactCurve, type ScoreRequest } from "../src/intake";
import { CURVES } from "../src/score-curves";
import { canonicalJson, sha256 } from "../src/fingerprints";
import { checkParams, paramsHash, strictIso } from "../src/versions";
import { fitVersion, predictP, versionHash, joinExport, MIN_CALLS, cutOf } from "./fit-version.mjs";

const T0 = 1_800_000_000; // seconds
const CUT = (T0 + 40 * 86400) * 1000; // ms: every made-up call below is held before it
const TRUE = { a: -0.9, b: 0.8, c: 0.35, d: -0.5 };
/** TRUE as the server takes a contact step. */
const TRUE_CURVE: ContactCurve = {
  own: [TRUE.a, TRUE.b], area: [TRUE.a + TRUE.d, TRUE.b],
  snr: { own: [TRUE.a, TRUE.b, TRUE.c], area: [TRUE.a + TRUE.d, TRUE.b, TRUE.c] },
};

function rng(seed: number) {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

/** The entry the server keeps for one station: scoreReply under `contact`, as it runs. */
function served(call: string, h: number, basis: "own" | "area", db: number | null, t: number, contact: ContactCurve) {
  const request: ScoreRequest = { v: 1, call: "Q0TEST", grid: "EN52", band: "20m", mode: "FT8", keep: true, targets: [call], ...(db !== null && { snr: [db] }) };
  return scoreReply(request, t, [{ h, basis }], contact, 0).kept[0]!;
}

/**
 * `ops` operators with `perOp` calls each, contact drawn from the server's p under
 * TRUE_CURVE; the request carried a dB unless `noDb`. `slot`: seconds between calls.
 */
function makeLines(o: { ops: number; perOp: number; seed?: number; noDb?: (i: number) => boolean; idFrom?: number; slot?: (i: number) => number }) {
  const rnd = rng(o.seed ?? 11);
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const lines = [];
  let id = o.idFrom ?? 0;
  for (let u = 0; u < o.ops; u++) {
    const call = `Q${u}XYZ`;
    for (let i = 0; i < o.perOp; i++) {
      const z = gauss() * 1.5;
      const h = sigmoid(z);
      const area = rnd() < 0.3;
      const db = Math.round(-24 + 30 * rnd());
      const withDb = !(o.noDb?.(lines.length) ?? false);
      const t = T0 + (o.slot ? o.slot(i) : i * 2000 + u); // about 43 calls a day: under the marker cap
      const entry = served(`QA${i}ABC`, h, area ? "area" : "own", withDb ? db : null, t - 20, TRUE_CURVE);
      const ok = rnd() < entry.p!;
      const day = Math.floor(t / 86400);
      lines.push({
        id: ++id, at: (t + 30) * 1000, from: `m${u}-${day}`,
        record: { v: 1, kind: "call", call, app: "osn-companion/0.2.3", t, band: "20m", mode: "FT8", me: "EN52", dx: `QA${i}ABC`, snr: db, snrAge: 10, ntx: 3, init: "me", p: null, shown: false, ok, logged: ok },
        copy: { at: (t - 20) * 1000, ...entry },
      });
    }
  }
  return lines;
}

describe("fit-version", { timeout: 120_000 }, () => {
  it("recovers a known a, b and c from 5,000 calls whose contacts follow the server's own p", async () => {
    const r = await fitVersion(makeLines({ ops: 50, perOp: 100 }), { cut: CUT });
    expect(r.refused).toEqual([]);
    expect(r.stats.withDb.calls).toBe(5000);
    expect(r.stats.withDb.operators).toBe(50);
    const [a, b, c] = r.stats.withDb.own;
    const se = r.stats.withDb.se;
    for (const [got, want, s] of [[a, TRUE.a, se.a], [b, TRUE.b, se.b], [c, TRUE.c, se.c]] as const) {
      expect(s).toBeGreaterThan(0);
      expect(s).toBeLessThan(0.1);
      expect(Math.abs(got - want)).toBeLessThan(3 * s);
    }
    expect(Math.abs(r.stats.withDb.area[0] - (TRUE.a + TRUE.d))).toBeLessThan(3 * se.d + 3 * se.a);
    // The published numbers are the fit rounded to four places.
    expect(r.doc.contact.snr.own[1]).toBe(Math.round(b * 1e4) / 1e4);
  });

  it("emits what the server takes as a version's numbers, under the server's own hash", async () => {
    const r = await fitVersion(makeLines({ ops: 50, perOp: 100 }), { cut: CUT });
    const checked = checkParams(JSON.parse(r.canonical));
    expect(checked.ok).toBe(true);
    expect(r.hash).toBe(await paramsHash(r.doc));
    // The "hears you" curves are version 0's unless given.
    expect(r.doc.hearsYou).toEqual(CURVES);
  });

  it(`refuses below ${MIN_CALLS} calls, and emits a marked test version only with forceTest, which the server refuses`, async () => {
    const lines = makeLines({ ops: 20, perOp: 14 });
    const r = await fitVersion(lines, { cut: CUT });
    expect(r.doc).toBeNull();
    expect(r.hash).toBeNull();
    expect(r.refused.join(" ")).toMatch(/280 calls, from 20 operators/);
    const f = await fitVersion(lines, { cut: CUT, forceTest: true });
    expect(f.refused.length).toBeGreaterThan(0);
    expect(f.doc.test).toBe(true);
    expect(f.hash).toBe(await versionHash(f.doc));
    expect(checkParams(f.doc).ok).toBe(false);
    // Exactly at the minimum it does not refuse for that reason.
    const at = await fitVersion(makeLines({ ops: 20, perOp: 15 }), { cut: CUT });
    expect(at.stats.withDb.calls).toBe(300);
    expect(at.refused.join(" ")).not.toMatch(/calls, from/);
  });

  it("uses the form without the dB when the dB form cannot be fitted, with no snr key, and the server applies it", async () => {
    // 20 operators, 800 calls: enough for the form without the dB, 200 with it.
    const lines = makeLines({ ops: 20, perOp: 40, noDb: (i) => i % 4 !== 0 });
    const r = await fitVersion(lines, { cut: CUT });
    expect(r.refused).toEqual([]);
    expect(r.dbNotUsed.join(" ")).toMatch(/200 calls whose request carried the dB/);
    expect(r.doc).not.toBeNull();
    expect("snr" in r.doc.contact).toBe(false);
    expect(Object.keys(r.doc.contact).sort()).toEqual(["area", "own"]);
    expect(checkParams(JSON.parse(r.canonical)).ok).toBe(true);
    // The server applies the form without the dB even to a request that carried one.
    const kept = served("QA1ABC", 0.4, "own", -10, T0, r.doc.contact);
    expect(Object.is(kept.p, predictP(r.doc.contact, 0.4, "own", -10))).toBe(true);
    expect(Object.is(kept.p, predictP(r.doc.contact, 0.4, "own", null))).toBe(true);
    // And with no dB calls at all.
    const none = await fitVersion(makeLines({ ops: 20, perOp: 40, noDb: () => true }), { cut: CUT });
    expect(none.doc).not.toBeNull();
    expect("snr" in none.doc.contact).toBe(false);
  });

  it("leaves out calls without the dB from the dB fit, and calls held at or after the fit cut from both", async () => {
    const base = makeLines({ ops: 50, perOp: 100 });
    const r0 = await fitVersion(base, { cut: CUT });
    // Noise that would move every number: no dB in the request, or held after the cut.
    const rnd = rng(99);
    const noise = makeLines({ ops: 50, perOp: 30, seed: 5, noDb: () => true, idFrom: 100000 }).map((l) => ({ ...l, record: { ...l.record, call: `W${l.record.call}`, ok: rnd() < 0.5 } }));
    const late = makeLines({ ops: 50, perOp: 30, seed: 6, idFrom: 200000 }).map((l) => ({ ...l, at: CUT, record: { ...l.record, call: `N${l.record.call}`, ok: !l.record.ok } }));
    const r1 = await fitVersion([...base, ...late], { cut: CUT });
    expect(r1.stats.withDb).toEqual(r0.stats.withDb);
    expect(r1.stats.withoutDb).toEqual(r0.stats.withoutDb);
    expect(r1.hash).toBe(r0.hash);
    expect(r1.stats.dropped.afterCut).toBe(1500);
    const r2 = await fitVersion([...base, ...noise], { cut: CUT });
    expect(r2.stats.withDb).toEqual(r0.stats.withDb);
    expect(r2.stats.withoutDb.calls).toBe(6500);
    // A cut one millisecond later takes the late calls in.
    const r3 = await fitVersion([...base, ...late], { cut: CUT + 1 });
    expect(r3.stats.withDb.calls).toBe(6500);
  });

  it("takes versions as numbers: fits copies naming version 0, as written or left out, and leaves out other versions", async () => {
    const base = makeLines({ ops: 50, perOp: 100 });
    // scoreReply writes version 0 on every entry; a copy kept before versions has none.
    expect(base.every((l) => l.copy.version === 0)).toBe(true);
    const r0 = await fitVersion(base, { cut: CUT });
    expect(r0.stats.dropped.otherVersion).toBe(0);
    expect(r0.stats.withDb.calls).toBe(5000);
    const unnamed = base.map((l) => {
      const { version: _v, ...copy } = l.copy;
      return { ...l, copy };
    });
    expect((await fitVersion(unnamed, { cut: CUT })).hash).toBe(r0.hash);
    const other = makeLines({ ops: 10, perOp: 30, seed: 8, idFrom: 300000 }).map((l) => ({ ...l, record: { ...l.record, call: `V${l.record.call}` }, copy: { ...l.copy, version: 1 } }));
    const r1 = await fitVersion([...base, ...other], { cut: CUT });
    expect(r1.hash).toBe(r0.hash);
    expect(r1.stats.dropped.otherVersion).toBe(300);
    // Fitted on version 1's copies when asked, by number.
    const r2 = await fitVersion([...base, ...other], { cut: CUT, versions: [0, 1] });
    expect(r2.stats.withDb.calls).toBe(5300);
  });

  it("fits only calls whose init is certain (decision 112, D4), and fits them as sent only when asked, for information", async () => {
    const base = makeLines({ ops: 50, perOp: 100 });
    const r0 = await fitVersion(base, { cut: CUT });
    // 300 calls from programs on the old or an unknown init rule, contacts turned over: they would move every number.
    const old = makeLines({ ops: 10, perOp: 30, seed: 9, idFrom: 400000 }).map((l, i) => ({
      ...l, record: { ...l.record, call: `U${l.record.call}`, app: i % 2 ? "nexus/1.25.0" : "wsjt-x/2.7.0", ok: !l.record.ok },
    }));
    const r1 = await fitVersion([...base, ...old], { cut: CUT });
    expect(r1.hash).toBe(r0.hash);
    expect(r1.stats.dropped.notCounted).toBe(300);
    const asSent = await fitVersion([...base, ...old], { cut: CUT, init: "as sent" });
    expect(asSent.stats.withDb.calls).toBe(5300);
    expect(asSent.stats.dropped.notCounted).toBe(0);
    expect(asSent.hash).not.toBe(r0.hash);
    await expect(fitVersion(base, { cut: CUT, init: "cq" })).rejects.toThrow(/init/);
  });

  it("puts the fit cut under the hash, as an ISO time the server takes (D5)", async () => {
    const lines = makeLines({ ops: 20, perOp: 40 });
    const r = await fitVersion(lines, { cut: CUT });
    expect(r.doc.cut).toBe(new Date(CUT).toISOString().replace(".000Z", "Z"));
    expect(checkParams(JSON.parse(r.canonical)).ok).toBe(true);
    expect(r.hash).toBe(await paramsHash(r.doc));
    // The same calls under a later cut: the same numbers, another hash.
    const later = await fitVersion(lines, { cut: CUT + 86_400_000 });
    expect(later.doc.contact).toEqual(r.doc.contact);
    expect(later.hash).not.toBe(r.hash);
  });

  it("gives the same output whatever the export's order, calls tied in time included", async () => {
    // 20 operators, 130 calls each, two to an FT8 slot: the cap of 100 cuts between ties.
    const lines = makeLines({ ops: 20, perOp: 130, seed: 21, slot: (i) => Math.floor(i / 2) * 15 });
    const r0 = await fitVersion(lines, { cut: CUT });
    const rnd = rng(4);
    const shuffled = lines.map((l) => [rnd(), l] as const).sort((p, q) => p[0] - q[0]).map(([, l]) => l);
    expect(shuffled.map((l) => l.id)).not.toEqual(lines.map((l) => l.id));
    const r1 = await fitVersion(shuffled, { cut: CUT });
    expect(r1.stats).toEqual(r0.stats);
    expect(r1.hash).toBe(r0.hash);
    expect(r1.hash).not.toBeNull();
  });

  it("refuses a fit that has not converged", async () => {
    // With its ridge, Newton's method converged within fitLogistic's 25 steps on every
    // made-up set tried, separated ones included, so the limit is reached here by making
    // fitLogistic stop after 2 steps, as it stops after 25 whether or not it has converged.
    const lines = makeLines({ ops: 20, perOp: 40 });
    expect((await fitVersion(lines, { cut: CUT })).refused).toEqual([]);
    vi.resetModules();
    vi.doMock("../src/workability.ts", async (load) => {
      const m = await load<typeof import("../src/workability")>();
      return { ...m, fitLogistic: (rows: number[][], y: number[], ridge?: number) => m.fitLogistic(rows, y, ridge, 2) };
    });
    try {
      const { fitVersion: stopped } = await import("./fit-version.mjs");
      const r = await stopped(lines, { cut: CUT });
      expect(r.doc).toBeNull();
      expect(r.refused.join(" ")).toMatch(/without the dB: the fit did not converge/);
      expect(r.dbNotUsed.join(" ")).toMatch(/with the dB: the fit did not converge/);
    } finally {
      vi.doUnmock("../src/workability.ts");
      vi.resetModules();
    }
  });

  it("gives one hash whatever the key order, and a different one when a number moves", async () => {
    const r = await fitVersion(makeLines({ ops: 50, perOp: 100 }), { cut: CUT });
    const reversed = JSON.parse(JSON.stringify(r.doc), (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v));
    expect(Object.keys(reversed)).not.toEqual(Object.keys(r.doc));
    expect(await versionHash(reversed)).toBe(r.hash);
    expect(r.hash).toBe(await sha256(canonicalJson(r.doc)));
    expect(r.canonical).toBe(canonicalJson(r.doc));
    const moved = structuredClone(r.doc);
    moved.contact.snr.own[2] += 1e-4;
    expect(await versionHash(moved)).not.toBe(r.hash);
  });

  it("joins the routes' output into the export, one line per call record, the version from the entry", () => {
    const lines = makeLines({ ops: 2, perOp: 3 });
    const outcomes = lines.map((l) => ({ id: l.id, at: l.at, from: l.from, record: l.record }));
    const notes = lines.map((l, i) => {
      const { at, ...entry } = l.copy;
      return { id: i + 1, at, note: { call: l.record.call, band: "20m", mode: "FT8", scores: [{ call: "OTHER1", p: null, show: false, version: 0 }, entry] } };
    });
    expect(joinExport(outcomes, notes)).toEqual(lines);
  });
});

describe("golden: the tool's numbers through the server's own step", { timeout: 60_000 }, () => {
  // A fixed made-up capture: what the score request carried (the dB, or none) and the
  // server's h and basis for each station.
  const CAPTURE: { h: number; basis: "own" | "area"; db: number | null }[] = [
    { h: 0.02, basis: "own", db: -24 }, { h: 0.1, basis: "own", db: -18 }, { h: 0.37, basis: "own", db: -12 },
    { h: 0.5, basis: "area", db: -7 }, { h: 0.73, basis: "own", db: 0 }, { h: 0.9, basis: "area", db: 5 },
    { h: 0.999999, basis: "own", db: 12 }, { h: 0, basis: "own", db: -3 }, { h: 1, basis: "area", db: -15 },
    { h: 0.42, basis: "own", db: null }, { h: 0.88, basis: "area", db: null }, { h: 0.0001, basis: "area", db: 60 },
  ];
  // The p for each, stored: a change that moves a digit without a new version fails here.
  // (The hash moved on 2026-12-07 when the numbers took the server's `params` shape, and
  // again that day when the fit cut went under it (D5); the fitted numbers and this table
  // did not move.)
  const GOLDEN_HASH = "9f28a590d8d599b8b28f694780445b82b6981f7a09302af40dd4f31ec30b67f0";
  const GOLDEN_P = [
    0.00747727788301566, 0.03487853434194756, 0.14487388557429556, 0.17256022773745697,
    0.47821869133027767, 0.6551540010124187, 0.9999689852650535, 0.000008081805865485992,
    0.999854970323437, 0.1891152734808906, 0.4771766566336257, 0.0026539707610433,
  ];

  it("gives exactly the p the tool predicts, and the stored table", async () => {
    const r = await fitVersion(makeLines({ ops: 50, perOp: 100 }), { cut: CUT });
    const request: ScoreRequest = {
      v: 1, call: "Q0TEST", grid: "EN52", band: "20m", mode: "FT8", keep: true,
      targets: CAPTURE.map((_, i) => `QA${i}GLD`), snr: CAPTURE.map((c) => c.db),
    };
    const { kept } = scoreReply(request, T0, CAPTURE.map((c) => ({ h: c.h, basis: c.basis })), r.doc.contact, 1);
    const server = kept.map((k) => k.p);
    const tool = CAPTURE.map((c) => predictP(r.doc.contact, c.h, c.basis, c.db));
    expect(server).toEqual(tool);
    for (let i = 0; i < CAPTURE.length; i++) expect(Object.is(server[i], tool[i])).toBe(true);
    expect(kept.every((k) => k.version === 1)).toBe(true);
    expect(r.hash).toBe(GOLDEN_HASH);
    expect(tool).toEqual(GOLDEN_P);
  });
});

describe("the fit cut as typed (--cut)", () => {
  // The server refuses an announced cut that does not write back as given, but fit-version
  // would hand it a moved-on one (2027-02-30 as 2027-03-02), which passes: so the tool refuses too, by the server's rule.
  const cases = [
    "2027-01-08T00:00:00Z", "2027-01-08T23:59:59.999Z", "2027-01-08T12:00:00.000Z",
    "2027-02-30T00:00:00Z", "2027-01-08T24:00:00Z", "2027-01-08T23:60:00Z", "2027-13-01T00:00:00Z",
    "2027-01-08", "2027-01-08T00:00:00", "2027-01-08T00:00:00+00:00", "", "Jan 8 2027",
  ];
  it.each(cases)("takes %j exactly when the server would", (text) => {
    expect(cutOf(text)).toBe(strictIso(text));
  });
  it("refuses 2027-02-30 and T24:00 on the command line, before reading the export", () => {
    for (const cut of ["2027-02-30T00:00:00Z", "2027-01-08T24:00:00Z"]) {
      const r = spawnSync(process.execPath, ["tools/fit-version.mjs", "no-such-export.jsonl", "--cut", cut], { encoding: "utf8" });
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/--cut/);
    }
  });
});

describe("a form (decision 153)", () => {
  it("is refused: this tool fits the contact step only, and says where a form's numbers come from", () => {
    const r = spawnSync(process.execPath, ["tools/fit-version.mjs", "no-such-export.jsonl", "--cut", "2027-01-08T00:00:00Z", "--form"], { encoding: "utf8" });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/contact step only.*\n.*tools\/form-version\.mjs/s);
  });
});
