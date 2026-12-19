// Score version 1's number (decision 153): p from inputs 1 to 14 (src/score-inputs.ts INPUTS),
// by the frozen test's preparation and model (validation SPEC.md, "The fit"). For each input in
// order: a missing value takes the fit's median, and where the fit added a was-missing column
// that column is 1 (else 0); the value is standardised by the fit's mean and sd and held within
// `clip` sds. Then
//
//   z = sum over the inputs, in order, of (was-missing * missing) then (standardised * weight)
//   p = 1 / (1 + exp(-(z + intercept))), held within p[0] and p[1], then rounded to `digits`
//       decimal places, halves up (Math.round(p * 10 ** digits) / 10 ** digits)
//
// The sum is taken one term at a time, in that order, from 0. Unrounded, p cannot be the same as
// the frozen test's to the last bit: scikit-learn leaves the order of its sum to the BLAS library
// and the machine, and numpy's log, log1p and exp are not JavaScript's (test/score-form-golden.py).
// Those differences are a few parts in 10^16; rounded to six places, the Python's p and the
// server's are the same digits, and anyone can work a copy's p out again in any language.
import { INPUTS, type KeptInputs } from "./score-inputs";

/** One input's numbers, as the fit's preparation used them. `missing` is the was-missing column's weight, only where the fit had one. */
export interface FormInput {
  name: string;
  median: number;
  mean: number;
  sd: number;
  weight: number;
  missing?: number;
}

export interface Form {
  inputs: FormInput[];
  intercept: number;
  /** Standardised values are held within this many sds (5). */
  clip: number;
  /** p is held within these (0.01 and 0.99). */
  p: [number, number];
  /** Then rounded to this many decimal places (6). */
  digits: number;
  /**
   * No p while the called stations' history cannot be read (filling or failed): decision 226 (c),
   * true. The frozen test never has inputs 12 to 14 missing (SPEC.md), so without it they would
   * take the fit's medians, which the test never did. Under the hash, since it decides the number
   * a request gets.
   */
  needsHistory: boolean;
}

/**
 * The input lists a form may have. Form 2 (decision 153) adds "op_low" and "op_high", inputs 15
 * and 16, from the private table frozen at the fit cut; they are taken here once the server can
 * give them (inputsOf, and the table's fingerprint under the hash).
 */
const LISTS: readonly (readonly string[])[] = [INPUTS];

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const keys = (o: object) => Object.keys(o).sort().join();

/** What is wrong with a form, or null. Nothing else is taken. */
export function formWrong(json: unknown): string | null {
  if (typeof json !== "object" || json === null || Array.isArray(json)) return "params.form: not an object";
  const f = json as Record<string, unknown>;
  if (keys(f) !== "clip,digits,inputs,intercept,needsHistory,p") return "params.form: must be {inputs, intercept, clip, p, digits, needsHistory} and nothing else";
  if (typeof f.needsHistory !== "boolean") return "params.form.needsHistory: must be true or false";
  if (!finite(f.intercept)) return "params.form.intercept: must be a number";
  if (!finite(f.clip) || f.clip <= 0) return "params.form.clip: must be a number above 0";
  if (!Number.isInteger(f.digits) || (f.digits as number) < 1 || (f.digits as number) > 12) return "params.form.digits: must be a whole number from 1 to 12";
  const p = f.p as number[];
  if (!Array.isArray(p) || p.length !== 2 || !p.every(finite) || !(0 < p[0]! && p[0]! < p[1]! && p[1]! < 1)) return "params.form.p: must be [low, high], 0 < low < high < 1";
  const list = f.inputs;
  if (!Array.isArray(list) || !LISTS.some((names) => names.length === list.length && names.every((n, i) => (list[i] as { name?: unknown } | null)?.name === n))) {
    return `params.form.inputs: must be the inputs ${INPUTS.join(", ")}, in that order`;
  }
  for (const [i, c] of (list as Record<string, unknown>[]).entries()) {
    const at = `params.form.inputs[${i}]`;
    if (typeof c !== "object" || c === null || Array.isArray(c)) return `${at}: not an object`;
    const k = keys(c);
    if (k !== "mean,median,name,sd,weight" && k !== "mean,median,missing,name,sd,weight") return `${at}: must be {name, median, mean, sd, weight} with an optional missing, and nothing else`;
    for (const n of ["median", "mean", "sd", "weight", ...("missing" in c ? ["missing"] : [])]) if (!finite(c[n])) return `${at}.${n}: must be a number`;
    if ((c.sd as number) <= 0) return `${at}.sd: must be above 0`;
  }
  return null;
}

/** p from one station's inputs (inputsOf), null where missing, in the form's order. */
export function formP(form: Form, values: (number | null)[]): number {
  let z = 0;
  form.inputs.forEach((c, j) => {
    const v = values[j] ?? null;
    if (c.missing !== undefined) z += (v === null ? 1 : 0) * c.missing;
    const s = ((v ?? c.median) - c.mean) / c.sd;
    z += Math.min(form.clip, Math.max(-form.clip, s)) * c.weight;
  });
  const p = 1 / (1 + Math.exp(-(z + form.intercept)));
  const scale = 10 ** form.digits;
  return Math.round(Math.min(form.p[1], Math.max(form.p[0], p)) * scale) / scale;
}

/**
 * Why a request gets no p from a form, or null when it may: the spot window not ready (decision
 * 154: cold, short, stale, busy, or the bridge did not answer in time), or, where the form's
 * `needsHistory` says so (decision 226 (c)), the history not ready. A station without h gets none
 * either ("no h").
 */
export function noScore(kept: KeptInputs | undefined, needsHistory: boolean): string | null {
  if (!kept) return "window: failed";
  if (kept.window !== "ready") return `window: ${kept.window}`;
  if (needsHistory && kept.history !== "ready") return `history: ${kept.history}`;
  return null;
}
