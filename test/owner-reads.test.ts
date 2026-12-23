// The owner's reads of what was sent in: GET /v0/scores paged by size as well as by count,
// the program kept with each score copy, and GET /v0/counts (uploads of decodes and score
// requests by program version, by day). Through the routes, against a real SQLite.

import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Outcomes, SCORES_PAGE_CHARS } = await import("../src/outcomes");
const { Heard } = await import("../src/heard-object");
const { default: worker } = await import("../src/index");

// Node has no crypto.subtle.timingSafeEqual; the Workers runtime does.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const DAY = 86_400_000;
const HOUR = 3_600_000;
const TOKEN = "owner-token";
/** 2026-12-13 10:00:30 UTC. */
const NOW = Date.UTC(2026, 11, 13, 10, 0, 30);
let db: DatabaseSync;
let heardDb: DatabaseSync;
let outcomes: InstanceType<typeof Outcomes>;
let heard: InstanceType<typeof Heard>;
let objects: Map<string, Uint8Array>;
let putFails: boolean;
let alarm: number | null;
let env: Env;

const sqlOn = (d: () => DatabaseSync) => ({
  exec(query: string, ...bindings: unknown[]) {
    const rows = d().prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
    return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
  },
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  db = new DatabaseSync(":memory:");
  heardDb = new DatabaseSync(":memory:");
  objects = new Map();
  putFails = false;
  alarm = null;
  const bucket = {
    put: async (key: string, data: Uint8Array) => {
      if (putFails) throw new Error("bucket down");
      objects.set(key, new Uint8Array(data));
    },
    delete: async (keys: string | string[]) => void [keys].flat().forEach((k) => objects.delete(k)),
    list: async () => ({ objects: [], truncated: false }),
  };
  const storage = (d: () => DatabaseSync) => ({
    sql: sqlOn(d), transactionSync: <T>(f: () => T) => f(), sync: async () => {}, getAlarm: async () => alarm, setAlarm: async (t: number) => void (alarm = t), deleteAlarm: async () => void (alarm = null),
  });
  outcomes = new Outcomes({ storage: storage(() => db), blockConcurrencyWhile: (f: () => Promise<void>) => f() } as never, { ARCHIVE: bucket } as never);
  env = {
    HEARD_ON: "on",
    ARCHIVE: bucket,
    OUTCOMES: { getByName: () => outcomes },
    // One object stands for both of the Heard object's names ("heard" and "history") here.
    HEARD: { getByName: () => heard },
    BRIDGE: { getByName: () => ({ hearsYou: async (q: { targets: string[] }) => q.targets.map(() => null) }) },
    QUERY_TOKEN: TOKEN,
  } as unknown as Env;
  heard = new Heard({ storage: storage(() => heardDb), blockConcurrencyWhile: (f: () => Promise<void>) => f() } as never, env as never);
});
afterEach(() => vi.useRealTimers());

const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) =>
  worker.fetch(
    new Request(`https://api.example${path}`, {
      method,
      headers: { "cf-connecting-ip": "192.0.2.1", ...headers },
      body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
    }),
    env,
  );
const json = async (r: Response) => {
  expect(r.status).toBe(200);
  return r.json() as Promise<any>;
};
const ask = (extra: Record<string, unknown> = {}) => ({ v: 1, call: "Q0TEST", grid: "EN52", band: "20m", mode: "FT8", targets: ["QA1XYZ", "QL1AA"], keep: true, ...extra });

/** A stored score copy whose note is `chars` characters long, put straight into the table. */
function stored(chars: number) {
  const head = { call: "Q0TEST", band: "20m", mode: "FT8", scores: [], pad: "" };
  const pad = "x".repeat(chars - JSON.stringify(head).length);
  const note = JSON.stringify({ ...head, pad });
  expect(note.length).toBe(chars);
  db.prepare("INSERT INTO score_rows (at, note) VALUES (?, ?)").all(Date.now(), note);
}
const page = async (after: number, limit?: number) =>
  (await json(await call("GET", `/v0/scores?after=${after}${limit ? `&limit=${limit}` : ""}`))) as { id: number; note: { pad?: string } }[];
const noteChars = (rows: { note: unknown }[]) => rows.reduce((n, r) => n + JSON.stringify(r.note).length, 0);

describe("GET /v0/scores pages by size", () => {
  it("the budget is about 8 MB of stored notes", () => {
    expect(SCORES_PAGE_CHARS).toBe(8_000_000);
  });

  it("stops before a row that would take the page past the budget, however high the limit", async () => {
    for (let i = 0; i < 12; i++) stored(1_000_000);
    const first = await page(0, 5000);
    expect(first.map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(noteChars(first)).toBeLessThanOrEqual(SCORES_PAGE_CHARS);
    const second = await page(8, 5000);
    expect(second.map((r) => r.id)).toEqual([9, 10, 11, 12]);
  });

  it("never passes the budget except with a single row larger than it, which comes alone", async () => {
    stored(3_000_000);
    stored(9_000_000);
    stored(4_000_000);
    stored(4_500_000);
    const pages: number[][] = [];
    for (let after = 0; ;) {
      const got = await page(after, 5000);
      if (!got.length) break;
      if (got.length > 1) expect(noteChars(got)).toBeLessThanOrEqual(SCORES_PAGE_CHARS);
      pages.push(got.map((r) => r.id));
      after = got.at(-1)!.id;
    }
    expect(pages).toEqual([[1], [2], [3], [4]]);
  });

  it("still pages by count and by after: every row once, in order, ending with an empty page", async () => {
    for (let i = 0; i < 7; i++) stored(1000);
    const seen: number[] = [];
    let pages = 0;
    for (let after = 0; ;) {
      const got = await page(after, 3);
      pages++;
      if (!got.length) break;
      expect(got.length).toBeLessThanOrEqual(3);
      seen.push(...got.map((r) => r.id));
      after = got.at(-1)!.id;
    }
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(pages).toBe(4);
    expect((await page(0)).map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
});

describe("a score copy keeps the program that asked", () => {
  it("with the request's app, through the route", async () => {
    expect((await call("POST", "/v0/score", ask({ app: "nexus/1.26.1" }))).status).toBe(200);
    expect((await call("POST", "/v0/score", ask())).status).toBe(200);
    const [named, none] = await json(await call("GET", "/v0/scores"));
    expect(named.note).toMatchObject({ call: "Q0TEST", app: "nexus/1.26.1" });
    expect(none.note.app).toBeUndefined();
    // A bad app refuses the request, as a bad app refuses an outcome record.
    const bad = await call("POST", "/v0/score", ask({ app: "x".repeat(41) }));
    expect([bad.status, await bad.json()]).toEqual([400, { why: "app: must be null or 1 to 40 printable characters" }]);
  });

  it("and keeps it once the copy is cut to the stations called (decision 78)", async () => {
    await call("POST", "/v0/score", ask({ app: "nexus/1.26.1" }));
    const t = Math.floor(Date.now() / 1000) + 30;
    const record = { v: 1, kind: "call", call: "Q0TEST", app: "nexus/1.26.1", t, band: "20m", mode: "FT8", me: "EN52", dx: "QL1AA", snr: -14, snrAge: 30, ntx: 4, init: "me", p: null, shown: null, ok: true, logged: true };
    expect((await outcomes.addOutcomes([record], "192.0.2.1")).accepted).toBe(1);
    vi.setSystemTime(Date.now() + 8 * DAY + HOUR);
    await outcomes.alarm();
    const [kept] = await json(await call("GET", "/v0/scores"));
    expect(kept.note).toMatchObject({ app: "nexus/1.26.1", cut: true, scores: [{ call: "QL1AA" }] });
  });
});

/** The last whole FT8 slot before now, less `back` slots. */
const slotT = (back = 0) => Math.floor(Date.now() / 15_000) * 15 - 15 * (back + 1);
const batch = () => ({
  v: 1, kind: "heard", call: "Q0TEST", me: "EN52", app: "osn-companion/0.5.0", src: "WSJT-X", band: "20m", dial: 14_074_000, mode: "FT8",
  slots: [{ t: slotT(1), dec: [{ df: 1234, snr: -12, dt: 0.3, msg: "CQ Q0ABC EN52" }] }, { t: slotT(0), dec: [] }],
});
const DAY_S = Date.UTC(2022, 2, 1) / 1000;
const part = (t = DAY_S + 3600) => gzipSync(JSON.stringify({ ...batch(), hist: true, slots: [{ t, dec: [{ df: 1234, snr: -12, dt: 0.3, msg: "CQ Q0ABC EN52" }] }] }) + "\n");
const KEY = "a".repeat(24) + "0123456789abcdef0123456789abcdef";
const history = (body: Uint8Array) => call("POST", "/v0/heard/history", body, { "osn-install-key": KEY });
/** Runs the Heard object's alarm when it is due, moving the clock there. */
const tick = async () => {
  if (alarm === null) return;
  vi.setSystemTime(Math.max(Date.now(), alarm));
  alarm = null;
  await heard.alarm();
};
const counts = async () => json(await call("GET", "/v0/counts"));

describe("GET /v0/counts, the owner's", () => {
  it("is the owner's only, GET only, and is not a public route", async () => {
    expect((await call("GET", "/v0/counts", undefined, {})).status).toBe(401);
    expect((await call("GET", "/v0/counts", undefined, { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await call("POST", "/v0/counts", {})).status).toBe(405);
    const r = await call("GET", "/v0/counts");
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
    expect(await r.json()).toEqual({ live: [], history: [], scores: [], outcomes: [] });
  });

  it("counts the live decode uploads by day: batches taken, and files and bytes written", async () => {
    const b = batch();
    for (let i = 0; i < 3; i++) expect((await call("POST", "/v0/heard", { batches: [b, b] })).status).toBe(200);
    await tick();
    const written = [...objects.entries()].filter(([k]) => k.startsWith("heard/v1/live/"));
    expect(written).toHaveLength(1);
    // The same batch again: taken (and counted), but nothing new to write.
    expect((await call("POST", "/v0/heard", { batches: [b] })).status).toBe(200);
    await tick();
    expect((await counts()).live).toEqual([{ day: "2026-12-13", batches: 7, objects: 1, bytes: written[0]![1].length }]);
  });

  it("does not count a live file whose write failed, until it is written", async () => {
    await call("POST", "/v0/heard", { batches: [batch()] });
    putFails = true;
    await tick();
    expect((await counts()).live).toEqual([{ day: "2026-12-13", batches: 1, objects: 0, bytes: 0 }]);
    putFails = false;
    await tick();
    expect((await counts()).live).toMatchObject([{ day: "2026-12-13", batches: 1, objects: 1 }]);
  });

  it("counts the history uploads by the day they came: parts and bytes stored, not those already held or refused", async () => {
    const one = part();
    expect(await json(await history(one))).toMatchObject({ result: "stored" });
    expect(await json(await history(one))).toMatchObject({ result: "have it" });
    vi.setSystemTime(NOW + DAY);
    const two = part(DAY_S + 86_400 + 3600);
    expect(await json(await history(two))).toMatchObject({ result: "stored" });
    putFails = true;
    expect((await history(part(DAY_S + 2 * 86_400 + 3600))).status).toBe(503);
    expect((await counts()).history).toEqual([
      { day: "2026-12-13", objects: 1, bytes: one.length },
      { day: "2026-12-14", objects: 1, bytes: two.length },
    ]);
  });

  it("counts score requests by day, program and version, accepted and refused, tests apart", async () => {
    await call("POST", "/v0/score", ask({ app: "nexus/1.26.1" }));
    await call("POST", "/v0/score", ask({ app: "nexus/1.26.1" }));
    await call("POST", "/v0/score", ask({ app: "nexus/1.26.0" }));
    await call("POST", "/v0/score", ask({ app: "nexus/1.26.1", targets: "QA1XYZ" }));
    await call("POST", "/v0/score", ask({ app: "someone/1.0" }));
    await call("POST", "/v0/station", { v: 1, call: "Q0TEST", powerW: null, antenna: null, grid: null, app: "nexus/1.26.1" });
    vi.setSystemTime(NOW + DAY);
    await call("POST", "/v0/score", ask({ app: "nexus/1.26.1" }));
    expect((await counts()).scores).toEqual([
      { day: "2026-12-13", program: "nexus", version: "1.26.0", test: true, accepted: 1, refused: 0 },
      { day: "2026-12-13", program: "nexus", version: "1.26.1", test: true, accepted: 2, refused: 1 },
      { day: "2026-12-13", program: "other", version: "-", test: true, accepted: 1, refused: 0 },
      { day: "2026-12-14", program: "nexus", version: "1.26.1", test: true, accepted: 1, refused: 0 },
    ]);
  });

  it("counts contact outcome records by day, program and version: accepted, repeats and refused, tests apart, checks and other kinds not", async () => {
    const t = Math.floor(Date.now() / 1000);
    const rec = (extra: Record<string, unknown> = {}) => ({ v: 1, kind: "call", call: "Q0TEST", app: "nexus/1.26.1", t, band: "20m", mode: "FT8", me: "EN52", dx: "QL1AA", snr: -14, snrAge: 30, ntx: 4, init: "me", p: null, shown: null, ok: true, logged: true, ...extra });
    const send = (records: unknown[]) => call("POST", "/v0/outcome", { records }, {});
    expect((await send([rec(), rec({ dx: "QL1AB" }), rec({ app: "nexus/1.26.0" }), rec({ band: "" }), rec({ app: "WSJT-X/2.7.0", call: "W9XYZ" })])).status).toBe(200);
    // The same record again is a repeat, not a second accepted one.
    expect((await send([rec()])).status).toBe(200);
    // A check stores nothing and is not an outcome; nor is a score request.
    await call("POST", "/v0/check", { records: [rec({ dx: "QL1AC" })] }, {});
    await call("POST", "/v0/score", ask({ app: "nexus/1.26.1" }));
    vi.setSystemTime(NOW + DAY);
    expect((await send([rec({ t: t + 86_400 })])).status).toBe(200);
    expect((await counts()).outcomes).toEqual([
      { day: "2026-12-13", program: "nexus", version: "1.26.0", test: true, accepted: 1, repeats: 0, refused: 0 },
      { day: "2026-12-13", program: "nexus", version: "1.26.1", test: true, accepted: 2, repeats: 1, refused: 1 },
      { day: "2026-12-13", program: "wsjt-x", version: "2.7.0", test: false, accepted: 1, repeats: 0, refused: 0 },
      { day: "2026-12-14", program: "nexus", version: "1.26.1", test: true, accepted: 1, repeats: 0, refused: 0 },
    ]);
  });
});
