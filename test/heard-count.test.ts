// The private count of decode records (decision 203): what the Heard object stored, live and
// history, by UTC day, kind, program, sending app and band, read by the owner alone through
// GET /v0/heard/counts. The object runs here on node:sqlite in place of its Durable Object storage.
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Heard, heardRoute, heardHistoryRoute } = await import("../src/heard-object");
const { default: worker } = await import("../src/index");
const { PUBLIC } = await import("../src/intake");

// The Workers runtime has it; Node does not.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

/** 23:58:30 UTC, so a test can cross midnight. */
const START = Date.UTC(2026, 11, 20, 23, 58, 30);
const TOKEN = "owner-token";
const KEY_A = "a".repeat(24) + "0123456789abcdef0123456789abcdef";
const KEY_B = "b".repeat(24) + "fedcba9876543210fedcba9876543210";
const nowS = () => Math.floor(Date.now() / 1000);
const slotT = (back = 0) => Math.floor(nowS() / 15) * 15 - 15 * (back + 1);
const decode = (msg = "CQ Q0ABC EN52") => ({ df: 1234, snr: -12, dt: 0.3, msg });
const batch = (extra: Record<string, unknown> = {}) => ({
  v: 1, kind: "heard", call: "Q0TEST", me: "EN52", app: "osn-companion/0.4.0", src: "WSJT-X 2.7.0", band: "20m", dial: 14_074_000, mode: "FT8",
  slots: [{ t: slotT(2), dec: [decode(), decode("CQ Q0DEF FN31")] }, { t: slotT(1), tx: true }, { t: slotT(0), dec: [] }],
  ...extra,
});
const HDAY_S = Date.UTC(2022, 2, 1) / 1000;
const hist = (extra: Record<string, unknown> = {}) => batch({ hist: true, slots: [{ t: HDAY_S + 3600, dec: [decode()] }, { t: HDAY_S + 3615, dec: [decode(), decode(), decode()] }], ...extra });

let dbs: Map<string, DatabaseSync>;
let objects: Map<string, Uint8Array>;
let instances: Map<string, InstanceType<typeof Heard>>;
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
/** Each name its own object over its own database, as Cloudflare gives them. */
const instance = (name: string) => {
  if (!instances.has(name)) {
    const db = new DatabaseSync(":memory:");
    dbs.set(name, db);
    instances.set(name, new Heard(ctxOver(db) as never, env as never));
  }
  return instances.get(name)!;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  dbs = new Map();
  instances = new Map();
  objects = new Map();
  const ARCHIVE = { put: async (key: string, data: Uint8Array) => void objects.set(key, data), delete: async () => {} };
  env = { HEARD_ON: "on", ARCHIVE, HEARD: { getByName: instance }, QUERY_TOKEN: TOKEN };
});
afterEach(() => vi.useRealTimers());

const send = async (batches: unknown[], ip = "192.0.2.1") =>
  (await heardRoute(new Request("https://api.example/v0/heard", { method: "POST", body: JSON.stringify({ batches }), headers: { "cf-connecting-ip": ip } }), env as never)).status;
const sendPart = async (lines: unknown[], key = KEY_A) =>
  ((await (await heardHistoryRoute(new Request("https://api.example/v0/heard/history", { method: "POST", body: gzipSync(lines.map((l) => JSON.stringify(l)).join("\n") + "\n"), headers: { "cf-connecting-ip": "192.0.2.1", "osn-install-key": key } }), env as never)).json()) as { result?: string; why?: string });
const counts = async (auth = `Bearer ${TOKEN}`) => {
  const r = await worker.fetch(new Request("https://api.openspotting.org/v0/heard/counts", { headers: { authorization: auth } }), env as unknown as Env);
  return { r, body: r.status === 200 ? ((await r.json()) as { counts: Record<string, unknown>[]; parts: Record<string, unknown>[] }) : null };
};
const row = (o: Record<string, unknown>) => ({ day: "2026-12-20", kind: "live", src: "WSJT-X", app: "osn-companion", band: "20m", ...o });

describe("the count is right on made-up batches", () => {
  it("live: batches, slots and decodes stored, by day, kind, program without its version, app as sent and band", async () => {
    expect(await send([batch(), batch({ band: "40m", dial: 7_074_000, src: "JTDX 2.2.159" }), batch({ call: "Q0ABC", slots: [{ t: slotT(0), dec: [decode()] }] })])).toBe(200);
    expect((await counts()).body!.counts).toEqual([
      row({ band: "20m", batches: 2, slots: 4, decodes: 3 }),
      row({ src: "JTDX", band: "40m", batches: 1, slots: 3, decodes: 2 }),
    ]);
  });

  it("a batch sent again counts only its new slots; a refused batch and a refused request count nothing", async () => {
    await send([batch()]);
    // The reply was lost: the same batch again, with one new slot.
    await send([batch({ slots: [...batch().slots, { t: slotT(3), dec: [decode(), decode(), decode(), decode()] }] })]);
    await send([batch({ band: "11m" })]);
    await send([batch({ slots: "none" })]);
    expect((await counts()).body!.counts).toEqual([row({ batches: 2, slots: 4, decodes: 6 })]);
  });

  it("app is counted by its listed program name, version dropped; any other text as other or unknown, never as sent", async () => {
    await send([batch({ app: "osn-companion/0.5.1" }), batch({ app: "Q0XYZ-logger/1.0", band: "40m", dial: 7_074_000 }), batch({ app: "free text Q0XYZ", band: "15m", dial: 21_074_000 })]);
    const got = (await counts()).body!.counts;
    expect(got.map((r) => [r.band, r.app])).toEqual([["15m", "unknown"], ["20m", "osn-companion"], ["40m", "other"]]);
    expect(JSON.stringify(got)).not.toContain("Q0XYZ");
  });

  it("a batch whose every slot was a repeat stores nothing and counts nothing", async () => {
    await send([batch()]);
    await send([batch()]);
    expect((await counts()).body!.counts).toEqual([row({ batches: 1, slots: 3, decodes: 2 })]);
  });

  it("counts each UTC day by when the batch arrived", async () => {
    await send([batch()]);
    vi.setSystemTime(START + 2 * 60_000);
    await send([batch()]);
    expect((await counts()).body!.counts.map((r) => [r.day, r.batches])).toEqual([["2026-12-20", 1], ["2026-12-21", 1]]);
  });

  it("history: a part stored counts its lines, and the part with its gzipped bytes; the same part again, one shorter, or one under another key counts nothing", async () => {
    expect((await sendPart([hist(), hist({ band: "40m", dial: 7_074_000, src: "JTDX" })])).result).toBe("stored");
    expect((await sendPart([hist(), hist({ band: "40m", dial: 7_074_000, src: "JTDX" })])).result).toBe("have it");
    expect((await sendPart([hist()])).result).toBe("longer held");
    expect((await sendPart([hist(), hist()], KEY_B)).why).toBeDefined();
    const got = (await counts()).body!;
    const h = (o: Record<string, unknown>) => row({ kind: "history", ...o });
    expect(got.counts).toEqual([h({ band: "20m", batches: 1, slots: 2, decodes: 4 }), h({ src: "JTDX", band: "40m", batches: 1, slots: 2, decodes: 4 })]);
    expect(got.parts).toEqual([{ day: "2026-12-20", result: "stored", parts: 1, gz: [...objects.values()][0]!.length }]);
  });

  it("history: a longer part replacing one counts again in full, as replaced (an arrival count)", async () => {
    await sendPart([hist()]);
    expect((await sendPart([hist(), hist()])).result).toBe("replaced");
    const got = (await counts()).body!;
    expect(got.counts).toEqual([row({ kind: "history", batches: 3, slots: 6, decodes: 12 })]);
    expect(got.parts.map((p) => [p.result, p.parts])).toEqual([["replaced", 1], ["stored", 1]]);
  });
});

describe("private, and nothing else changes", () => {
  it("the owner's token alone reads it; no CORS header; not a public route", async () => {
    await send([batch()]);
    expect((await counts("")).r.status).toBe(401);
    expect((await counts("Bearer wrong")).r.status).toBe(401);
    const { r } = await counts();
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
    expect(PUBLIC["/v0/heard/counts"]).toBeUndefined();
    const post = await worker.fetch(new Request("https://api.openspotting.org/v0/heard/counts", { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } }), env as unknown as Env);
    expect(post.status).toBe(405);
  });

  it("names no callsign, no locator and no address", async () => {
    await send([batch(), batch({ call: "Q0ABC" })]);
    await sendPart([hist()]);
    const text = JSON.stringify((await counts()).body);
    for (const s of ["Q0TEST", "Q0ABC", "Q0DEF", "EN52", "192.0.2.1"]) expect(text).not.toContain(s);
    for (const db of dbs.values()) {
      for (const t of ["heard_count", "heard_parts"]) {
        expect(JSON.stringify(db.prepare(`SELECT * FROM ${t}`).all())).not.toMatch(/Q0TEST|Q0ABC|EN52/);
      }
    }
  });

  it("what is stored is unchanged: the minute's object holds the same lines with the count as without", async () => {
    const sent = batch();
    await send([sent]);
    // The minute file is written once the minute after its oldest row has begun.
    vi.setSystemTime(START + 60_000);
    await instance("heard").alarm();
    const [bytes] = [...objects.values()];
    const text = await new Response(new Blob([bytes!]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
    expect(JSON.parse(text.trim())).toMatchObject({ call: "Q0TEST", slots: sent.slots });
  });
});
