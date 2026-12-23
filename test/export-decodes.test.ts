// The owner's copy of a callsign's records holds its decodes too (legal audit P2-4.2): the live
// decode records (heard/v1/live/, every operator's lines a minute to a file) and the "Send
// history" parts. GET /v0/export says how many live files hold the callsign's lines and lists its
// history parts; GET /v0/export/decodes gives the lines a page at a time, at most
// EXPORT_FILES_A_PAGE files and about EXPORT_CHARS_A_PAGE characters read a request, with the
// request for the next page; GET /v0/export/history gives one part as stored, streamed. The object runs here
// on node:sqlite in place of its Durable Object storage, the bucket on a Map.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Heard, heardRoute, EXPORT_FILES_A_PAGE } = await import("../src/heard-object");
const { Outcomes } = await import("../src/outcomes");
const { default: worker } = await import("../src/index");

// Node has no crypto.subtle.timingSafeEqual; the Workers runtime does.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 12, 10, 0, 30);
const nowS = () => Math.floor(Date.now() / 1000);
const slotT = (back = 0) => Math.floor(nowS() / 15) * 15 - 15 * (back + 1);
const batch = (call: string, msg = "CQ Q1XYZ FN31") => ({
  v: 1, kind: "heard", call, me: "EN52", app: "OSN Companion 0.5.0", src: "WSJT-X", band: "20m", dial: 14_074_000, mode: "FT8",
  slots: [{ t: slotT(1), dec: [{ df: 1234, snr: -12, dt: 0.3, msg }] }, { t: slotT(0), tx: true, msg: `Q1XYZ ${call.split("/")[0]} EN52`, df: 1500 }],
});

let db: DatabaseSync;
let alarmAt: number | null;
let objects: Map<string, Uint8Array>;
let env: Record<string, unknown>;
let heard: InstanceType<typeof Heard>;

const sqlOn = (d: DatabaseSync) => ({
  exec(query: string, ...bindings: unknown[]) {
    const rows = d.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
    return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
  },
});
const ctx = () => ({
  storage: {
    sql: sqlOn(db),
    transactionSync: <T>(f: () => T) => f(),
    sync: async () => {}, getAlarm: async () => alarmAt,
    setAlarm: async (t: number) => void (alarmAt = t),
    deleteAlarm: async () => void (alarmAt = null),
  },
  blockConcurrencyWhile: (f: () => Promise<void>) => f(),
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  db = new DatabaseSync(":memory:");
  alarmAt = null;
  objects = new Map();
  const bucket = {
    put: async (key: string, data: Uint8Array) => void objects.set(key, new Uint8Array(data)),
    get: async (key: string) => {
      const data = objects.get(key);
      return data ? { body: new Blob([data]).stream(), size: data.length } : null;
    },
    list: async ({ prefix = "", startAfter = "", limit = 1000 }: { prefix?: string; startAfter?: string; limit?: number }) => {
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && k > startAfter).sort();
      return { objects: keys.slice(0, limit).map((key) => ({ key })), truncated: keys.length > limit, cursor: undefined };
    },
    delete: async (keys: string | string[]) => void [keys].flat().forEach((k) => objects.delete(k)),
  };
  env = { HEARD_ON: "on", ARCHIVE: bucket, QUERY_TOKEN: "owner-token" };
  const odb = new DatabaseSync(":memory:");
  const outcomes = new Outcomes({ storage: { sql: sqlOn(odb), transactionSync: <T>(f: () => T) => f(), sync: async () => {}, getAlarm: async () => null, setAlarm: async () => {} }, blockConcurrencyWhile: (f: () => Promise<void>) => f() } as never, env as never);
  // One object plays both of the class's instances, "heard" (live) and "history".
  env.OUTCOMES = { getByName: () => outcomes };
  env.HEARD = { getByName: () => heard };
  heard = new Heard(ctx() as never, env as never);
});
afterEach(() => vi.useRealTimers());

const send = async (batches: unknown[], ip = "192.0.2.1") => {
  const r = await heardRoute(new Request("https://api.example/v0/heard", { method: "POST", body: JSON.stringify({ batches }), headers: { "cf-connecting-ip": ip } }), env as never);
  expect(r.status).toBe(200);
};
const drain = async (within = MINUTE) => {
  const until = Date.now() + within;
  for (let i = 0; i < 5000 && alarmAt !== null && alarmAt <= until; i++) {
    vi.setSystemTime(Math.max(Date.now(), alarmAt));
    alarmAt = null;
    await heard.alarm();
  }
};
/** One minute's file holding `calls`' batches, each from its own address. */
const minute = async (calls: string[]) => {
  for (const [i, c] of calls.entries()) await send([batch(c)], `192.0.2.${i + 1}`);
  await drain();
  vi.setSystemTime(Date.now() + MINUTE);
};
const get = (path: string, token: string | null = "owner-token") =>
  worker.fetch(new Request(`https://api.example${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }), env as never);
const json = async (r: Response) => {
  expect(r.status).toBe(200);
  return r.json() as Promise<any>;
};
const gzip = async (text: string) => new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
/** Every decode line of `call` (by base) in the export's pages, following `next`. */
async function allPages(call: string) {
  const lines: any[] = [];
  let path: string | null = `/v0/export/decodes?call=${encodeURIComponent(call)}`;
  let pages = 0;
  while (path) {
    const page = await json(await get(path));
    lines.push(...page.decodes);
    path = page.next;
    pages++;
  }
  return { lines, pages };
}

describe("promise 4: the copy holds the callsign's live decode records and history parts", () => {
  it("GET /v0/export counts the live files, lists the history parts; /v0/export/decodes gives every line of the callsign and no other's", async () => {
    await minute(["Q0TEST", "W9XYZ"]);
    await minute(["Q0TEST/P"]);
    await minute(["W9XYZ"]);
    const part = await gzip('{"v":1}\n');
    objects.set("heard/v1/history/Q0TEST_P/owner1/2026-12-01.gz", part);
    db.prepare("INSERT INTO history (key, call, owner, hash, raw, gz, aside, fmt) VALUES (?, ?, ?, ?, ?, ?, NULL, 2)").all("heard/v1/history/Q0TEST_P/owner1/2026-12-01.gz", "Q0TEST", "owner1", "h", 8, part.length);
    objects.set("heard/v1/history/W9XYZ/owner2/2026-12-01.gz", part);
    db.prepare("INSERT INTO history (key, call, owner, hash, raw, gz, aside, fmt) VALUES (?, ?, ?, ?, ?, ?, NULL, 2)").all("heard/v1/history/W9XYZ/owner2/2026-12-01.gz", "W9XYZ", "owner2", "h", 8, part.length);

    for (const given of ["Q0TEST", "Q0TEST/P"]) {
      const copy = await json(await get(`/v0/export?call=${encodeURIComponent(given)}`));
      expect(copy.decodes).toEqual({ files: 2, caughtUp: true, read: `/v0/export/decodes?call=${encodeURIComponent(given)}` });
      expect(copy.history).toEqual([{ key: "heard/v1/history/Q0TEST_P/owner1/2026-12-01.gz", fmt: 2, raw: 8, gz: part.length, read: "/v0/export/history?key=heard%2Fv1%2Fhistory%2FQ0TEST_P%2Fowner1%2F2026-12-01.gz" }]);
      const { lines } = await allPages(given);
      expect(lines.map((l) => l.call).sort()).toEqual(["Q0TEST", "Q0TEST/P"]);
      expect(lines.every((l) => l.slots.length === 2)).toBe(true);
    }
    const r = await get(`/v0/export/history?key=${encodeURIComponent("heard/v1/history/Q0TEST_P/owner1/2026-12-01.gz")}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/gzip");
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(part);
  });

  it("pages at most EXPORT_FILES_A_PAGE (200) files a request, each page's next going on from the last file read", async () => {
    expect(EXPORT_FILES_A_PAGE).toBe(200);
    const files = EXPORT_FILES_A_PAGE + 3;
    for (let i = 0; i < files; i++) await minute(["Q0TEST"]);
    const copy = await json(await get("/v0/export?call=Q0TEST"));
    expect(copy.decodes.files).toBe(files);
    const { lines, pages } = await allPages("Q0TEST");
    expect(lines).toHaveLength(files);
    expect(pages).toBe(2);
    expect(new Set(lines.map((l) => l.at)).size).toBe(files);
  });

  it("keeps each file's key once (live_files) and the callsigns by the file's number (live_calls), for size", async () => {
    await minute(["Q0TEST", "W9XYZ", "Q0ABC"]);
    await minute(["Q0TEST", "W9XYZ", "Q0ABC"]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM live_files").get()).toEqual({ n: 2 });
    expect((db.prepare("PRAGMA table_info(live_calls)").all() as { name: string }[]).map((c) => c.name)).toEqual(["call", "file"]);
    expect(db.prepare("SELECT COUNT(*) AS n, SUM(typeof(file) = 'integer') AS ints FROM live_calls").get()).toEqual({ n: 6, ints: 6 });
    // Written again under the same key (a write repeated after a restart), nothing is added.
    expect((await allPages("W9XYZ")).lines).toHaveLength(2);
  });

  it("stops reading files for a page once about EXPORT_CHARS_A_PAGE (4 million) characters are read", async () => {
    await minute(["Q0TEST"]); // so the catch-up is through
    // Four big files, about 1.5 million characters of the callsign's lines each.
    const line = JSON.stringify({ at: 1, from: "m", confirmed: false, ...batch("Q0TEST", "x".repeat(30)) });
    const big = Array.from({ length: Math.ceil(1_500_000 / line.length) }, () => line).join("\n");
    for (let i = 0; i < 4; i++) {
      const key = `heard/v1/live/2026-12-13/${1797000000000 + i}-${i}.gz`;
      objects.set(key, await gzip(`${big}\n`));
      const { id } = db.prepare("INSERT INTO live_files (key) VALUES (?) RETURNING id").get(key) as { id: number };
      db.prepare("INSERT INTO live_calls (call, file) VALUES (?, ?)").all("Q0TEST", id);
    }
    const sizes: number[] = [];
    let path: string | null = "/v0/export/decodes?call=Q0TEST";
    while (path) {
      const page = await json(await get(path));
      sizes.push(page.decodes.length);
      path = page.next;
    }
    const perFile = big.split("\n").length;
    // The written file (one line), then three big ones read before the bound; the fourth on its own page.
    expect(sizes).toEqual([1 + 3 * perFile, perFile]);
  });

  it("files written before the index was kept are indexed once by the alarm; until then the copy says it is not caught up", async () => {
    // As the live server has them: files from before this code, written by the code before it.
    const old = (call: string, at: number) => JSON.stringify({ at, from: "m", confirmed: false, ...batch(call) });
    objects.set("heard/v1/live/2026-12-12/1765000000000-1.gz", await gzip(`${old("Q0TEST", 1765000000000)}\n${old("W9XYZ", 1765000000000)}\n`));
    objects.set("heard/v1/live/2026-12-12/1765000060000-2.gz", await gzip(`${old("Q0TEST/P", 1765000060000)}\n`));
    await send([batch("Q0TEST")]);
    expect((await json(await get("/v0/export?call=Q0TEST"))).decodes.caughtUp).toBe(false);
    await drain(10 * MINUTE);
    const copy = await json(await get("/v0/export?call=Q0TEST"));
    expect(copy.decodes).toMatchObject({ files: 3, caughtUp: true });
    expect((await allPages("Q0TEST")).lines.map((l) => l.call).sort()).toEqual(["Q0TEST", "Q0TEST", "Q0TEST/P"]);
  });

  it("with no upload ever, the catch-up starts on its own: the copy says not caught up until the older files are indexed", async () => {
    const old = (call: string, at: number) => JSON.stringify({ at, from: "m", confirmed: false, ...batch(call) });
    objects.set("heard/v1/live/2026-12-12/1765000000000-1.gz", await gzip(`${old("Q0TEST", 1765000000000)}\n${old("W9XYZ", 1765000000000)}\n`));
    objects.set("heard/v1/live/2026-12-12/1765000060000-2.gz", await gzip(`${old("Q0TEST/P", 1765000060000)}\n`));
    const removals = () => worker.fetch(new Request("https://api.example/v0/removals/live", { headers: { authorization: "Bearer owner-token" } }), env as never);
    expect((await json(await get("/v0/export?call=Q0TEST"))).decodes).toMatchObject({ files: 0, caughtUp: false });
    expect((await json(await removals())).caughtUp).toBe(false);
    expect(alarmAt).not.toBeNull();
    await drain(10 * MINUTE);
    expect((await json(await get("/v0/export?call=Q0TEST"))).decodes).toMatchObject({ files: 2, caughtUp: true });
    expect((await json(await removals())).caughtUp).toBe(true);
    expect((await allPages("Q0TEST")).lines.map((l) => l.call).sort()).toEqual(["Q0TEST", "Q0TEST/P"]);
  });

  it("a file written while the self-started catch-up runs is indexed once, and no older file is skipped", async () => {
    const old = (at: number) => JSON.stringify({ at, from: "m", confirmed: false, ...batch("Q0TEST") });
    const oldFiles = 60;
    for (let i = 0; i < oldFiles; i++) {
      const at = 1765000000000 + i * MINUTE;
      objects.set(`heard/v1/live/2026-12-12/${at}-${i + 1}.gz`, await gzip(`${old(at)}\n`));
    }
    // A batch held and not yet written when the catch-up starts: its file's key sorts before the start's.
    vi.setSystemTime(START + 28_000);
    await send([batch("Q0TEST")]);
    vi.setSystemTime(START + 29_000);
    expect((await json(await get("/v0/export?call=Q0TEST"))).decodes.caughtUp).toBe(false);
    // The catch-up is a few alarms long and the held batch is written at the minute, between them.
    await drain(10 * MINUTE);
    // And another upload after it.
    await minute(["Q0TEST"]);
    const all = oldFiles + 2;
    expect((await json(await get("/v0/export?call=Q0TEST"))).decodes).toMatchObject({ files: all, caughtUp: true });
    expect(db.prepare("SELECT COUNT(*) AS n FROM live_files").get()).toEqual({ n: all });
    expect(db.prepare("SELECT COUNT(*) AS n FROM live_tx WHERE call = 'Q0TEST'").get()).toEqual({ n: all });
    const { lines } = await allPages("Q0TEST");
    expect(lines).toHaveLength(all);
    expect(new Set(lines.map((l) => l.at)).size).toBe(all);
  });

  it("history set aside by a removal is neither listed nor given", async () => {
    const key = "heard/v1/history/Q0TEST/owner1/2026-12-01.gz";
    objects.set(key, await gzip("x\n"));
    db.prepare("INSERT INTO history (key, call, owner, hash, raw, gz, aside, fmt) VALUES (?, ?, ?, ?, ?, ?, ?, 1)").all(key, "Q0TEST", "owner1", "h", 2, 20, Date.now());
    expect((await json(await get("/v0/export?call=Q0TEST"))).history).toEqual([]);
    expect((await get(`/v0/export/history?key=${encodeURIComponent(key)}`)).status).toBe(404);
    // A live file's key is not a history part's: refused.
    expect((await get(`/v0/export/history?key=${encodeURIComponent("heard/v1/live/2026-12-12/1-1.gz")}`)).status).toBe(400);
  });

  it("the new routes are the owner's only, GET only, and check what they are given", async () => {
    for (const path of ["/v0/export/decodes?call=Q0TEST", "/v0/export/history?key=x"]) {
      expect((await get(path, null)).status).toBe(401);
      expect((await get(path, "wrong")).status).toBe(401);
      expect((await worker.fetch(new Request(`https://api.example${path}`, { method: "POST", headers: { authorization: "Bearer owner-token" } }), env as never)).status).toBe(405);
    }
    expect((await get("/v0/export/decodes?call=%25")).status).toBe(400);
    expect((await get("/v0/export/decodes?call=Q0TEST&after=nonsense")).status).toBe(400);
    expect((await get("/v0/export/history")).status).toBe(400);
  });
});
