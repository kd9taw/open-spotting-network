// Decision 149: the Outcomes object's two legs of a score request get timing lines like the
// bridge's (src/timing.ts), joined to the Worker's line by the same id, for every request.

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

let env: Env;
let lines: Record<string, unknown>[];

beforeEach(() => {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const ctx = { storage: { sql, sync: async () => {}, getAlarm: async () => null, setAlarm: async () => {} }, blockConcurrencyWhile: (f: () => Promise<void>) => f() };
  const outcomes = new Outcomes(ctx as never, {} as never);
  env = { OUTCOMES: { getByName: () => outcomes }, BRIDGE: { getByName: () => ({ hearsYou: async (q: { targets: string[] }) => q.targets.map(() => null) }) } } as unknown as Env;
  lines = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(line as Record<string, unknown>));
});

afterEach(() => vi.restoreAllMocks());

const ask = (body: unknown) =>
  worker.fetch(new Request("https://api.example/v0/score", { method: "POST", headers: { "cf-connecting-ip": "203.0.113.7" }, body: JSON.stringify(body) }), env);

/** Lets the lines that wait for storage's confirmation be written. */
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("timing lines for the Outcomes object", () => {
  it("logs each leg of a score request once, joined to the Worker's line by its id, with no callsign, locator or address", async () => {
    const r = await ask({ v: 1, call: "Q0TEST", grid: "EN52", band: "20m", mode: "FT8", targets: ["Q1DX", "Q2DX"], keep: true });
    expect(r.status).toBe(200);
    await settle();
    const of = (msg: string) => lines.filter((l) => l.msg === msg);
    const [admit] = of("admitScore-timing"), [answer] = of("answerScore-timing"), [worker] = of("hearsYou-timing");
    expect(of("admitScore-timing")).toHaveLength(1);
    expect(of("answerScore-timing")).toHaveLength(1);
    expect(admit).toMatchObject({ side: "outcomes", band: "20m", mode: "FT8", targets: 2, admitted: true });
    expect(answer).toMatchObject({ side: "outcomes", band: "20m", mode: "FT8", targets: 2 });
    for (const l of [admit, answer]) {
      expect(typeof l!.queueMs).toBe("number");
      expect(typeof l!.gateMs).toBe("number");
    }
    expect(worker).toMatchObject({ side: "worker", ok: true });
    for (const k of ["totalMs", "admitMs", "answerMs"]) expect(typeof worker![k]).toBe("number");
    expect(admit!.id).toMatch(/^[0-9a-f]{8}$/);
    expect(answer!.id).toBe(admit!.id);
    expect(worker!.id).toBe(admit!.id);
    const text = JSON.stringify(lines);
    for (const detail of ["Q0TEST", "Q1DX", "Q2DX", "EN52", "203.0.113.7"]) expect(text).not.toContain(detail);
  });

  it("logs a refused request's admission too", async () => {
    const r = await ask({ v: 1, call: "Q0TEST", grid: "nowhere", band: "20m", mode: "FT8", targets: [], keep: false });
    expect(r.status).toBe(400);
    await settle();
    expect(lines.filter((l) => l.msg === "admitScore-timing")).toEqual([expect.objectContaining({ side: "outcomes", admitted: false })]);
    expect(lines.filter((l) => l.msg === "answerScore-timing")).toEqual([]);
    expect(JSON.stringify(lines)).not.toContain("Q0TEST");
  });
});
