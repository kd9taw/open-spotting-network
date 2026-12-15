// GET /v0/reach's trees are some 7.5 MB of heap once parsed. The Worker's module is loaded by
// every isolate, the cron's and each Durable Object's included, so the trees must be loaded on
// the first /v0/reach request that needs them, and then kept, never at load.
import { beforeAll, expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => [] as string[]);
vi.mock("../src/reach-model.json", async (original) => (loaded.push("field"), original()));
vi.mock("../src/reach-offset-model.json", async (original) => (loaded.push("offset"), original()));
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
const capture = { captureList: async () => [], captureGet: async () => null };
const env = { ARCHIVE: bucket, CARDS: bucket, BRIDGE: { getByName: () => capture } } as unknown as Env;
const ask = (query: string) => worker.fetch(new Request(`https://api.openspotting.org/v0/reach${query}`), env);

let worker: typeof import("../src/index").default;
beforeAll(async () => {
  (globalThis as { caches?: unknown }).caches = { default: { match: async () => undefined, put: async () => {} } };
  worker = (await import("../src/index")).default;
});

it("loads no trees at load or in the cron, then once, on the first /v0/reach request that needs them", async () => {
  expect(loaded).toEqual([]);
  await worker.scheduled({ scheduledTime: END + 1_000 } as ScheduledController, env);
  expect(held.has("reach/now.json")).toBe(true);
  expect(loaded).toEqual([]);
  vi.useFakeTimers({ now: END + 60_000, toFake: ["Date"] });
  try {
    expect((await ask("?square=EN52&band=2m")).status).toBe(400);
    expect(loaded).toEqual([]);
    expect((await ask("?square=EN52&band=20m")).status).toBe(200);
    expect(loaded.sort()).toEqual(["field", "offset"]);
    expect((await ask("?square=FN20&band=40m&offset=3")).status).toBe(200);
    expect(loaded).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});
