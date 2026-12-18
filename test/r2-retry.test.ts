// R2 sometimes refuses a write with "We encountered an internal error. Please try again. (10001)"
// (seen live 2026-12-18). Such a put is made once more, a second later; any other error is not.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { putOnceMore, R2_RETRY_MS } = await import("../src/r2-retry");
const worker = (await import("../src/index")).default;
const INTERNAL = "put: We encountered an internal error. Please try again. (10001)";

afterEach(() => void vi.useRealTimers());

describe("putOnceMore", () => {
  it("waits about a second", () => expect(R2_RETRY_MS).toBe(1_000));

  it("puts again once after a 10001 and gives the second result", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    let n = 0;
    const got = putOnceMore(async () => (++n === 1 ? Promise.reject(new Error(INTERNAL)) : "ok"));
    await vi.advanceTimersByTimeAsync(R2_RETRY_MS - 1);
    expect(n).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(got).resolves.toBe("ok");
    expect(n).toBe(2);
  });

  it("gives the second error when the retry fails too, and tries no third time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    let n = 0;
    const got = putOnceMore(async () => Promise.reject(new Error(`put: internal error #${++n} (10001)`)));
    const seen = expect(got).rejects.toThrow("#2 (10001)");
    await vi.advanceTimersByTimeAsync(R2_RETRY_MS);
    await seen;
    expect(n).toBe(2);
  });

  it("one retry in all when a put already retried is wrapped again (a retrying bucket handed to keepIssued)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    let n = 0;
    const inner = () => putOnceMore(async () => Promise.reject(new Error(`put: internal error #${++n} (10001)`)));
    const got = putOnceMore(inner);
    const seen = expect(got).rejects.toThrow("#2 (10001)");
    await vi.advanceTimersByTimeAsync(4 * R2_RETRY_MS);
    await seen;
    expect(n).toBe(2);
  });

  it("does not retry any other error", async () => {
    for (const e of [new Error("put: Unauthorized (10002)"), new Error("put: too large (100100)"), new Error("bucket down"), "10001"]) {
      let n = 0;
      await expect(putOnceMore(async () => (n++, Promise.reject(e)))).rejects.toBe(e);
      expect(n).toBe(1);
    }
  });
});

describe("the */15 band job", () => {
  it("survives one 10001 on every put it makes: each is made again and the run ends without an exception", async () => {
    const held = new Map<string, string>();
    const refused = new Set<string>();
    const tries: string[] = [];
    const bucket = {
      async get(key: string) {
        const v = held.get(key);
        return v === undefined ? null : { json: async () => JSON.parse(v), text: async () => v, arrayBuffer: async () => new TextEncoder().encode(v).buffer };
      },
      async put(key: string, value: string | Uint8Array) {
        tries.push(key);
        if (!refused.has(key)) {
          refused.add(key);
          throw new Error(INTERNAL);
        }
        held.set(key, typeof value === "string" ? value : "(bytes)");
      },
      async delete(key: string) { held.delete(key); },
    };
    const capture = { captureList: async () => [], captureGet: async () => null };
    const env = { ARCHIVE: bucket, CARDS: bucket, BRIDGE: { getByName: () => capture } } as unknown as Env;
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    let done = false;
    const ended = worker
      .scheduled({ scheduledTime: Date.UTC(2026, 11, 10, 12, 0, 1), cron: "*/15 * * * *" } as ScheduledController, env)
      .then(() => "ok", (e: unknown) => e)
      .finally(() => void (done = true));
    while (!done) await vi.advanceTimersByTimeAsync(R2_RETRY_MS);
    expect(await ended).toBe("ok");
    expect(held.has("bands/now.json")).toBe(true);
    // Every key the run wrote was refused once and taken on the second try.
    for (const k of refused) expect(tries.filter((t) => t === k)).toHaveLength(2);
  });
});
