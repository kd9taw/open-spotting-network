import { describe, expect, it } from "vitest";
import { chance, fitLogistic } from "../src/workability";

// A small seeded generator, so the made-up data is the same every run.
function seeded(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

describe("the curve from evidence to a chance", () => {
  it("recovers the curve that made the data", () => {
    const rand = seeded(1);
    const truth = [-2, 1.5, -0.7];
    const rows: number[][] = [], outcomes: number[] = [];
    for (let i = 0; i < 20_000; i++) {
      const x = [rand() * 4 - 2, rand() * 4 - 2];
      rows.push(x);
      outcomes.push(rand() < chance(truth, x) ? 1 : 0);
    }
    const found = fitLogistic(rows, outcomes);
    truth.forEach((w, i) => expect(found[i]).toBeCloseTo(w, 0));
    // What it says matches how often the thing happened.
    const high = rows.map((x, i) => [chance(found, x), outcomes[i]!]).filter(([p]) => p! > 0.6 && p! < 0.8);
    const happened = high.filter(([, y]) => y === 1).length / high.length;
    expect(happened).toBeGreaterThan(0.62);
    expect(happened).toBeLessThan(0.78);
  });

  it("gives the plain rate when the evidence says nothing", () => {
    const rand = seeded(2);
    const rows = Array.from({ length: 5000 }, () => [rand()]);
    const outcomes = rows.map(() => (rand() < 0.1 ? 1 : 0));
    const found = fitLogistic(rows, outcomes);
    expect(chance(found, [0.5])).toBeCloseTo(0.1, 1);
  });

  it("stays finite when one side never happens, or there is no data", () => {
    const never = fitLogistic([[1], [2], [3]], [0, 0, 0]);
    expect(chance(never, [2])).toBeLessThan(0.2);
    expect(Number.isFinite(never[0]!)).toBe(true);
    expect(chance(fitLogistic([], []), [])).toBeCloseTo(0.5);
  });
});
