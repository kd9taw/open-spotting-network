// A reach model that cannot be used (its features are not the code's, or it fails to load) must
// not take the Worker down for the request: GET /v0/reach answers 503, not kept anywhere, with
// the usual JSON shape and CORS, logs why, and tries the models again on the next request.
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { WHY } from "../src/reach";

const broken = vi.hoisted(() => ({ on: true }));
vi.mock("../src/reach-model.json", async (original) => {
  const real = ((await original()) as { default: { features: string[] } }).default;
  return { default: { ...real, get features() { return broken.on ? ["not", "these"] : real.features; } } };
});
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const END = Date.UTC(2026, 11, 10, 12, 0);
const held = new Map<string, string>();
const bucket = {
  async get(key: string) {
    const v = held.get(key);
    return v === undefined ? null : { json: async () => JSON.parse(v), text: async () => v, arrayBuffer: async () => new TextEncoder().encode(v).buffer };
  },
  async put(key: string, value: string) { held.set(key, value); },
  async delete(key: string) { held.delete(key); },
};
const kept: string[] = [];
const capture = { captureList: async () => [], captureGet: async () => null };
const env = { ARCHIVE: bucket, CARDS: bucket, BRIDGE: { getByName: () => capture } } as unknown as Env;
const ask = () => worker.fetch(new Request("https://api.openspotting.org/v0/reach?square=EN52&band=20m"), env);

let worker: typeof import("../src/index").default;
beforeAll(async () => {
  (globalThis as { caches?: unknown }).caches = { default: { match: async () => undefined, put: async (k: Request) => void kept.push(k.url) } };
  worker = (await import("../src/index")).default;
  await worker.scheduled({ scheduledTime: END + 1_000, cron: "*/15 * * * *" } as ScheduledController, env);
  vi.useFakeTimers({ now: END + 60_000, toFake: ["Date"] });
});
afterAll(() => void vi.useRealTimers());

it("answers 503, kept nowhere, when the models cannot be used, and loads them again on the next request", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (let i = 0; i < 2; i++) {
      const r = await ask();
      expect(r.status).toBe(503);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.headers.get("access-control-allow-origin")).toBe("*");
      expect(await r.json()).toEqual({ why: WHY.models, asOf: END / 1000 });
    }
    expect(logged).toHaveBeenCalledTimes(2);
    expect(kept).toEqual([]);
  } finally {
    logged.mockRestore();
  }
  broken.on = false;
  const r = await ask();
  expect(r.status).toBe(200);
  expect(kept).toHaveLength(1);
});
