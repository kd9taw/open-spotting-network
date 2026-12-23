// R2 sometimes refuses a write with "We encountered an internal error. Please try again. (10001)"
// (seen live 2026-12-18). Such a put is made once more, a second later; any other error is not.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { attempt, putEach, putOnceMore, putThrice, PUTS_GIVEN_UP, R2_RETRY_MS, R2_WAITS_MS } = await import("../src/r2-retry");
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

  it("does not retry any other error", async () => {
    for (const e of [new Error("put: Unauthorized (10002)"), new Error("put: too large (100100)"), new Error("bucket down"), "10001"]) {
      let n = 0;
      await expect(putOnceMore(async () => (n++, Promise.reject(e)))).rejects.toBe(e);
      expect(n).toBe(1);
    }
  });
});

describe("putThrice", () => {
  it("puts again after one second and after four more, then gives the last error; any other error at once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    let n = 0;
    const got = putThrice(async () => Promise.reject(new Error(`put: internal error #${++n} (10001)`)));
    const seen = expect(got).rejects.toThrow("#3 (10001)");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(n).toBe(2);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(n).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    await seen;
    expect(n).toBe(3);
    await expect(putThrice(async () => (n++, Promise.reject(new Error("bucket down"))))).rejects.toThrow("bucket down");
    expect(n).toBe(4);
  });
});

describe("attempt", () => {
  it("says whether the work was done, and logs a failure without throwing it", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await attempt("storing x", Promise.resolve())).toBe(true);
    expect(await attempt("storing x", Promise.reject(new Error("bucket down")))).toBe(false);
    expect(logged.mock.calls).toEqual([["storing x failed, and the run goes on:", "bucket down"]]);
    logged.mockRestore();
  });
});

describe("putEach", () => {
  const keys = Array.from({ length: 100 }, (_, i) => `k${String(i).padStart(3, "0")}`);
  const through = async <T>(work: Promise<T>): Promise<T> => {
    for (const ms of R2_WAITS_MS) await vi.advanceTimersByTimeAsync(ms);
    return work;
  };
  it("tries every key, then only those refused, twice more; the waits are the run's, not each key's", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const tries: string[] = [];
    const got = await through(putEach(keys, async (k) => {
      tries.push(k);
      const n = tries.filter((t) => t === k).length;
      if (k === "k007" || (Number(k.slice(1)) % 3 === 0 && n < 2)) throw new Error(INTERNAL);
      if (k === "k050") throw new Error("put: too large (100100)");
    }));
    expect(got.failed).toEqual(["k007", "k050"]);
    expect(tries.length).toBe(100 + 35 + 1);
    expect(tries.filter((t) => t === "k050")).toHaveLength(1);
  });
  it("stops at PUTS_GIVEN_UP failures in a row, with no second pass, and names every key not stored", async () => {
    let n = 0;
    const got = await putEach(keys, async () => { if (++n > 5) throw new Error(INTERNAL); });
    expect(n).toBe(5 + PUTS_GIVEN_UP);
    expect(got.failed).toEqual(keys.slice(5));
  });
  /** What `work` gives if it ends within `ms`; undefined when it does not. */
  const within = async <T>(ms: number, work: Promise<T>): Promise<T | undefined> => {
    let got: T | undefined;
    void work.then((x) => (got = x));
    await vi.advanceTimersByTimeAsync(ms);
    return got;
  };
  // A cron run is cut off at 15 minutes; its other work needs its share of them.
  const BOUND = 6 * 60_000;
  it("a put that never answers: it ends in time, naming that key and those after it, and says why", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stored: string[] = [];
    const got = await within(BOUND, putEach(keys, (k) => (k === "k005" ? new Promise(() => {}) : Promise.resolve(stored.push(k)))));
    expect(got?.failed).toEqual(keys.slice(5));
    expect(stored).toEqual(keys.slice(0, 5));
    expect((got?.error as Error).message).toContain("not all done in 300 s");
  });
  it("puts that take 29 s each, every third refused: it ends in time and names exactly the keys not stored", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stored: string[] = [];
    let n = 0;
    const got = await within(BOUND, putEach(keys, async (k) => {
      const refused = ++n % 3 === 0;
      await new Promise((r) => setTimeout(r, 29_000));
      if (refused) throw new Error(INTERNAL);
      stored.push(k);
    }));
    // Ten were answered in 290 s, three of them refused. The eleventh was cut off, and may still
    // land: named as not stored, it is only written again.
    expect(got?.failed).toEqual(keys.filter((_, i) => i >= 10 || i % 3 === 2));
  });
  it("leaves no timer behind when all is stored", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    expect(await putEach(keys, async () => {})).toEqual({ failed: [], error: undefined });
    expect(vi.getTimerCount()).toBe(0);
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
