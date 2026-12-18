// Forecasts kept as issued, and their daily fingerprint (decision 203, src/issued.ts). The
// copies each route keeps are tested beside the route (bands, reach, dxcc, dxcc-heard); here the
// keeping itself, the daily chain, and that tools/check-issued.mjs rebuilds it from the files.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const I = await import("../src/issued");
const { refuseFirstPuts, throughRetries } = await import("./r2-flaky");
const { GENESIS } = await import("../src/fingerprints");
const { default: worker } = await import("../src/index");
// @ts-expect-error: a plain Node script, without types; its use here is typed by the cast.
const { checkIssued } = (await import("../tools/check-issued.mjs")) as { checkIssued(root: string): { day: string; files: number; hash: string; ok: boolean; why: string[] }[] };

const DAY = 86_400_000;
const D1 = Date.UTC(2026, 11, 20);
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const hex = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** R2 as the Worker sees it: put with metadata, get, and list by prefix in pages of `page`. */
function fakeR2(page = 1000) {
  const held = new Map<string, { bytes: Uint8Array; meta?: Record<string, string> }>();
  const lists: string[] = [];
  return {
    held, lists,
    async put(key: string, value: Uint8Array | string, o?: { customMetadata?: Record<string, string> }) {
      held.set(key, { bytes: typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value), meta: o?.customMetadata });
    },
    async get(key: string) {
      const v = held.get(key);
      if (!v) return null;
      return { text: async () => new TextDecoder().decode(v.bytes), arrayBuffer: async () => v.bytes.slice().buffer };
    },
    async list(o: { prefix: string; cursor?: string; include?: string[] }) {
      lists.push(o.prefix);
      const keys = [...held.keys()].filter((k) => k.startsWith(o.prefix) && (!o.cursor || k > o.cursor)).sort();
      const objects = keys.slice(0, page).map((key) => ({ key, ...(o.include?.includes("customMetadata") ? { customMetadata: held.get(key)!.meta ?? {} } : {}) }));
      const truncated = keys.length > page;
      return { objects, truncated, ...(truncated ? { cursor: objects.at(-1)!.key } : {}) };
    },
  };
}
type R2 = ReturnType<typeof fakeR2>;
const text = (b: R2, key: string) => gunzipSync(b.held.get(key)!.bytes).toString("utf8");
/** The bucket written out as files, as tools/fetch-capture.mjs copies it. */
function toFolder(b: R2): string {
  const root = mkdtempSync(join(tmpdir(), "issued-"));
  for (const [key, v] of b.held) {
    mkdirSync(dirname(join(root, key)), { recursive: true });
    writeFileSync(join(root, key), v.bytes);
  }
  return root;
}
const record = (b: R2, d: string) => JSON.parse(new TextDecoder().decode(b.held.get(`issued/v1/days/${d}.json`)!.bytes)) as import("../src/issued").DayRecord;

let bucket: R2;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(D1 + 10 * 3_600_000);
  bucket = fakeR2();
});
afterEach(() => vi.useRealTimers());

describe("a forecast is kept exactly as served", () => {
  it("under its kind and the day it was written, gzipped, the SHA-256 of the text in its metadata", async () => {
    const served = '{"v":1,"asOf":1797760800,"cells":[[1,true,0.88,3,7]]}';
    await I.keepIssued(bucket, "bands", "1797760800", served);
    const key = `issued/v1/bands/${day(D1)}/1797760800.json.gz`;
    expect([...bucket.held.keys()]).toEqual([key]);
    expect(text(bucket, key)).toBe(served);
    expect(bucket.held.get(key)!.meta).toEqual({ sha256: await hex(served) });
  });

  it("DXCC next is one JSON-lines file", async () => {
    await I.keepIssued(bucket, "dxcc-next", "1797760800", "a\nb\n");
    expect([...bucket.held.keys()]).toEqual([`issued/v1/dxcc-next/${day(D1)}/1797760800.jsonl.gz`]);
  });

  it("a bucket that fails costs nothing: logged, never thrown", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(I.keepIssued({ put: async () => { throw new Error("bucket down"); } }, "reach", "1", "{}")).resolves.toBeUndefined();
      expect(errors).toHaveBeenCalledWith("issued: keeping reach 1 failed:", "bucket down");
    } finally {
      errors.mockRestore();
    }
  });

  it("R2's internal error (10001) once: the copy is put again a second later and kept", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    vi.setSystemTime(D1 + 10 * 3_600_000);
    const { tries } = refuseFirstPuts(bucket);
    await throughRetries(I.keepIssued(bucket, "bands", "1", '{"a":1}'));
    expect(tries).toEqual([`issued/v1/bands/${day(D1)}/1.json.gz`, `issued/v1/bands/${day(D1)}/1.json.gz`]);
    expect(text(bucket, `issued/v1/bands/${day(D1)}/1.json.gz`)).toBe('{"a":1}');
  });
});

describe("the daily fingerprint", () => {
  /** Two forecasts of each kind written on the day starting `d`. */
  async function writeDay(d: number, tag = "") {
    for (const [i, kind] of I.KINDS.entries()) {
      vi.setSystemTime(d + (i + 1) * 3_600_000);
      await I.keepIssued(bucket, kind, `${i}a`, `{"kind":"${kind}","n":1${tag}}`);
      await I.keepIssued(bucket, kind, `${i}b`, `{"kind":"${kind}","n":2${tag}}`);
    }
  }

  it("R2's internal error (10001) on every put once: each is put again, and the day is chained as with no error", async () => {
    await writeDay(D1);
    const clean = fakeR2();
    for (const [k, v] of bucket.held) clean.held.set(k, v);
    const want = await I.fingerprintIssued(D1 + DAY + 40 * 60_000, clean);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    vi.setSystemTime(D1 + 10 * 3_600_000);
    const { tries, refused } = refuseFirstPuts(bucket);
    expect(await throughRetries(I.fingerprintIssued(D1 + DAY + 40 * 60_000, bucket))).toEqual(want);
    expect([...refused].sort()).toEqual([...bucket.held.keys()].filter((k) => k.startsWith("issued/v1/days/") || k === "issued/v1/chain.json").sort());
    for (const k of refused) expect(tries.filter((t) => t === k)).toHaveLength(2);
    expect([...bucket.held.keys()].sort()).toEqual([...clean.held.keys()].sort());
  });

  it("with nothing chained, the day before the run: a manifest of every copy, by key, and the link from GENESIS", async () => {
    await writeDay(D1);
    await writeDay(D1 + DAY, ',"x":1');
    const done = await I.fingerprintIssued(D1 + 2 * DAY + 40 * 60_000, bucket);
    expect(done.map((r) => r.day)).toEqual([day(D1 + DAY)]);
    const read = (key: string) => new TextDecoder().decode(bucket.held.get(key)!.bytes);
    const part = read(`issued/v1/days/${day(D1 + DAY)}/000001.sha256`);
    const lines = part.split("\n").filter(Boolean);
    expect(lines).toHaveLength(8);
    expect(lines.map((l) => l.split("  ")[1])).toEqual([...lines.map((l) => l.split("  ")[1]!)].sort());
    // Each line is the text's hash and the key: the copies of the other day are not in it.
    for (const l of lines) {
      const [hash, key] = l.split("  ") as [string, string];
      expect(key.split("/")[3]).toBe(day(D1 + DAY));
      expect(hash).toBe(await hex(text(bucket, key)));
    }
    const manifest = read(`issued/v1/days/${day(D1 + DAY)}.sha256`);
    expect(manifest).toBe(`${await hex(part)}\n`);
    const r = record(bucket, day(D1 + DAY));
    expect(r).toEqual({ v: 1, day: day(D1 + DAY), files: 8, parts: 1, manifest: await hex(manifest), prev: GENESIS, hash: await hex(`${GENESIS}\n${day(D1 + DAY)}\n${await hex(manifest)}`) });
    expect(JSON.parse(new TextDecoder().decode(bucket.held.get("issued/v1/chain.json")!.bytes))).toEqual({ day: day(D1 + DAY), hash: r.hash });
  });

  it("catches up every day missed, an empty day included, each linked to the one before; a second run the same day changes nothing", async () => {
    await writeDay(D1);
    await I.fingerprintIssued(D1 + DAY + 40 * 60_000, bucket);
    await writeDay(D1 + DAY);
    await writeDay(D1 + 3 * DAY);
    const done = await I.fingerprintIssued(D1 + 4 * DAY + 40 * 60_000, bucket);
    expect(done.map((r) => [r.day, r.files])).toEqual([[day(D1 + DAY), 8], [day(D1 + 2 * DAY), 0], [day(D1 + 3 * DAY), 8]]);
    expect(done[0]!.prev).toBe(record(bucket, day(D1)).hash);
    expect(done[1]!.prev).toBe(done[0]!.hash);
    expect(done[1]!.manifest).toBe(await hex(""));
    expect(done[1]!.parts).toBe(0);
    expect(done[2]!.prev).toBe(done[1]!.hash);
    const before = new Map(bucket.held);
    expect(await I.fingerprintIssued(D1 + 4 * DAY + 50 * 60_000, bucket)).toEqual([]);
    expect(bucket.held).toEqual(before);
  });

  it(`chains at most ${I.DAYS_PER_RUN} days a run`, async () => {
    await I.fingerprintIssued(D1 + DAY, bucket);
    const done = await I.fingerprintIssued(D1 + 20 * DAY, bucket);
    expect(done).toHaveLength(I.DAYS_PER_RUN);
    expect(done[0]!.day).toBe(day(D1 + DAY));
  });

  it("reads every page of a long day, and hashes a copy kept without its hash", async () => {
    bucket = fakeR2(3);
    await writeDay(D1);
    const key = `issued/v1/reach/${day(D1)}/odd.jsonl.gz`;
    await I.keepIssued(bucket, "reach", "odd", '{"odd":1}');
    bucket.held.get(key)!.meta = undefined;
    const [r] = await I.fingerprintIssued(D1 + DAY + 40 * 60_000, bucket);
    expect(r!.files).toBe(9);
    const manifest = new TextDecoder().decode(bucket.held.get(`issued/v1/days/${day(D1)}/000001.sha256`)!.bytes);
    expect(manifest).toContain(`${await hex('{"odd":1}')}  ${key}\n`);
  });
});

describe("a day of a million copies", () => {
  it(`is chained page by page in parts of ${I.PART_LINES} lines, in bounded memory, to the hash worked out independently`, async () => {
    const N = 1_000_000, d = day(D1);
    const keyOf = (i: number) => `issued/v1/bands/${d}/${String(i).padStart(7, "0")}.json.gz`;
    const hashOf = (i: number) => (i % 16).toString(16).repeat(64);
    const puts: { key: string; size: number }[] = [];
    let chain: string | null = null, peak = 0;
    const base = (globalThis as { process?: { memoryUsage(): { heapUsed: number } } }).process!.memoryUsage().heapUsed;
    // A listing generated as it is read, 1,000 a page, as R2 gives it: nothing of it is held here.
    const large = {
      async put(key: string, value: Uint8Array | string) {
        puts.push({ key, size: value.length });
        if (key === "issued/v1/chain.json") chain = value as string;
      },
      async get(key: string) {
        return key === "issued/v1/chain.json" && chain ? { text: async () => chain!, arrayBuffer: async () => new ArrayBuffer(0) } : null;
      },
      async list(o: { prefix: string; cursor?: string }) {
        if (!o.prefix.startsWith("issued/v1/bands/")) return { objects: [], truncated: false };
        const from = Number(o.cursor ?? 0), to = Math.min(from + 1000, N);
        peak = Math.max(peak, (globalThis as { process?: { memoryUsage(): { heapUsed: number } } }).process!.memoryUsage().heapUsed - base);
        const objects = Array.from({ length: to - from }, (_, k) => ({ key: keyOf(from + k), customMetadata: { sha256: hashOf(from + k) } }));
        return { objects, truncated: to < N, cursor: String(to) };
      },
    };
    const [r] = await I.fingerprintIssued(D1 + DAY + 40 * 60_000, large);
    expect(r).toMatchObject({ day: d, files: N, parts: N / I.PART_LINES });
    expect(puts.filter((p) => p.key.startsWith(`issued/v1/days/${d}/`))).toHaveLength(N / I.PART_LINES);
    expect(Math.max(...puts.map((p) => p.size))).toBeLessThan(200_000);
    expect(peak).toBeLessThan(100 * 1024 * 1024);
    // The same rule written out plainly: parts of PART_LINES lines, their hashes, the link.
    let manifest = "";
    for (let i = 0; i < N; i += I.PART_LINES) {
      let part = "";
      for (let j = i; j < i + I.PART_LINES; j++) part += `${hashOf(j)}  ${keyOf(j)}\n`;
      manifest += `${await hex(part)}\n`;
    }
    expect(r!.hash).toBe(await hex(`${GENESIS}\n${d}\n${await hex(manifest)}`));
  }, 300_000);

  it(`a run begins no further day once it has listed ${I.FILES_PER_RUN.toLocaleString("en")} copies; the next run goes on`, async () => {
    const days = new Map([[day(D1), I.FILES_PER_RUN], [day(D1 + DAY), 3]]);
    const held = new Map<string, string>([["issued/v1/chain.json", JSON.stringify({ day: day(D1 - DAY), hash: GENESIS })]]);
    const lazy = {
      async put(key: string, value: Uint8Array | string) { if (!key.includes("/days/")) held.set(key, value as string); },
      async get(key: string) { const v = held.get(key); return v ? { text: async () => v, arrayBuffer: async () => new ArrayBuffer(0) } : null; },
      async list(o: { prefix: string; cursor?: string }) {
        const n = o.prefix.startsWith("issued/v1/bands/") ? (days.get(o.prefix.split("/")[3]!) ?? 0) : 0;
        const from = Number(o.cursor ?? 0), to = Math.min(from + 1000, n);
        return { objects: Array.from({ length: to - from }, (_, k) => ({ key: `${o.prefix}${String(from + k).padStart(7, "0")}`, customMetadata: { sha256: "a".repeat(64) } })), truncated: to < n, cursor: String(to) };
      },
    };
    expect((await I.fingerprintIssued(D1 + 3 * DAY + 40 * 60_000, lazy)).map((r) => [r.day, r.files])).toEqual([[day(D1), I.FILES_PER_RUN]]);
    expect((await I.fingerprintIssued(D1 + 3 * DAY + 50 * 60_000, lazy)).map((r) => [r.day, r.files])).toEqual([[day(D1 + DAY), 3], [day(D1 + 2 * DAY), 0]]);
  }, 120_000);
});

describe("tools/check-issued.mjs rebuilds the chain from the files (the fingerprint reproduces)", () => {
  async function chained() {
    for (let k = 0; k < 3; k++) {
      vi.setSystemTime(D1 + k * DAY + 3_600_000);
      await I.keepIssued(bucket, "bands", `b${k}`, `{"k":${k}}`);
      await I.keepIssued(bucket, "dxcc-heard", `1797760860/EN-all`, `{"k":${k},"field":"EN"}`);
    }
    await I.fingerprintIssued(D1 + DAY + 40 * 60_000, bucket);
    await I.fingerprintIssued(D1 + 3 * DAY + 40 * 60_000, bucket);
  }

  it("every day, from the copied files alone, to the server's hashes", async () => {
    await chained();
    const results = checkIssued(toFolder(bucket));
    expect(results.map((r) => [r.day, r.files, r.ok])).toEqual([[day(D1), 2, true], [day(D1 + DAY), 2, true], [day(D1 + 2 * DAY), 2, true]]);
    expect(results.map((r) => r.hash)).toEqual([0, 1, 2].map((k) => record(bucket, day(D1 + k * DAY)).hash));
  });

  it("a forecast changed after the fact, one added or one taken away fails its day", async () => {
    await chained();
    const root = toFolder(bucket);
    const changed = join(root, `issued/v1/bands/${day(D1 + DAY)}/b1.json.gz`);
    writeFileSync(changed, (await import("node:zlib")).gzipSync('{"k":99}'));
    expect(checkIssued(root).map((r) => r.ok)).toEqual([true, false, true]);
    const added = toFolder(bucket);
    const extra = join(added, `issued/v1/reach/${day(D1)}/x.json.gz`);
    mkdirSync(dirname(extra), { recursive: true });
    writeFileSync(extra, (await import("node:zlib")).gzipSync("{}"));
    expect(checkIssued(added).map((r) => r.ok)).toEqual([false, true, true]);
  });

  it("a day record rewritten breaks its link and the next day's", async () => {
    await chained();
    const root = toFolder(bucket);
    const file = join(root, `issued/v1/days/${day(D1)}.json`);
    const r = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...r, hash: "f".repeat(64) }));
    const results = checkIssued(root);
    expect(results.map((x) => x.ok)).toEqual([false, false, true]);
    expect(results[1]!.why).toContain("does not link to the day before");
  });
});

describe("its own daily trigger", () => {
  it("is in the published configuration", () => {
    const config = JSON.parse(readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "")) as { triggers: { crons: string[] } };
    expect(config.triggers.crons).toContain(I.DAILY_CRON);
  });

  it("the trigger chains the day and does nothing else: no band, DXCC or provisional run, no workflow started", async () => {
    await I.keepIssued(bucket, "bands", "x", "{}");
    const touched: string[] = [];
    const fetches = vi.spyOn(globalThis, "fetch").mockImplementation(async () => (touched.push("fetch"), new Response(null, { status: 204 })));
    const env = {
      ARCHIVE: bucket,
      CARDS: new Proxy({}, { get: () => () => touched.push("cards") }),
      OUTCOMES: { getByName: () => touched.push("outcomes") },
      BRIDGE: { getByName: () => new Proxy({}, { get: () => () => touched.push("bridge") }) },
      GITHUB_DISPATCH: "token",
    } as unknown as Env;
    try {
      await worker.scheduled!({ scheduledTime: D1 + DAY + 40 * 60_000, cron: I.DAILY_CRON, noRetry() {} } as never, env);
    } finally {
      fetches.mockRestore();
    }
    expect(touched).toEqual([]);
    expect(record(bucket, day(D1)).files).toBe(1);
  });

  it("the other triggers never chain a day", async () => {
    const env = { ARCHIVE: bucket, CARDS: bucket, BRIDGE: { getByName: () => ({ captureList: async () => [], captureGet: async () => null }) }, OUTCOMES: { getByName: () => ({ writeCardsWithheld: async () => {} }) } } as unknown as Env;
    await worker.scheduled!({ scheduledTime: D1 + DAY + 45 * 60_000, cron: "*/15 * * * *", noRetry() {} } as never, env).catch(() => {});
    expect([...bucket.held.keys()].some((k) => k.startsWith("issued/v1/days/") || k === "issued/v1/chain.json")).toBe(false);
  });
});
