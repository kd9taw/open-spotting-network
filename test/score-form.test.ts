// Score version 1's number (decision 153's form 1): p from the 14 inputs a kept copy holds, and
// the version's numbers that give it, strictly checked and under the version's hash. The
// golden file is a made-up fit by the frozen test's own preparation and model
// (test/score-form-golden.py); its rows are written as a kept copy holds them.
import { describe, expect, it } from "vitest";
import golden from "./score-form-golden.json";
import { CURVES } from "../src/score-curves";
import { INPUTS, inputsOf, type KeptInputs } from "../src/score-inputs";
import { checkParams, paramsHash } from "../src/versions";
import { formP, type Form } from "../src/score-form";

/** The golden fit's numbers, with decision 226 (c)'s rule: no p while the history cannot be read. */
const FORM = { ...golden.form, needsHistory: true } as unknown as Form;
const BASELINE = { rate: 0.5061, snr: { a: 0.4344, b: 0.5533, none: 0.2 } };
const PARAMS = { cut: "2027-01-14T00:00:00Z", form: FORM, hearsYou: CURVES, baseline: BASELINE };
const CONTACT = { own: [0.2, 0.9], area: [-0.1, 0.8], snr: { own: [0.3, 0.9, 0.5], area: [0, 0.8, 0.4] } };

/** A golden row as one entry of a kept copy and its inputs. */
function copyOf(row: (typeof golden.rows)[number]) {
  const score = { call: "Q0DX/P", p: null, show: false, h: row.h, basis: row.basis as "own" | "area", ...(row.snr !== null && { snr: row.snr }), version: 1 };
  const kept: KeptInputs = { at: 1, row: 1, window: "ready", history: "ready", of: { Q0DX: row.of } };
  return { score, kept };
}

describe("p from a copy's inputs", () => {
  it("works out inputs 1 to 14 from what a copy keeps as the frozen test's pandas does, but for numpy's last bit in a log", () => {
    expect(golden.form.inputs.map((c) => c.name)).toEqual(INPUTS);
    let ulps = 0;
    for (const [i, row] of golden.rows.entries()) {
      const { score, kept } = copyOf(row);
      inputsOf(score as never, kept).forEach((v, j) => {
        const want = row.inputs[j]!;
        if (v === null || want === null) return expect(v, `row ${i}, ${INPUTS[j]}`).toBe(want);
        expect(Math.abs(v - want), `row ${i}, ${INPUTS[j]}`).toBeLessThanOrEqual(2 * Number.EPSILON * Math.abs(want));
        if (v !== want) ulps++;
      });
    }
    // numpy's log and log1p are its own, not the C library's or JavaScript's: why p is rounded.
    expect(ulps).toBeGreaterThan(0);
  });

  it("gives the Python's p to the last digit served on every row: missing inputs, their flags, both clips", () => {
    let flagged = 0, clipped = 0, ends = 0;
    for (const [i, row] of golden.rows.entries()) {
      const { score, kept } = copyOf(row);
      const values = inputsOf(score as never, kept);
      expect(formP(FORM, values), `row ${i}`).toBe(row.p);
      // scikit-learn's own sum, in the BLAS library's order, gives the same digits.
      expect(row.pModel, `row ${i}`).toBe(row.p);
      if (values.some((v, j) => v === null && FORM.inputs[j]!.missing !== undefined)) flagged++;
      if (values.some((v, j) => v !== null && Math.abs((v - FORM.inputs[j]!.mean) / FORM.inputs[j]!.sd) > FORM.clip)) clipped++;
      if (row.p === 0.01 || row.p === 0.99) ends++;
    }
    // The rows reach every branch of the rule.
    expect(flagged).toBeGreaterThan(100);
    expect(clipped).toBeGreaterThan(10);
    expect(ends).toBeGreaterThan(5);
    expect(golden.rows.some((r) => r.inputs.slice(4, 11).every((v) => v === null))).toBe(true);
    // dx_heard_me30 is missing on too few fit rows for a flag: imputed alone.
    expect(FORM.inputs[7]!.missing).toBeUndefined();
    expect(golden.rows.some((r) => r.inputs[7] === null)).toBe(true);
  });

  it("gives no number for a version without a form: the copy's p is what the contact step gave", () => {
    expect(checkParams({ cut: PARAMS.cut, contact: CONTACT, hearsYou: CURVES, baseline: BASELINE }).ok).toBe(true);
  });
});

describe("the version's numbers", () => {
  it("takes a form in place of the contact step, every number under the hash", async () => {
    const got = checkParams(JSON.parse(JSON.stringify(PARAMS)));
    expect(got).toEqual({ ok: true, params: PARAMS });
    const moved = structuredClone(PARAMS);
    moved.form.inputs[5]!.mean += 1e-12;
    expect(await paramsHash(moved as never)).not.toBe(await paramsHash(PARAMS as never));
    const flag = structuredClone(PARAMS);
    delete (flag.form.inputs[2] as { missing?: number }).missing;
    expect(await paramsHash(flag as never)).not.toBe(await paramsHash(PARAMS as never));
  });

  it("leaves today's form and its hashes as they were", async () => {
    const today = { cut: "2027-01-14T00:00:00Z", contact: CONTACT, hearsYou: CURVES, baseline: BASELINE };
    expect(checkParams(today)).toEqual({ ok: true, params: today });
    // Worked out by the code before forms were taken.
    expect(await paramsHash(today as never)).toBe("6b411d189dd0309b67ca9684351a0c6d33e1d0f3c5091a7eb90eae7c7c69b915");
  });

  it("refuses a form that is not exactly form 1's, and a version with both steps or neither", () => {
    const bad = (change: (p: Record<string, any>) => void) => {
      const p = structuredClone(PARAMS) as Record<string, any>;
      change(p);
      return checkParams(p);
    };
    const cases: [string, (p: Record<string, any>) => void][] = [
      ["both", (p) => (p.contact = CONTACT)],
      ["neither", (p) => delete p.form],
      ["extra field", (p) => (p.form.extra = 1)],
      ["no intercept", (p) => delete p.form.intercept],
      ["intercept text", (p) => (p.form.intercept = "0.1")],
      ["clip 0", (p) => (p.form.clip = 0)],
      ["clip missing", (p) => delete p.form.clip],
      ["p range upside down", (p) => (p.form.p = [0.99, 0.01])],
      ["p range at 1", (p) => (p.form.p = [0.01, 1])],
      ["p range of 3", (p) => (p.form.p = [0.01, 0.5, 0.99])],
      ["digits missing", (p) => delete p.form.digits],
      ["digits 6.5", (p) => (p.form.digits = 6.5)],
      ["digits 0", (p) => (p.form.digits = 0)],
      ["digits 16", (p) => (p.form.digits = 16)],
      ["needsHistory missing", (p) => delete p.form.needsHistory],
      ["needsHistory text", (p) => (p.form.needsHistory = "true")],
      ["needsHistory 1", (p) => (p.form.needsHistory = 1)],
      ["needsHistory null", (p) => (p.form.needsHistory = null)],
      ["13 inputs", (p) => p.form.inputs.pop()],
      ["inputs swapped", (p) => ([p.form.inputs[0], p.form.inputs[1]] = [p.form.inputs[1], p.form.inputs[0]])],
      ["form 2's inputs, not yet given", (p) => p.form.inputs.push({ ...p.form.inputs[1], name: "op_low" }, { ...p.form.inputs[1], name: "op_high" })],
      ["unknown name", (p) => (p.form.inputs[3].name = "x_dB")],
      ["sd 0", (p) => (p.form.inputs[4].sd = 0)],
      ["sd below 0", (p) => (p.form.inputs[4].sd = -1)],
      ["weight NaN", (p) => (p.form.inputs[4].weight = NaN)],
      ["median null", (p) => (p.form.inputs[4].median = null)],
      ["missing null", (p) => (p.form.inputs[4].missing = null)],
      ["mean missing", (p) => delete p.form.inputs[4].mean],
      ["input extra field", (p) => (p.form.inputs[4].clip = 5)],
      ["form not an object", (p) => (p.form = [])],
    ];
    for (const [name, change] of cases) {
      const got = bad(change);
      expect(got.ok, name).toBe(false);
      if (!got.ok) expect(got.why, name).toMatch(/^params\.(form|contact)/);
    }
  });
});
