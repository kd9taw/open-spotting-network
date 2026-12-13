// The bridge report of 2026-12-06: a failed hearsYou call was turned into no scores with a
// 200 and left no trace. The reply stays as it was; the error now reaches the logs.

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Outcomes } = await import("../src/outcomes");
const { default: worker } = await import("../src/index");

let hearsYou: () => Promise<unknown[]>;
let env: Env;

beforeEach(() => {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const ctx = { storage: { sql, getAlarm: async () => null, setAlarm: async () => {} }, blockConcurrencyWhile: (f: () => Promise<void>) => f() };
  const outcomes = new Outcomes(ctx as never, {} as never);
  env = { OUTCOMES: { getByName: () => outcomes }, BRIDGE: { getByName: () => ({ hearsYou: () => hearsYou() }) } } as unknown as Env;
});

afterEach(() => vi.restoreAllMocks());

const ask = async () => {
  const r = await worker.fetch(
    new Request("https://api.example/v0/score", {
      method: "POST",
      headers: { "cf-connecting-ip": "203.0.113.7" },
      body: JSON.stringify({ v: 1, call: "Q0TEST", grid: "EN52", band: "20m", mode: "FT8", targets: ["Q1DX", "Q2DX"], keep: false }),
    }),
    env,
  );
  return { status: r.status, body: (await r.json()) as { asOf: number } };
};

describe("a failed hearsYou call", () => {
  it("answers as an empty estimate list does, and logs the error without the request's details", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    // Both answers carry asOf in whole seconds: hold the clock so they cannot straddle a second.
    vi.spyOn(Date, "now").mockReturnValue(1_796_587_396_500);
    hearsYou = async () => [];
    const empty = await ask();
    expect(empty.body.asOf).toBe(1_796_587_396);
    expect(logged).not.toHaveBeenCalled();

    hearsYou = async () => { throw new Error("Durable Object reset because its code was updated."); };
    const failed = await ask();
    expect(failed).toEqual(empty);
    expect(failed.status).toBe(200);

    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith("score: hearsYou failed:", "Durable Object reset because its code was updated.");
    const text = JSON.stringify(logged.mock.calls);
    for (const detail of ["Q0TEST", "Q1DX", "Q2DX", "EN52", "203.0.113.7"]) expect(text).not.toContain(detail);
  });
});
