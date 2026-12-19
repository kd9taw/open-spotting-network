// Prints a fitted form's numbers (score version 1, decision 153) as POST /v0/versions takes them
// (`params`: {cut, form, hearsYou, baseline}, src/versions.ts checkParams) in canonical JSON (the
// rules of src/fingerprints.ts) with their SHA-256, the hash the server checks the announcement
// against; and checks them first by working every row of the fit's dump out again with the
// server's own rule (src/score-form.ts formP). Any row that does not come out the same, or
// numbers the server would refuse, and nothing is printed: exit 1.
//
//   node tools/form-version.mjs dump.json --cut 2026-12-13T00:00:00Z [--curves curves.json] [--out params.json]
//
// THE DUMP is written by the Python that fitted the form, from the fitted model and its data:
//   {"inputs":   [{"name", "median", "mean", "sd", "flagged"}, ...]  each input in the form's order
//                 (src/score-inputs.ts INPUTS): the fit's median, then the mean and sd after the
//                 median filled the gaps (an sd of 0 written as 1), and whether a was-missing column
//                 was added (over 2% of the fit's values missing);
//    "coef":     the model's coef_[0], its columns in the order the preparation made them (for each
//                 input, its was-missing column if flagged, then the input);
//    "intercept": the model's intercept_[0];
//    "baseline": the past-only baseline, as tools/fit-version.mjs snrBaseline gives it (rounded here
//                 to 4 places, as fit-version rounds it, decision 227 (c));
//    "rows":     [{"inputs": [14 numbers or null], "p": the model's p for the row, clipped}]}
// test/score-form-golden.py reads its numbers off a fit the same way. The rows should be the
// graded calls, or any calls the model scored. Every number is printed as JavaScript reads it
// (shortest round trip), which is the number the dump holds.
//
// The form's other numbers are the frozen test's: a 5 sd clip and p within 0.01 and 0.99; p is
// served to 6 decimal places, which is what the rows are checked to (decision 226 (a)); and no p
// while the called stations' history cannot be read (decision 226 (c)).
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";

// The rule and the checks are TypeScript that plain Node does not run as it is, so they are
// built first, as tools/derive-inputs.mjs does. esbuild comes with wrangler.
const entry = ["score-form", "score-curves", "fingerprints", "versions"].map((m) => `export * from "./${m}";`).join("\n");
const built = await build({ stdin: { contents: entry, resolveDir: fileURLToPath(new URL("../src", import.meta.url)) }, bundle: true, write: false, format: "esm", target: "es2022", logLevel: "silent" });
const { CURVES, canonicalJson, checkParams, formP, sha256, strictIso } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].contents).toString("base64")}`);

export const CLIP = 5, RANGE = [0.01, 0.99], DIGITS = 6, NEEDS_HISTORY = true;

/** The past-only baseline's numbers, to 4 places, as tools/fit-version.mjs rounds them (decision 227 (c)). */
const round4 = (x) => (typeof x === "number" ? Math.round(x * 1e4) / 1e4 : x);
const baseline4 = (b) => (b && typeof b === "object" ? { ...b, rate: round4(b.rate), ...(b.snr && typeof b.snr === "object" && { snr: { ...b.snr, a: round4(b.snr.a), b: round4(b.snr.b), none: round4(b.snr.none) } }) } : b);

/** A p rounded as formP rounds it. */
const served = (p) => Math.round(Math.min(RANGE[1], Math.max(RANGE[0], p)) * 10 ** DIGITS) / 10 ** DIGITS;

/**
 * The version's numbers from a dump, and the rows that do not come out the same. Throws on a dump
 * whose shape is wrong, or on numbers the server would refuse.
 */
export async function formVersion(dump, { cut, curves = CURVES }) {
  if (!Array.isArray(dump?.inputs) || !Array.isArray(dump?.coef) || !Array.isArray(dump?.rows)) throw new Error("dump: must hold inputs, coef, intercept, baseline and rows");
  const coef = [...dump.coef];
  const inputs = dump.inputs.map((c) => {
    if (typeof c?.flagged !== "boolean") throw new Error(`dump.inputs: ${JSON.stringify(c?.name)} has no flagged true or false`);
    const missing = c.flagged ? coef.shift() : undefined;
    return { name: c.name, median: c.median, ...(missing !== undefined && { missing }), mean: c.mean, sd: c.sd, weight: coef.shift() };
  });
  if (coef.length !== 0 || inputs.some((c) => c.weight === undefined)) throw new Error(`dump.coef: ${dump.coef.length} numbers, where the inputs and their flags make ${dump.coef.length - coef.length + inputs.filter((c) => c.weight === undefined).length}`);
  const params = { cut, form: { inputs, intercept: dump.intercept, clip: CLIP, p: RANGE, digits: DIGITS, needsHistory: NEEDS_HISTORY }, hearsYou: curves, baseline: baseline4(dump.baseline) };
  const checked = checkParams(JSON.parse(JSON.stringify(params)));
  if (!checked.ok) throw new Error(`the server would refuse these numbers: ${checked.why}`);
  if (!Number.isFinite(strictIso(cut))) throw new Error(`cut: ${JSON.stringify(cut)} is not a time written as 2027-01-08T00:00:00Z`);
  const wrong = [];
  dump.rows.forEach((r, i) => {
    const got = formP(params.form, r.inputs), want = served(r.p);
    if (got !== want) wrong.push({ row: i, got, want, p: r.p });
  });
  const canonical = canonicalJson(params);
  return { params, canonical, hash: await sha256(canonical), rows: dump.rows.length, wrong };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) (async () => {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { cut: { type: "string" }, curves: { type: "string" }, out: { type: "string" } } });
  if (positionals.length !== 1 || values.cut === undefined) {
    console.error("usage: node tools/form-version.mjs dump.json --cut <ISO time> [--curves curves.json] [--out params.json]");
    process.exit(2);
  }
  const dump = JSON.parse(readFileSync(positionals[0], "utf8"));
  const curves = values.curves ? JSON.parse(readFileSync(values.curves, "utf8")) : CURVES;
  let r;
  try {
    r = await formVersion(dump, { cut: values.cut, curves });
  } catch (e) {
    console.error(`REFUSED: ${e.message}`);
    process.exit(1);
  }
  console.log(`rows worked out again: ${r.rows}; different at ${DIGITS} places: ${r.wrong.length}`);
  for (const w of r.wrong.slice(0, 20)) console.log(`  row ${w.row}: the rule gives ${w.got}, the dump's p ${w.p} is ${w.want}`);
  if (r.wrong.length || r.rows === 0) {
    console.log(r.rows === 0 ? "\nREFUSED: no rows to check the numbers by" : "\nREFUSED: the numbers do not give the dump's p");
    process.exit(1);
  }
  for (const c of r.params.form.inputs) console.log(`  ${c.name.padEnd(17)} median ${c.median}, mean ${c.mean}, sd ${c.sd}, weight ${c.weight}${c.missing === undefined ? "" : `, missing ${c.missing}`}`);
  console.log(`  intercept ${r.params.form.intercept}; clip ${CLIP} sd; p within ${RANGE.join(" and ")}, to ${DIGITS} places`);
  if (values.out) writeFileSync(values.out, `${r.canonical}\n`);
  console.log(`\nparams: ${r.canonical}\nsha256 ${r.hash}`);
})();
