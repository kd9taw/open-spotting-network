// The DXCC trees (src/dxcc-model.json) are read only by the DXCC cron step. The Worker's module is
// loaded by every isolate, the bands cron's and each Durable Object's included, so the model is
// imported inside that step, never at load, and never by a request (GET /v0/dxcc/next reads
// stored figures only) or by the bands cron.
import { beforeAll, expect, it, vi } from "vitest";
import { WITHHELD_KEY } from "../src/card-shape";
import { DXCC_CRON } from "../src/dxcc-next";

const loaded = vi.hoisted(() => [] as string[]);
vi.mock("../src/dxcc-model.json", async (original) => (loaded.push("dxcc"), original()));
vi.mock("../src/reach-model.json", async (original) => (loaded.push("reach field"), original()));
vi.mock("../src/reach-offset-model.json", async (original) => (loaded.push("reach offset"), original()));
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const END = Date.UTC(2026, 11, 10, 12, 0);
const held = new Map<string, string>([[WITHHELD_KEY, JSON.stringify({ v: 1, at: 0, calls: [] })]]);
const bucket = {
  async get(key: string) {
    const v = held.get(key);
    return v === undefined ? null : { json: async () => JSON.parse(v), text: async () => v, arrayBuffer: async () => new TextEncoder().encode(v).buffer };
  },
  async put(key: string, value: string) { held.set(key, value); },
  async delete(key: string | string[]) { for (const k of [key].flat()) held.delete(k); },
  async list(o: { prefix?: string } = {}) {
    return { objects: [...held.keys()].filter((k) => k.startsWith(o.prefix ?? "")).sort().map((key) => ({ key })), truncated: false };
  },
};
const capture = { captureList: async () => [], captureGet: async () => null };
const env = { ARCHIVE: bucket, CARDS: bucket, BRIDGE: { getByName: () => capture } } as unknown as Env;
const ask = (path: string) => worker.fetch(new Request(`https://api.openspotting.org${path}`), env);

let worker: typeof import("../src/index").default;
beforeAll(async () => {
  (globalThis as { caches?: unknown }).caches = { default: { match: async () => undefined, put: async () => {} } };
  worker = (await import("../src/index")).default;
});

it("loads the DXCC model in the DXCC cron step only: not at load, in the bands cron, or for any request", async () => {
  expect(loaded).toEqual([]);
  await worker.scheduled({ scheduledTime: END + 1_000, cron: "*/15 * * * *" } as ScheduledController, env);
  expect(held.has("bands/now.json")).toBe(true);
  expect(loaded).toEqual([]);
  vi.useFakeTimers({ now: END + 60_000, toFake: ["Date"] });
  try {
    expect((await ask("/v0/dxcc/next?field=EN")).status).toBe(503);
    expect(loaded).toEqual([]);
    expect((await ask("/v0/reach?square=EN52&band=20m")).status).toBe(200);
    expect(loaded.sort()).toEqual(["reach field", "reach offset"]);
  } finally {
    vi.useRealTimers();
  }
  await worker.scheduled({ scheduledTime: END + 7 * 60_000, cron: DXCC_CRON } as ScheduledController, env);
  expect(held.has("dxcc/state.json")).toBe(true);
  expect(loaded.sort()).toEqual(["dxcc", "reach field", "reach offset"]);
});
