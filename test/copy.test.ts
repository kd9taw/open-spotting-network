// The owner's second copy of the decode files and the kept forecasts (decision 203): the routes
// of src/copy.ts, and tools/fetch-capture.mjs's copy run against them. The Heard object runs
// here on node:sqlite in place of its Durable Object storage.
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Heard, heardHistoryRoute } = await import("../src/heard-object");
const { default: worker } = await import("../src/index");
const { PUBLIC } = await import("../src/intake");
// @ts-expect-error: a plain Node script, without types; its use here is typed by the cast.
const { copyBucket } = (await import("../tools/fetch-capture.mjs")) as { copyBucket(get: (path: string) => Promise<Response>, dir: string): Promise<{ fetched: number; bytes: number; deleted: number }> };

const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const NOW = Date.UTC(2026, 11, 20, 10, 0, 30);
const TOKEN = "owner-token";
const KEY_A = "a".repeat(24) + "0123456789abcdef0123456789abcdef";
const DAY_S = Date.UTC(2022, 2, 1) / 1000;
const hist = (call = "Q0TEST", slots = 1) => ({
  v: 1, kind: "heard", call, me: "EN52", app: "OSN Companion 0.4.0", src: "WSJT-X", band: "20m", dial: 14_074_000, mode: "FT8", hist: true,
  slots: Array.from({ length: slots }, (_, i) => ({ t: DAY_S + 3600 + 15 * i, dec: [{ df: 1234, snr: -12, dt: 0.3, msg: "CQ Q0ABC EN52" }] })),
});

/** R2 as the Worker sees it: list by prefix from startAfter, in pages of `page`, with etags. */
function fakeR2(page = 1000) {
  const held = new Map<string, Uint8Array>();
  let n = 0;
  const etags = new Map<string, string>();
  return {
    held,
    async put(key: string, value: Uint8Array | string) {
      held.set(key, typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value));
      etags.set(key, `e${++n}`);
    },
    async get(key: string) {
      const v = held.get(key);
      return v ? { body: new Blob([v]).stream() } : null;
    },
    async delete(keys: string | string[]) { for (const k of [keys].flat()) held.delete(k); },
    async list(o: { prefix: string; limit: number; startAfter?: string }) {
      const keys = [...held.keys()].filter((k) => k.startsWith(o.prefix) && (!o.startAfter || k > o.startAfter)).sort();
      const take = keys.slice(0, Math.min(o.limit, page));
      return { objects: take.map((key) => ({ key, size: held.get(key)!.length, etag: etags.get(key)! })), truncated: keys.length > take.length };
    },
  };
}

let bucket: ReturnType<typeof fakeR2>;
let history: InstanceType<typeof Heard>;
let env: Record<string, unknown>;
const ctxOver = (db: DatabaseSync) => ({
  storage: {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const rows = db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
        return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
      },
    },
    transactionSync: <T>(f: () => T) => f(),
    getAlarm: async () => null,
    setAlarm: async () => {},
  },
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  bucket = fakeR2(2);
  env = { HEARD_ON: "on", ARCHIVE: bucket, QUERY_TOKEN: TOKEN, BRIDGE: { getByName: () => ({}) } };
  history = new Heard(ctxOver(new DatabaseSync(":memory:")) as never, env as never);
  env.HEARD = { getByName: (name: string) => (name === "history" ? history : { decodeCounts: () => ({ counts: [], parts: [] }) }) };
});
afterEach(() => vi.useRealTimers());

const get = (path: string, auth = `Bearer ${TOKEN}`) => worker.fetch(new Request(`https://api.openspotting.org${path}`, { headers: { authorization: auth } }), env as unknown as Env);
const list = async (prefix: string, after = "") => (await (await get(`/capture/objects?prefix=${encodeURIComponent(prefix)}${after ? `&after=${encodeURIComponent(after)}` : ""}`)).json()) as { objects: { key: string; size: number; version: string }[]; more: boolean };
const storePart = async (call = "Q0TEST", slots = 1) => {
  const r = await heardHistoryRoute(new Request("https://api.example/v0/heard/history", { method: "POST", body: gzipSync(JSON.stringify(hist(call, slots)) + "\n"), headers: { "cf-connecting-ip": "192.0.2.1", "osn-install-key": KEY_A } }), env as never);
  expect(r.status).toBe(200);
};
const historyKeys = () => [...bucket.held.keys()].filter((k) => k.startsWith("heard/v1/history/")).sort();

describe("the owner's copy routes", () => {
  it("the token alone opens them, with no CORS header, and neither is public", async () => {
    await bucket.put("heard/v1/live/2026-12-20/1-1.gz", "x");
    for (const path of ["/capture/objects?prefix=heard/v1/live/", "/capture/object?key=heard/v1/live/2026-12-20/1-1.gz"]) {
      expect((await get(path, "")).status).toBe(401);
      expect((await get(path, "Bearer nope")).status).toBe(401);
      const r = await get(path);
      expect(r.status).toBe(200);
      expect(r.headers.get("access-control-allow-origin")).toBeNull();
    }
    expect(Object.keys(PUBLIC).some((p) => p.startsWith("/capture"))).toBe(false);
  });

  it("lists and gives only the decode files and the kept forecasts: nothing else in the bucket", async () => {
    for (const k of ["bands/now.json", "capture/2026-12-20/1.gz", "removals/v1/cards-withheld.json", "dxcc/state.json"]) await bucket.put(k, "{}");
    for (const prefix of ["", "bands/", "capture/", "heard/", "heard/v1/", "issued/", "removals/v1/"]) {
      expect((await get(`/capture/objects?prefix=${prefix}`)).status, prefix).toBe(400);
    }
    for (const key of ["bands/now.json", "capture/2026-12-20/1.gz", "removals/v1/cards-withheld.json", "", "heard/v1/other/x"]) {
      expect((await get(`/capture/object?key=${encodeURIComponent(key)}`)).status, key).toBe(400);
    }
  });

  it("lists live files and kept forecasts from the bucket, by key, a page at a time, with their version", async () => {
    for (const k of ["heard/v1/live/2026-12-20/3-3.gz", "heard/v1/live/2026-12-20/1-1.gz", "heard/v1/live/2026-12-21/2-2.gz", "issued/v1/bands/2026-12-20/1.json.gz"]) await bucket.put(k, k);
    const first = await list("heard/v1/live/");
    expect(first.objects.map((o) => o.key)).toEqual(["heard/v1/live/2026-12-20/1-1.gz", "heard/v1/live/2026-12-20/3-3.gz"]);
    expect(first.more).toBe(true);
    expect(first.objects[0]).toEqual({ key: "heard/v1/live/2026-12-20/1-1.gz", size: "heard/v1/live/2026-12-20/1-1.gz".length, version: "e2" });
    const second = await list("heard/v1/live/", first.objects.at(-1)!.key);
    expect(second).toEqual({ objects: [{ key: "heard/v1/live/2026-12-21/2-2.gz", size: 31, version: "e3" }], more: false });
    expect((await list("issued/v1/")).objects.map((o) => o.key)).toEqual(["issued/v1/bands/2026-12-20/1.json.gz"]);
    const r = await get("/capture/object?key=heard/v1/live/2026-12-20/3-3.gz");
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(bucket.held.get("heard/v1/live/2026-12-20/3-3.gz"));
    expect((await get("/capture/object?key=heard/v1/live/none.gz")).status).toBe(404);
  });

  it("lists history parts from the object's record: a part set aside by a removal is neither listed nor given", async () => {
    await storePart("Q0TEST");
    await storePart("Q0ABC");
    const keys = historyKeys();
    const listed = await list("heard/v1/history/");
    expect(listed.objects.map((o) => o.key)).toEqual(keys);
    expect(listed.objects.every((o) => /^[0-9a-f]{64}$/.test(o.version) && o.size === bucket.held.get(o.key)!.length)).toBe(true);
    await history.setHistoryAside("Q0TEST");
    const gone = keys.find((k) => k.includes("/Q0TEST/"))!;
    expect((await list("heard/v1/history/")).objects.map((o) => o.key)).toEqual(keys.filter((k) => k !== gone));
    expect(bucket.held.has(gone)).toBe(true);
    expect((await get(`/capture/object?key=${encodeURIComponent(gone)}`)).status).toBe(404);
  });
});

describe("tools/fetch-capture.mjs keeps a second copy", () => {
  const pull = (dir: string) => copyBucket((path) => get(path), dir);
  const local = (dir: string, key: string) => (existsSync(join(dir, key)) ? new Uint8Array(readFileSync(join(dir, key))) : null);

  it("copies every decode file and kept forecast, byte for byte, and only what is new on the next run", async () => {
    for (let i = 0; i < 5; i++) await bucket.put(`heard/v1/live/2026-12-20/${i}-${i}.gz`, gzipSync(`line ${i}`));
    await bucket.put("issued/v1/bands/2026-12-20/1.json.gz", gzipSync("{}"));
    await bucket.put("bands/now.json", "{}");
    await storePart();
    const dir = mkdtempSync(join(tmpdir(), "copy-"));
    expect((await pull(dir)).fetched).toBe(7);
    for (const key of [...bucket.held.keys()].filter((k) => k.startsWith("heard/") || k.startsWith("issued/"))) expect(local(dir, key), key).toEqual(bucket.held.get(key));
    expect(local(dir, "bands/now.json")).toBeNull();
    await bucket.put("heard/v1/live/2026-12-20/9-9.gz", gzipSync("line 9"));
    expect(await pull(dir)).toMatchObject({ fetched: 1, deleted: 0 });
  });

  it("follows a removal and a longer part replacing one; never deletes a live file or a forecast the bucket lost", async () => {
    await bucket.put("heard/v1/live/2026-12-20/1-1.gz", gzipSync("line"));
    await bucket.put("issued/v1/reach/2026-12-20/1.json.gz", gzipSync("{}"));
    await storePart("Q0TEST");
    await storePart("Q0ABC");
    const dir = mkdtempSync(join(tmpdir(), "copy-"));
    await pull(dir);
    const [abc, test] = historyKeys();
    // A longer day replaces Q0ABC's part under the same key; a removal sets Q0TEST's aside.
    await storePart("Q0ABC", 3);
    await history.setHistoryAside("Q0TEST");
    // A bucket accident: the live file and the forecast are gone from the bucket.
    bucket.held.delete("heard/v1/live/2026-12-20/1-1.gz");
    bucket.held.delete("issued/v1/reach/2026-12-20/1.json.gz");
    expect(await pull(dir)).toMatchObject({ fetched: 1, deleted: 1 });
    expect(local(dir, abc!)).toEqual(bucket.held.get(abc!));
    expect(local(dir, test!)).toBeNull();
    expect(local(dir, "heard/v1/live/2026-12-20/1-1.gz")).not.toBeNull();
    expect(local(dir, "issued/v1/reach/2026-12-20/1.json.gz")).not.toBeNull();
  });
});
