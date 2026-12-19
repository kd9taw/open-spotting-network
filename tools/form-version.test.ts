// The tool that prints a fitted form's numbers for an announcement (score version 1), checked on
// made-up fits only: the golden fit of test/score-form-golden.py, dumped as the tool takes it,
// and that fit spoiled in the ways a dump can go wrong.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import golden from "../test/score-form-golden.json";
import { CURVES } from "../src/score-curves";
import { checkParams, paramsHash } from "../src/versions";
// @ts-expect-error: a plain Node script, without types.
import { formVersion } from "./form-version.mjs";

const CUT = "2026-12-13T00:00:00Z";
const BASELINE = { rate: 0.5061, snr: { a: 0.4344, b: 0.5533, none: 0.2 } };
type Dump = { inputs: { name: string; median: number; mean: number; sd: number; flagged: boolean }[]; coef: number[]; intercept: number; baseline: unknown; rows: { inputs: (number | null)[]; p: number }[] };

/** The golden fit as the Python that fitted it would dump it: the model's coef_ in its own column order. */
function dump(): Dump {
  return {
    inputs: golden.form.inputs.map((c) => ({ name: c.name, median: c.median, mean: c.mean, sd: c.sd, flagged: "missing" in c })),
    coef: golden.form.inputs.flatMap((c) => ("missing" in c ? [(c as { missing: number }).missing, c.weight] : [c.weight])),
    intercept: golden.form.intercept,
    baseline: BASELINE,
    rows: golden.rows.map((r) => ({ inputs: r.inputs, p: r.pModel })),
  };
}
const run = (d: unknown, ...args: string[]) => {
  const file = join(mkdtempSync(join(tmpdir(), "form-version-")), "dump.json");
  writeFileSync(file, JSON.stringify(d));
  return spawnSync("node", ["tools/form-version.mjs", file, ...args], { encoding: "utf8" });
};

describe("form-version", () => {
  it("prints the numbers the server takes, under the hash it checks, once every row comes out the same", async () => {
    const r = await formVersion(dump(), { cut: CUT });
    // Decision 226 (c): no p while the called stations' history cannot be read, under the hash.
    const want = { cut: CUT, form: { ...golden.form, needsHistory: true }, hearsYou: CURVES, baseline: BASELINE };
    expect(r.params).toEqual(want);
    expect(checkParams(JSON.parse(r.canonical))).toEqual({ ok: true, params: JSON.parse(r.canonical) });
    expect(r.hash).toBe(await paramsHash(want as never));
    expect(r.rows).toBe(golden.rows.length);
    expect(r.wrong).toEqual([]);
    const cli = run(dump(), "--cut", CUT);
    expect(cli.status, cli.stderr).toBe(0);
    expect(cli.stdout).toContain(`rows worked out again: ${golden.rows.length}; different at 6 places: 0`);
    expect(cli.stdout).toContain(`params: ${r.canonical}\nsha256 ${r.hash}`);
  });

  it("rounds the past-only baseline to 4 places, as tools/fit-version.mjs does (decision 227 (c))", async () => {
    const d = dump();
    d.baseline = { rate: 0.50614999, snr: { a: 0.43436, b: 0.553349, none: 0.2 } };
    const r = await formVersion(d, { cut: CUT });
    expect(r.params.baseline).toEqual({ rate: 0.5061, snr: { a: 0.4344, b: 0.5533, none: 0.2 } });
    expect(r.canonical).toContain('"baseline":{"rate":0.5061,"snr":{"a":0.4344,"b":0.5533,"none":0.2}}');
  });

  it("refuses numbers that do not give the dump's p, and prints none", async () => {
    const d = dump();
    d.coef[4]! += 0.01;
    const r = await formVersion(d, { cut: CUT });
    expect(r.wrong.length).toBeGreaterThan(10);
    const cli = run(d, "--cut", CUT);
    expect(cli.status).toBe(1);
    expect(cli.stdout).toContain("REFUSED: the numbers do not give the dump's p");
    expect(cli.stdout).not.toContain("params:");
  });

  it("refuses a dump in another order, with its flags lost, short of a number, or with no rows", async () => {
    const swapped = dump();
    [swapped.inputs[0], swapped.inputs[1]] = [swapped.inputs[1]!, swapped.inputs[0]!];
    await expect(formVersion(swapped, { cut: CUT })).rejects.toThrow(/server would refuse.*params\.form\.inputs/);
    const unflagged = dump();
    unflagged.inputs[2]!.flagged = false;
    await expect(formVersion(unflagged, { cut: CUT })).rejects.toThrow(/dump\.coef/);
    const short = dump();
    short.coef.pop();
    await expect(formVersion(short, { cut: CUT })).rejects.toThrow(/dump\.coef/);
    await expect(formVersion(dump(), { cut: "2026-12-32T00:00:00Z" })).rejects.toThrow(/cut/);
    const none = dump();
    none.rows = [];
    const cli = run(none, "--cut", CUT);
    expect(cli.status).toBe(1);
    expect(cli.stdout).toContain("REFUSED: no rows");
    expect(run(swapped, "--cut", CUT).status).toBe(1);
  });
});
