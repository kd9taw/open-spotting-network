// From evidence to a chance: a logistic curve, fitted to things that did or did not
// happen. The band model gives a predicted SNR and how open a path has been; this turns
// those into "how likely is a decode", and later, with outcomes, "how likely a contact".

/** The chance the curve `weights` gives for evidence `x`. The first weight stands alone. */
export function chance(weights: number[], x: number[]): number {
  let z = weights[0] ?? 0;
  for (let i = 0; i < x.length; i++) z += (weights[i + 1] ?? 0) * x[i]!;
  return 1 / (1 + Math.exp(-z));
}

/**
 * The curve that best fits `outcomes` (1 or 0) given `rows` of evidence, by Newton's
 * method. `ridge` pulls the weights gently towards zero, which keeps them finite when
 * one outcome never occurs.
 */
export function fitLogistic(rows: number[][], outcomes: ArrayLike<number>, ridge = 1e-3, steps = 25): number[] {
  const d = (rows[0]?.length ?? 0) + 1;
  const w = new Array<number>(d).fill(0);
  for (let step = 0; step < steps; step++) {
    const grad = new Array<number>(d).fill(0);
    const hess = Array.from({ length: d }, () => new Array<number>(d).fill(0));
    for (let k = 0; k < rows.length; k++) {
      const x = [1, ...rows[k]!];
      const p = chance(w, rows[k]!);
      const e = outcomes[k]! - p, v = p * (1 - p);
      for (let i = 0; i < d; i++) {
        grad[i]! += e * x[i]!;
        for (let j = 0; j <= i; j++) hess[i]![j]! += v * x[i]! * x[j]!;
      }
    }
    for (let i = 0; i < d; i++) {
      grad[i]! -= ridge * w[i]!;
      hess[i]![i]! += ridge;
      for (let j = 0; j < i; j++) hess[j]![i] = hess[i]![j]!;
    }
    const move = solve(hess, grad);
    let size = 0;
    for (let i = 0; i < d; i++) {
      w[i]! += move[i]!;
      size += Math.abs(move[i]!);
    }
    if (size < 1e-9) break;
  }
  return w;
}

/** Solves a small symmetric system by elimination. */
function solve(a: number[][], b: number[]): number[] {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i]!]);
  for (let c = 0; c < n; c++) {
    let best = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r]![c]!) > Math.abs(m[best]![c]!)) best = r;
    [m[c], m[best]] = [m[best]!, m[c]!];
    for (let r = c + 1; r < n; r++) {
      const f = m[r]![c]! / m[c]![c]!;
      for (let k = c; k <= n; k++) m[r]![k]! -= f * m[c]![k]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let sum = m[r]![n]!;
    for (let k = r + 1; k < n; k++) sum -= m[r]![k]! * x[k]!;
    x[r] = sum / m[r]![r]!;
  }
  return x;
}
