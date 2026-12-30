// The history upload (decisions 165 and 167 e): POST /v0/heard/history takes one gzipped part
// of a UTC day of heard batches marked hist: true, sent only when the operator presses the
// Companion's button. Stored at heard/v1/history/<callsign>/<owner>/<day>.gz in the osn-capture
// bucket; the same part again is answered "have it"; a longer version replaces a shorter.
// The object runs here on node:sqlite in place of its Durable Object storage.
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Heard, HEARD_OFF_WHY, heardHistoryRoute } = await import("../src/heard-object");
const { HISTORY_NOT_OWNER_WHY, HISTORY_MAX_PART_BYTES, HISTORY_MAX_RAW_BYTES, HISTORY_PARTS_A_DAY, HISTORY_MAX_BYTES_A_CALL, HISTORY_PARTS_A_DAY_AN_ADDRESS, HISTORY_BYTES_A_DAY_AN_ADDRESS, splitToRead } = await import("../src/heard-history");
const { default: worker } = await import("../src/index");
const { refuseFirstPuts, throughRetries } = await import("./r2-flaky");

/** 2026-12-13 10:00:30 UTC. */
const NOW = Date.UTC(2026, 11, 13, 10, 0, 30);
/** A day years back: history is not held to the live record's seven days. */
const DAY = "2022-03-01";
const DAY_S = Date.UTC(2022, 2, 1) / 1000;

const decode = (msg = "CQ Q0ABC EN52") => ({ df: 1234, snr: -12, dt: 0.3, msg });
const batch = (extra: Record<string, unknown> = {}) => ({
  v: 1, kind: "heard", call: "Q0TEST", me: "EN52", app: "OSN Companion 0.4.0", src: "WSJT-X", band: "20m", dial: 14_074_000, mode: "FT8",
  slots: [{ t: DAY_S + 3600, dec: [decode()] }, { t: DAY_S + 3615, tx: true }, { t: DAY_S + 3630, dec: [], inf: true }],
  hist: true,
  ...extra,
});
const part = (lines: unknown[]) => gzipSync(lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");

/** Two installs' keys: random, 128 bits or more, made by each install on its first run. */
const KEY_A = "a".repeat(24) + "0123456789abcdef0123456789abcdef";
const KEY_B = "b".repeat(24) + "fedcba9876543210fedcba9876543210";
const hex = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
/** Each key's SHA-256, the folder its parts are stored in. */
const [A, B] = [await hex(KEY_A), await hex(KEY_B)];

let db: DatabaseSync;
let objects: Map<string, Uint8Array>;
let metadata: Map<string, unknown>;
let env: { HEARD_ON?: string; ARCHIVE: unknown; HEARD: unknown; OUTCOMES?: unknown; QUERY_TOKEN?: string };
let heard: InstanceType<typeof Heard>;
/** The object's alarm, as its storage holds it. */
let alarm: number | null;

const ctx = () => ({
  storage: {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const rows = db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
        return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
      },
    },
    transactionSync: <T>(f: () => T) => f(),
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => void (alarm = at),
  },
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  db = new DatabaseSync(":memory:");
  objects = new Map();
  metadata = new Map();
  alarm = null;
  const bucket = {
    put: async (key: string, data: Uint8Array, options?: unknown) => {
      objects.set(key, new Uint8Array(data));
      metadata.set(key, options);
    },
    delete: async (keys: string | string[]) => void [keys].flat().forEach((k) => objects.delete(k)),
    // No live files here: a removal's live part (decision 215, test/removal-tx.test.ts) finds none.
    list: async () => ({ objects: [], truncated: false }),
  };
  env = { HEARD_ON: "on", ARCHIVE: bucket, HEARD: { getByName: () => heard } };
  heard = new Heard(ctx() as never, env as never);
});
afterEach(() => vi.useRealTimers());

const post = async (body: Uint8Array | string, query = "", headers: Record<string, string> = {}) => {
  const r = await heardHistoryRoute(new Request(`https://api.example/v0/heard/history${query}`, { method: "POST", body, headers: { "cf-connecting-ip": "192.0.2.1", "osn-install-key": KEY_A, ...headers } }), env as never);
  return { status: r.status, body: (await r.json()) as Record<string, unknown>, retryAfter: r.headers.get("retry-after") };
};
const unzip = (key: string) => new Response(new Blob([objects.get(key)!]).stream().pipeThrough(new DecompressionStream("gzip"))).text();

describe("a part is stored once per callsign and day", () => {
  it("a valid part is stored at heard/v1/history/<callsign>/<owner>/<day>.gz, as sent, its owner in its metadata", async () => {
    const lines = [batch(), batch({ band: "40m", dial: 7_074_000 })];
    expect(await post(part(lines))).toMatchObject({ status: 200, body: { result: "stored", call: "Q0TEST", day: DAY } });
    expect([...objects.keys()]).toEqual([`heard/v1/history/Q0TEST/${A}/${DAY}.gz`]);
    expect(await unzip(`heard/v1/history/Q0TEST/${A}/${DAY}.gz`)).toBe(lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    expect((metadata.get(`heard/v1/history/Q0TEST/${A}/${DAY}.gz`) as { customMetadata: Record<string, string> }).customMetadata.owner).toBe(A);
  });

  it("the same part again is answered \"have it\", and nothing is written", async () => {
    await post(part([batch()]));
    objects.clear();
    expect((await post(part([batch()]))).body.result).toBe("have it");
    expect(objects.size).toBe(0);
  });

  it("a longer version of the day replaces it; a shorter one is not taken", async () => {
    await post(part([batch()]));
    const longer = [batch(), batch({ band: "40m", dial: 7_074_000 })];
    expect((await post(part(longer))).body.result).toBe("replaced");
    expect((await unzip(`heard/v1/history/Q0TEST/${A}/${DAY}.gz`)).split("\n").filter(Boolean)).toHaveLength(2);
    expect((await post(part([batch({ band: "15m", dial: 21_074_000 })]))).body.result).toBe("longer held");
    expect((await unzip(`heard/v1/history/Q0TEST/${A}/${DAY}.gz`)).split("\n").filter(Boolean)).toHaveLength(2);
  });

  // Decision 273: the server replaces by length alone, so the Companion only ever sends a held day
  // again with batches added after those it holds (companion/src-tauri/tests/history.rs).
  it("a day sent again with a trip's batches after its own keeps every line, also of one slot heard in two places", async () => {
    const home = [batch({ settings: true })];
    const trip = batch({ me: "AJ10", slots: [{ t: DAY_S + 3600, dec: [decode("CQ Q0XYZ FN42")] }, { t: DAY_S + 3615, dec: [decode("CQ Q0XYZ FN42")] }] });
    await post(part(home), "?part=1&of=1&fmt=2");
    expect((await post(part([...home, trip]), "?part=1&of=1&fmt=2")).body.result).toBe("replaced");
    expect(await unzip(`heard/v1/history/Q0TEST/${A}/${DAY}.gz`)).toBe([...home, trip].map((l) => JSON.stringify(l)).join("\n") + "\n");
    // What the Companion must never send: a longer part without them takes their place.
    expect((await post(part([trip, batch({ band: "40m", dial: 7_074_000 }), batch({ band: "15m", dial: 21_074_000 })]), "?part=1&of=1&fmt=2")).body.result).toBe("replaced");
  });

  it("a day split in parts stores each part under its number", async () => {
    expect((await post(part([batch()]), "?part=2&of=3")).status).toBe(200);
    expect([...objects.keys()]).toEqual([`heard/v1/history/Q0TEST/${A}/${DAY}.2of3.gz`]);
    for (const q of ["?part=0&of=3", "?part=4&of=3", "?part=1&of=65", "?part=x&of=2"]) expect((await post(part([batch()]), q)).status, q).toBe(400);
  });

  describe("a day stored again split another way", () => {
    const keys = () => ({ bucket: [...objects.keys()].sort(), held: (db.prepare("SELECT key FROM history ORDER BY key").all() as { key: string }[]).map((r) => r.key) });
    const expectDay = (splits: string[], others: string[] = []) => {
      const want = [...others, ...splits.map((d) => `heard/v1/history/Q0TEST/${A}/${DAY}${d}.gz`)].sort();
      expect(keys()).toEqual({ bucket: want, held: want });
    };
    const lines = (n: number) => [batch(), batch({ band: "40m", dial: 7_074_000 }), batch({ band: "15m", dial: 21_074_000 }), batch({ band: "10m", dial: 28_074_000 })].slice(0, n);

    it("a shorter new split keeps the longer day held: nothing is lost to a part of another split", async () => {
      expect((await post(part(lines(3)))).body.result).toBe("stored");
      expect((await post(part(lines(1)), "?part=1&of=2")).body.result).toBe("stored");
      expectDay(["", ".1of2"]);
      expect((await unzip(`heard/v1/history/Q0TEST/${A}/${DAY}.gz`)).split("\n").filter(Boolean)).toHaveLength(3);
      // Complete but still shorter: the longer day stays.
      expect((await post(part(lines(1)), "?part=2&of=2")).body.result).toBe("stored");
      expectDay(["", ".1of2", ".2of2"]);
    });

    it("once the new split holds more than the earlier one, the earlier parts go, bucket and table; others are not touched", async () => {
      // Another day and another callsign are not touched.
      await post(part([batch({ slots: [{ t: DAY_S + 86_400, dec: [] }] })]));
      await post(part([batch({ call: "Q0ABC" })]), "?part=1&of=2");
      const others = [`heard/v1/history/Q0ABC/${A}/${DAY}.1of2.gz`, `heard/v1/history/Q0TEST/${A}/2022-03-02.gz`];
      await post(part(lines(3)));
      expect((await post(part(lines(2)), "?part=1&of=2")).body.result).toBe("stored");
      expectDay(["", ".1of2"], others);
      expect((await post(part(lines(2)), "?part=2&of=2")).body.result).toBe("stored");
      expectDay([".1of2", ".2of2"], others);
      // Back to one part, longer than both parts together: the plain <day>.gz.
      expect((await post(part([...lines(4), batch({ band: "17m", dial: 18_100_000 })]))).body.result).toBe("stored");
      expectDay([""], others);
    });

    /** What a reader takes as the day, from the bucket's objects and their unzipped bytes. */
    const readerDay = async () => splitToRead(await Promise.all([...objects.keys()].map(async (key) => ({ key, owner: A, raw: new TextEncoder().encode(await unzip(key)).length }))), A);

    it("held split two ways, the day is one answer for a reader: the complete split with the most bytes unzipped", async () => {
      await post(part(lines(3)));
      await post(part(lines(1)), "?part=1&of=3");
      await post(part(lines(1)), "?part=2&of=3");
      expect(await readerDay()).toEqual([`heard/v1/history/Q0TEST/${A}/${DAY}.gz`]);
      expect((await unzip(`heard/v1/history/Q0TEST/${A}/${DAY}.gz`)).split("\n").filter(Boolean)).toHaveLength(3);
      // The third part takes the new split past the plain day's bytes: then only it is held.
      await post(part(lines(2)), "?part=3&of=3");
      expectDay([".1of3", ".2of3", ".3of3"]);
    });

    it("a split not yet complete does not replace a complete day, even when it holds more bytes", async () => {
      await post(part(lines(2)));
      expect((await post(part(lines(4)), "?part=1&of=3")).body.result).toBe("stored");
      expectDay(["", ".1of3"]);
      // A reader takes the complete day, not the stopped split's larger part.
      expect(await readerDay()).toEqual([`heard/v1/history/Q0TEST/${A}/${DAY}.gz`]);
      expect((await unzip(`heard/v1/history/Q0TEST/${A}/${DAY}.gz`)).split("\n").filter(Boolean)).toHaveLength(2);
      await post(part(lines(1)), "?part=2&of=3");
      expectDay(["", ".1of3", ".2of3"]);
      // Complete, and more bytes: now the plain day goes.
      await post(part(lines(1)), "?part=3&of=3");
      expectDay([".1of3", ".2of3", ".3of3"]);
    });
  });

  describe("the split a reader takes for a day held more than one way", () => {
    const k = (d: string, owner = A) => `heard/v1/history/Q0TEST/${owner}/${DAY}${d}.gz`;
    const read = (held: { key: string; raw: number }[]) => splitToRead(held.map((h) => ({ ...h, owner: A })), A);
    it("a complete day of 1,000 B outranks a stopped 1of3 of 1,500 B", () => {
      expect(read([{ key: k(""), raw: 1000 }, { key: k(".1of3"), raw: 1500 }])).toEqual([k("")]);
    });
    it("among complete splits, the most bytes; on a tie, the one in fewer parts", () => {
      expect(read([{ key: k(""), raw: 1000 }, { key: k(".1of2"), raw: 600 }, { key: k(".2of2"), raw: 500 }])).toEqual([k(".1of2"), k(".2of2")]);
      expect(read([{ key: k(".1of2"), raw: 500 }, { key: k(".2of2"), raw: 500 }, { key: k(""), raw: 1000 }])).toEqual([k("")]);
    });
    it("with no complete split, the one with the most bytes", () => {
      expect(read([{ key: k(".1of2"), raw: 900 }, { key: k(".1of3"), raw: 700 }, { key: k(".2of3"), raw: 700 }])).toEqual([k(".1of3"), k(".2of3")]);
      expect(read([])).toEqual([]);
    });
    it("only the given owner's parts are read: parts of two keys never mix into one split", () => {
      const held = [{ key: k(".1of2", B), owner: B, raw: 900 }, { key: k(".2of2", B), owner: B, raw: 900 }, { key: k(".1of2"), owner: A, raw: 100 }];
      expect(splitToRead(held, A)).toEqual([k(".1of2")]);
      expect(splitToRead(held, B)).toEqual([k(".1of2", B), k(".2of2", B)]);
      expect(splitToRead(held, "c".repeat(64))).toEqual([]);
    });
  });

  describe("one callsign's day is stored by one request at a time", () => {
    const BUSY = { status: 503, body: { why: "heard: another part of this callsign's day is being stored; send again in a few seconds" }, retryAfter: "5" };
    const held = () => db.prepare("SELECT key, hash FROM history ORDER BY key").all() as { key: string; hash: string }[];
    const sha = async (key: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(await unzip(key))))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const five = () => [batch(), batch({ band: "40m", dial: 7_074_000 }), batch({ band: "15m", dial: 21_074_000 }), batch({ band: "10m", dial: 28_074_000 }), batch({ band: "17m", dial: 18_100_000 })];
    /** Holds the bucket's `put` or `delete` until `open()`; `entered` resolves once it is called. */
    const hold = (name: "put" | "delete") => {
      const bucket = env.ARCHIVE as Record<string, (...a: unknown[]) => Promise<void>>;
      const real = bucket[name]!;
      let open!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((r) => (open = r));
      const called = new Promise<void>((r) => (entered = r));
      bucket[name] = async (...a) => {
        bucket[name] = real;
        entered();
        await gate;
        return real(...a);
      };
      return { open, called };
    };
    const counts = () => ({
      call: (db.prepare("SELECT n FROM history_count").all() as { n: number }[]).map((r) => r.n),
      addr: db.prepare("SELECT n, gz FROM history_addr").all() as { n: number; gz: number }[],
    });

    it("a day posted while another split's earlier parts are being deleted is answered 503: the day is never lost", async () => {
      await post(part(five().slice(0, 2)));
      await post(part(five().slice(0, 1)), "?part=1&of=2");
      const del = hold("delete");
      const second = post(part(five().slice(1, 3)), "?part=2&of=2");
      await del.called;
      expect(await post(part(five()))).toMatchObject(BUSY);
      del.open();
      expect((await second).body.result).toBe("stored");
      const want = [`heard/v1/history/Q0TEST/${A}/${DAY}.1of2.gz`, `heard/v1/history/Q0TEST/${A}/${DAY}.2of2.gz`];
      expect({ bucket: [...objects.keys()].sort(), held: held().map((r) => r.key) }).toEqual({ bucket: want, held: want });
      // Sent again, as the 503 asks, it is taken.
      expect((await post(part(five()))).body.result).toBe("stored");
      expect({ bucket: [...objects.keys()], held: held().map((r) => r.key) }).toEqual({ bucket: [`heard/v1/history/Q0TEST/${A}/${DAY}.gz`], held: [`heard/v1/history/Q0TEST/${A}/${DAY}.gz`] });
    });

    it("the same part twice at once is stored and charged once; the second is 503 and counted nowhere", async () => {
      const put = hold("put");
      const first = post(part([batch()]));
      await put.called;
      expect(await post(part([batch()]))).toMatchObject(BUSY);
      put.open();
      expect((await first).body.result).toBe("stored");
      expect(counts()).toEqual({ call: [1], addr: [{ n: 1, gz: part([batch()]).length }] });
      // Freed once answered: sent again it is "have it".
      expect((await post(part([batch()]))).body.result).toBe("have it");
    });

    it("two versions of a part at once cannot leave the bucket and the table with different copies", async () => {
      const put = hold("put");
      const first = post(part(five().slice(0, 1)));
      await put.called;
      expect(await post(part(five().slice(0, 2)))).toMatchObject(BUSY);
      put.open();
      await first;
      const key = `heard/v1/history/Q0TEST/${A}/${DAY}.gz`;
      expect(held()).toEqual([{ key, hash: await sha(key) }]);
    });

    it("another day, or another callsign, is not held up; a write that fails frees the day", async () => {
      const put = hold("put");
      const first = post(part([batch()]));
      await put.called;
      expect((await post(part([batch({ call: "Q0ABC" })]))).status).toBe(200);
      expect((await post(part([batch({ slots: [{ t: DAY_S + 86_400, dec: [] }] })]))).status).toBe(200);
      put.open();
      await first;
      (env.ARCHIVE as { put: unknown }).put = async () => { throw new Error("bucket down"); };
      expect((await post(part(five().slice(0, 2)))).status).toBe(503);
      expect((await post(part(five().slice(0, 2)))).body.why).toBe("heard: the store could not be written; send again later");
    });
  });

  it("R2's internal error (10001) once: the part is put again a second later and stored", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    vi.setSystemTime(NOW);
    const { tries } = refuseFirstPuts(env.ARCHIVE as { put: (key: string, data: Uint8Array) => Promise<unknown> });
    expect(await throughRetries(post(part([batch()])))).toMatchObject({ status: 200, body: { result: "stored" } });
    expect(tries).toEqual([`heard/v1/history/Q0TEST/${A}/${DAY}.gz`, `heard/v1/history/Q0TEST/${A}/${DAY}.gz`]);
    expect(await unzip(`heard/v1/history/Q0TEST/${A}/${DAY}.gz`)).toBe(JSON.stringify(batch()) + "\n");
  });

  it("a callsign with a slash is stored under a name without one", async () => {
    expect((await post(part([batch({ call: "Q0TEST/P" })]))).status).toBe(200);
    expect([...objects.keys()]).toEqual([`heard/v1/history/Q0TEST_P/${A}/${DAY}.gz`]);
  });

  it("is routed from the worker, as a public POST", async () => {
    const r = await worker.fetch(new Request("https://api.example/v0/heard/history", { method: "POST", body: part([batch()]), headers: { "osn-install-key": KEY_A } }), env as never);
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    const get = await worker.fetch(new Request("https://api.example/v0/heard/history"), env as never);
    expect([get.status, get.headers.get("allow")]).toEqual([405, "POST"]);
  });
});

describe("promise 7: the limits, and HEARD_ON off answers 503", () => {
  it("HEARD_ON anything but \"on\" answers 503 and stores nothing; the object refuses too", async () => {
    // The route answers without reaching the object.
    const object = env.HEARD;
    env.HEARD = { getByName: () => { throw new Error("the object was reached"); } };
    for (const off of [undefined, "", "off", "ON"]) {
      env.HEARD_ON = off;
      expect(await post(part([batch()]))).toMatchObject({ status: 503, body: { why: HEARD_OFF_WHY } });
    }
    env.HEARD = object;
    expect(objects.size).toBe(0);
    const direct = await heard.addHistory({ call: "Q0TEST", owner: "x", key: `heard/v1/history/Q0TEST/${A}/${DAY}.gz`, hash: "x", raw: 1, gz: new Uint8Array([1]), fmt: 1, tx: 0 });
    expect(direct.status).toBe(503);
    expect(objects.size).toBe(0);
  });

  it(`a part over ${HISTORY_MAX_PART_BYTES} bytes is refused 413 before it is read`, async () => {
    const big = new Uint8Array(HISTORY_MAX_PART_BYTES + 1);
    expect((await post(big)).status).toBe(413);
    expect((await post(new Uint8Array(1), "", { "content-length": String(HISTORY_MAX_PART_BYTES + 1) })).status).toBe(413);
  });

  it(`at most ${HISTORY_PARTS_A_DAY} parts a day for one callsign, then 429 until the next UTC day`, async () => {
    for (let i = 0; i < HISTORY_PARTS_A_DAY; i++) db.prepare("INSERT INTO history_count (call, day, n) VALUES (?, ?, 1) ON CONFLICT (call, day) DO UPDATE SET n = n + 1").all("Q0TEST", "2026-12-13");
    const over = await post(part([batch()]));
    expect(over.status).toBe(429);
    expect(over.body.why).toBe(`limit: ${HISTORY_PARTS_A_DAY} history parts a day for one callsign`);
    expect(over.retryAfter).toBe(String((Date.UTC(2026, 11, 14) - NOW) / 1000));
    expect(objects.size).toBe(0);
    // Another callsign is not held back, and the next day the first is not either.
    expect((await post(part([batch({ call: "Q0ABC" })]))).status).toBe(200);
    vi.setSystemTime(Date.UTC(2026, 11, 14, 0, 0, 1));
    expect((await post(part([batch()]))).status).toBe(200);
  });

  it("the count is by the base callsign: a suffix does not get a second allowance", async () => {
    db.prepare("INSERT INTO history_count (call, day, n) VALUES (?, ?, ?)").all("Q0TEST", "2026-12-13", HISTORY_PARTS_A_DAY);
    expect((await post(part([batch({ call: "Q0TEST/P" })]))).status).toBe(429);
  });

  it(`at most ${HISTORY_MAX_BYTES_A_CALL} bytes held for one callsign; a replaced part counts once`, async () => {
    await post(part([batch()]));
    const held = (db.prepare("SELECT gz FROM history WHERE call = 'Q0TEST'").get() as { gz: number }).gz;
    db.prepare("UPDATE history SET gz = ? WHERE call = 'Q0TEST'").all(HISTORY_MAX_BYTES_A_CALL - held);
    // Another day's part already holds the rest.
    db.prepare("INSERT INTO history (call, owner, key, hash, raw, gz) SELECT 'Q0TEST', owner, 'other', 'h', 1, ? FROM history_owner").all(held);
    const over = await post(part([batch(), batch({ band: "40m", dial: 7_074_000 })]), "?part=1&of=2");
    expect(over).toMatchObject({ status: 403, body: { why: "limit: 2 GB of history for one callsign, until it is looked at" } });
    expect(objects.size).toBe(1);
  });
});

describe("the limits by internet address, kept only as the day's marker of it", () => {
  const from = (ip: string) => ({ "cf-connecting-ip": ip });
  const rows = () => db.prepare("SELECT * FROM history_addr").all() as { marker: string; day: string; n: number; gz: number }[];

  it("the address itself is never stored; every callsign from it counts toward one allowance", async () => {
    expect((await post(part([batch()]), "", from("192.0.2.7"))).status).toBe(200);
    expect((await post(part([batch({ call: "Q0ABC" })]), "", from("192.0.2.7"))).status).toBe(200);
    const [row, ...more] = rows();
    expect(more).toEqual([]);
    expect(row!.n).toBe(2);
    expect(row!.marker).not.toContain("192.0.2.7");
    expect(JSON.stringify(db.prepare("SELECT * FROM history").all())).not.toContain("192.0.2.7");
  });

  it(`at most ${HISTORY_PARTS_A_DAY_AN_ADDRESS} parts a day from one address, then 429 until the next UTC day`, async () => {
    expect(HISTORY_PARTS_A_DAY_AN_ADDRESS).toBe(2000);
    await post(part([batch()]), "", from("192.0.2.7"));
    db.prepare("UPDATE history_addr SET n = ?").all(HISTORY_PARTS_A_DAY_AN_ADDRESS);
    // Another callsign from the same address is held back too.
    const over = await post(part([batch({ call: "Q0ABC" })]), "", from("192.0.2.7"));
    expect(over).toMatchObject({ status: 429, body: { why: `limit: ${HISTORY_PARTS_A_DAY_AN_ADDRESS} history parts a day from one address` } });
    expect(over.retryAfter).toBe(String((Date.UTC(2026, 11, 14) - NOW) / 1000));
    expect(objects.has(`heard/v1/history/Q0ABC/${A}/${DAY}.gz`)).toBe(false);
    // Another address is not.
    expect((await post(part([batch({ call: "Q0ABC" })]), "", from("192.0.2.8"))).status).toBe(200);
    vi.setSystemTime(Date.UTC(2026, 11, 14, 0, 0, 1));
    expect((await post(part([batch({ call: "Q0DEF" })]), "", from("192.0.2.7"))).status).toBe(200);
  });

  it("at most 2 GB a day from one address, then 429 until the next UTC day", async () => {
    expect(HISTORY_BYTES_A_DAY_AN_ADDRESS).toBe(2 * 1024 ** 3);
    await post(part([batch()]), "", from("192.0.2.7"));
    db.prepare("UPDATE history_addr SET gz = ?").all(HISTORY_BYTES_A_DAY_AN_ADDRESS - 10);
    const over = await post(part([batch({ call: "Q0ABC" })]), "", from("192.0.2.7"));
    expect(over).toMatchObject({ status: 429, body: { why: "limit: 2 GB of history a day from one address" } });
    expect(over.retryAfter).toBe(String((Date.UTC(2026, 11, 14) - NOW) / 1000));
    expect((await post(part([batch({ call: "Q0ABC" })]), "", from("192.0.2.8"))).status).toBe(200);
  });

  it("bytes are counted before the write, so parts sent at once cannot pass 2 GB together", async () => {
    await post(part([batch()]), "", from("192.0.2.7"));
    const size = part([batch({ call: "Q0ABC" })]).length;
    db.prepare("UPDATE history_addr SET gz = ?").all(HISTORY_BYTES_A_DAY_AN_ADDRESS - size - size / 2);
    const bucket = env.ARCHIVE as { put: (k: string, d: Uint8Array) => Promise<void> };
    const put = bucket.put;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    bucket.put = async (k, d) => { await gate; return put(k, d); };
    let settled = 0;
    const both = Promise.all(["Q0ABC", "Q0DEF"].map((call) => post(part([batch({ call })]), "", from("192.0.2.7")).finally(() => settled++)));
    // One request is held at the write while the other is answered; without the count taken
    // before the write, neither is answered until the write is let through.
    await vi.waitFor(() => expect(settled).toBe(1), { timeout: 300 }).catch(() => undefined);
    open();
    expect((await both).map((r) => r.status).sort()).toEqual([200, 429]);
    // Whichever request reached the object first is the one stored, and only its bytes count.
    const [stored, ...more] = ["Q0ABC", "Q0DEF"].flatMap((call) => objects.get(`heard/v1/history/${call}/${A}/${DAY}.gz`) ?? []);
    expect(more).toEqual([]);
    expect(rows()[0]!.gz).toBe(HISTORY_BYTES_A_DAY_AN_ADDRESS - size - size / 2 + stored!.length);
  });

  it("a write that fails gives its bytes back", async () => {
    await post(part([batch()]), "", from("192.0.2.7"));
    const before = rows()[0]!.gz;
    (env.ARCHIVE as { put: unknown }).put = async () => { throw new Error("bucket down"); };
    expect((await post(part([batch({ call: "Q0ABC" })]), "", from("192.0.2.7"))).status).toBe(503);
    expect(rows()[0]!.gz).toBe(before);
  });
});

describe("what a part may hold", () => {
  const refused = async (lines: unknown[]) => {
    const r = await post(part(lines));
    expect(objects.size).toBe(0);
    return [r.status, r.body.why];
  };

  it("every line is a heard batch with hist: true, checked as the live record is, but not held to seven days", async () => {
    expect(await refused([batch({ hist: undefined })])).toEqual([400, "line 1: hist: must be true"]);
    expect(await refused([batch(), batch({ mode: "WSPR" })])).toEqual([400, "line 2: mode: must be one of FT8, FT4"]);
    expect(await refused([batch({ me: "EN52wa" })])).toEqual([400, "line 1: me: must be a four-character locator"]);
    expect(await refused([batch({ slots: [{ t: DAY_S + 3600, dec: [], msg: "CQ Q0TEST EN52" }] })])).toEqual([400, "line 1: slots[0]: msg, df, powerW and powerSrc only on a slot with tx: true"]);
    expect(await refused(["{"])).toEqual([400, "line 1: not JSON"]);
  });

  it("a transmitting slot with what was sent, its offset and its power, as the live record takes it (decision 202)", async () => {
    expect((await post(part([batch({ slots: [{ t: DAY_S + 3600, tx: true, msg: "CQ Q0TEST EN52", df: 1500, powerW: 50, powerSrc: "typed" }] })]))).status).toBe(200);
  });

  it("settings: true marks a day whose callsign and locator came from today's settings; false and null are refused", async () => {
    expect((await post(part([batch({ settings: true })]))).status).toBe(200);
    objects.clear();
    expect(await refused([batch({ settings: false })])).toEqual([400, "line 1: settings: must be true or left out"]);
  });

  it("left: the day's decodes the sender left out because their band was not certain (decision 212), a whole number, kept as sent", async () => {
    expect((await post(part([batch({ left: 3 }), batch({ left: 0, slots: [{ t: DAY_S + 7200, dec: [] }] })]))).status).toBe(200);
    const stored = await Promise.all([...objects.keys()].map(unzip));
    expect(stored.join("")).toContain('"left":3');
    objects.clear();
    for (const left of [-1, 1.5, "3", null, true]) {
      expect(await refused([batch({ left })]), String(left)).toEqual([400, "line 1: left: a whole number of 0 or more, or left out"]);
    }
  });

  it("one callsign and one UTC day in a part", async () => {
    expect(await refused([batch(), batch({ call: "Q0ABC" })])).toEqual([400, "line 2: call: every line of a part has the same callsign"]);
    expect(await refused([batch(), batch({ slots: [{ t: DAY_S + 86_400, dec: [] }] })])).toEqual([400, "line 2: slots[0].t: every slot of a part is on one UTC day"]);
    expect(await refused([batch({ slots: [{ t: Math.floor(NOW / 1000) + 3600, dec: [] }] })])).toEqual([400, "line 1: slots[0].t: in the future"]);
  });

  it("a body that is not gzip, or is empty, is refused", async () => {
    expect(await refused(["not gzip"].map(() => ""))).toEqual([400, "a part holds at least one line"]);
    const r = await post("plain text");
    expect([r.status, r.body.why]).toEqual([400, "body is not gzip"]);
  });

  it("the cap once unzipped is 16 MiB", async () => {
    expect(HISTORY_MAX_RAW_BYTES).toBe(16 * 1024 * 1024);
    const r = await post(gzipSync(new Uint8Array(16 * 1024 * 1024 + 1).fill(32)));
    expect([r.status, r.body.why]).toEqual([413, `body over ${16 * 1024 * 1024} bytes unzipped`]);
  });

  it("a part that unzips past the cap is refused, without unzipping all of it", async () => {
    const bomb = gzipSync(new Uint8Array(64 * 1024 * 1024).fill(32));
    expect(bomb.length).toBeLessThan(HISTORY_MAX_PART_BYTES);
    const r = await post(bomb);
    expect(r.status).toBe(413);
  });

  it("the live route still refuses hist", async () => {
    const r = await worker.fetch(new Request("https://api.example/v0/heard", { method: "POST", body: JSON.stringify({ batches: [batch()] }) }), env as never);
    expect(((await r.json()) as { refused: { why: string }[] }).refused[0]!.why).toBe("hist: not a known field");
  });
});

describe("an install key: a callsign's history belongs to the first install that sends it", () => {
  const NOT_OWNER = { status: 409, body: { why: HISTORY_NOT_OWNER_WHY } };
  const lines = (n: number) => [batch(), batch({ band: "40m", dial: 7_074_000 }), batch({ band: "15m", dial: 21_074_000 }), batch({ band: "10m", dial: 28_074_000 })].slice(0, n);
  const as = (key: string) => ({ "osn-install-key": key });
  const plain = `heard/v1/history/Q0TEST/${A}/${DAY}.gz`;
  const heldLines = async (key = plain) => (await unzip(key)).split("\n").filter(Boolean).length;
  const sha256 = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");

  it("the why is the owner's wording (2026-12-14), short enough for the Companion to show whole", () => {
    expect(HISTORY_NOT_OWNER_WHY).toBe("heard: this callsign's history belongs to the install that sent it first; if that was not you, ask for it to be removed at openspotting.org/your-data");
    expect(HISTORY_NOT_OWNER_WHY.length).toBeLessThanOrEqual(160);
  });

  it("a part without a key, or with a key not shaped as one, is refused 400 before anything is stored", async () => {
    const why = "osn-install-key: a header of 32 to 128 letters, digits, - or _, the same on every part from one install";
    for (const key of ["", "short", "x".repeat(31), "x".repeat(129), `${"x".repeat(31)} `, `${"x".repeat(31)}!`]) {
      expect(await post(part([batch()]), "", as(key)), JSON.stringify(key)).toMatchObject({ status: 400, body: { why } });
    }
    const r = await heardHistoryRoute(new Request("https://api.example/v0/heard/history", { method: "POST", body: part([batch()]) }), env as never);
    expect(r.status).toBe(400);
    expect(objects.size).toBe(0);
    expect(db.prepare("SELECT * FROM history_count").all()).toEqual([]);
  });

  it("another key cannot replace a held part, however much longer its part", async () => {
    expect((await post(part(lines(1)), "", as(KEY_A))).body.result).toBe("stored");
    expect(await post(part(lines(4)), "", as(KEY_B))).toMatchObject(NOT_OWNER);
    expect(await heldLines()).toBe(1);
    // A suffix is the same callsign.
    expect(await post(part([batch({ call: "Q0TEST/P" })]), "", as(KEY_B))).toMatchObject(NOT_OWNER);
    // Another callsign is free to the other key.
    expect((await post(part([batch({ call: "Q0ABC" })]), "", as(KEY_B))).body.result).toBe("stored");
  });

  it("another key cannot cause a delete: a complete, longer split from it leaves the held day as it was", async () => {
    await post(part(lines(1)), "", as(KEY_A));
    expect(await post(part(lines(4)), "?part=1&of=2", as(KEY_B))).toMatchObject(NOT_OWNER);
    expect(await post(part(lines(4)), "?part=2&of=2", as(KEY_B))).toMatchObject(NOT_OWNER);
    expect([...objects.keys()]).toEqual([plain]);
    expect((db.prepare("SELECT key FROM history").all() as { key: string }[]).map((r) => r.key)).toEqual([plain]);
    expect(await heldLines()).toBe(1);
  });

  it("another key's parts do not count against the owner's day count or its 2 GB", async () => {
    await post(part(lines(1)), "", as(KEY_A));
    // The owner is one part short of the day's count and close to its 2 GB.
    db.prepare("UPDATE history_count SET n = ?").all(HISTORY_PARTS_A_DAY - 1);
    // 4 KB short of its 2 GB: room for one more part, not for the other key's five.
    const room = HISTORY_MAX_BYTES_A_CALL - 4096;
    db.prepare("UPDATE history SET gz = ?").all(room);
    for (let i = 0; i < 5; i++) expect(await post(part(lines(3)), `?part=1&of=${i + 2}`, as(KEY_B))).toMatchObject(NOT_OWNER);
    expect(db.prepare("SELECT n FROM history_count").all()).toEqual([{ n: HISTORY_PARTS_A_DAY - 1 }]);
    expect(db.prepare("SELECT SUM(gz) AS gz FROM history").all()).toEqual([{ gz: room }]);
    // The owner's next part is taken: its count and its 2 GB were not touched.
    expect((await post(part(lines(2)), "?part=1&of=2", as(KEY_A))).body.result).toBe("stored");
  });

  it("the other key's parts still count against the day's limit for its own address", async () => {
    await post(part(lines(1)), "", { ...as(KEY_A), "cf-connecting-ip": "192.0.2.7" });
    for (let i = 0; i < 3; i++) await post(part(lines(2)), "", { ...as(KEY_B), "cf-connecting-ip": "192.0.2.9" });
    expect((db.prepare("SELECT n FROM history_addr ORDER BY n").all() as { n: number }[]).map((r) => r.n)).toEqual([1, 3]);
  });

  it("the owner's key still replaces its own shorter part and its own shorter split, as before", async () => {
    await post(part(lines(1)), "", as(KEY_A));
    expect((await post(part(lines(2)), "", as(KEY_A))).body.result).toBe("replaced");
    expect((await post(part(lines(1)), "", as(KEY_A))).body.result).toBe("longer held");
    expect((await post(part(lines(2)), "?part=1&of=2", as(KEY_A))).body.result).toBe("stored");
    expect((await post(part(lines(2)), "?part=2&of=2", as(KEY_A))).body.result).toBe("stored");
    expect([...objects.keys()].sort()).toEqual([`heard/v1/history/Q0TEST/${A}/${DAY}.1of2.gz`, `heard/v1/history/Q0TEST/${A}/${DAY}.2of2.gz`]);
  });

  it("the server never stores the raw key: only its SHA-256, in no table, bucket object or metadata", async () => {
    await post(part(lines(1)), "", as(KEY_A));
    await post(part(lines(2)), "", as(KEY_B));
    await post(part([batch({ call: "Q0ABC" })]), "?part=1&of=2", as(KEY_B));
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    const everything = JSON.stringify([
      ...tables.map((t) => db.prepare(`SELECT * FROM ${t}`).all()),
      [...metadata.values()],
      await Promise.all([...objects.keys()].map(unzip)),
      [...objects.keys()],
    ]);
    for (const key of [KEY_A, KEY_B]) {
      expect(everything).not.toContain(key);
      expect(everything).toContain(await sha256(key));
    }
  });

});

describe("a removal on request sets a callsign's history aside (decision 75): deleted after 30 days, back on an undo", () => {
  const NOT_OWNER = { status: 409, body: { why: HISTORY_NOT_OWNER_WHY } };
  const as = (key: string) => ({ "osn-install-key": key });
  const lines = (n: number) => [batch(), batch({ band: "40m", dial: 7_074_000 }), batch({ band: "15m", dial: 21_074_000 }), batch({ band: "10m", dial: 28_074_000 })].slice(0, n);
  const DAY2 = "2022-03-02";
  const nextDay = batch({ slots: [{ t: DAY_S + 86_400, dec: [] }] });
  const at = (owner: string, day: string, d = "") => `heard/v1/history/Q0TEST/${owner}/${day}${d}.gz`;
  const ownerOf = (key: string) => (metadata.get(key) as { customMetadata: Record<string, string> }).customMetadata.owner;
  const aside = () => (db.prepare("SELECT key FROM history WHERE aside IS NOT NULL ORDER BY key").all() as { key: string }[]).map((r) => r.key);
  const read = (day: string) => heard.historyToRead("Q0TEST", day);
  const asked: string[] = [];
  /** The owner's removal (POST) or its undo (DELETE), through the worker. */
  const removal = async (method: "POST" | "DELETE") => {
    const r = await worker.fetch(new Request("https://api.example/v0/removal", { method, headers: { authorization: "Bearer owner-token" }, body: JSON.stringify({ call: "q0test/p" }) }), env as never);
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };

  beforeEach(() => {
    const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
    subtle.timingSafeEqual ??= (a, b) => {
      const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
      return x.length === y.length && x.every((v, i) => v === y[i]);
    };
    asked.length = 0;
    env.QUERY_TOKEN = "owner-token";
    env.OUTCOMES = { getByName: () => ({ setAside: async (call: string) => (asked.push(`set aside ${call}`), { outcomes: 0 }), undoSetAside: async (call: string) => (asked.push(`undo ${call}`), { outcomes: 0 }), writeCardsWithheld: async () => {} }) };
  });

  it("a squatter's split day and whole day are set aside, never read beside the new key's parts, and an undo brings them back", async () => {
    // Squatter B sends 2022-03-01 as 1of2 + 2of2, and a whole 2022-03-02.
    await post(part(lines(2)), "?part=1&of=2", as(KEY_B));
    await post(part(lines(2)), "?part=2&of=2", as(KEY_B));
    await post(part([nextDay]), "", as(KEY_B));
    const squatters = [at(B, DAY, ".1of2"), at(B, DAY, ".2of2"), at(B, DAY2)];
    // B has used up the callsign's parts for today: a removal forgets that count too.
    db.prepare("UPDATE history_count SET n = ?").all(HISTORY_PARTS_A_DAY);
    expect(await removal("POST")).toMatchObject({ status: 200, body: { outcomes: 0, history: 3 } });
    expect(asked).toEqual(["set aside Q0TEST/P"]);

    // A sends 2022-03-01 as 1of2: stored beside B's parts, never over them.
    expect((await post(part(lines(1)), "?part=1&of=2", as(KEY_A))).body.result).toBe("stored");
    expect([...objects.keys()].sort()).toEqual([...squatters, at(A, DAY, ".1of2")].sort());
    expect(squatters.map(ownerOf)).toEqual([B, B, B]);
    expect(ownerOf(at(A, DAY, ".1of2"))).toBe(A);
    expect(await Promise.all(squatters.map(async (k) => (await unzip(k)).split("\n").filter(Boolean).length))).toEqual([2, 2, 1]);
    // Nothing of B's is readable: the day is A's one part, and B's 2022-03-02 is set aside.
    expect(await read(DAY)).toEqual([at(A, DAY, ".1of2")]);
    expect(await read(DAY2)).toEqual([]);
    expect(aside()).toEqual(squatters.sort());
    expect(await post(part(lines(1)), "", as(KEY_B))).toMatchObject(NOT_OWNER);

    // The undo: B owns the callsign again, with its parts; A's part sent meanwhile is set aside
    // in its turn (held, never read, deleted 30 days after the undo), and A is refused again.
    expect(await removal("DELETE")).toMatchObject({ status: 200, body: { history: 3 } });
    expect(asked).toEqual(["set aside Q0TEST/P", "undo Q0TEST/P"]);
    expect(await read(DAY)).toEqual([at(B, DAY, ".1of2"), at(B, DAY, ".2of2")]);
    expect(await read(DAY2)).toEqual([at(B, DAY2)]);
    expect(aside()).toEqual([at(A, DAY, ".1of2")]);
    expect(await post(part(lines(1)), "?part=2&of=2", as(KEY_A))).toMatchObject(NOT_OWNER);
    expect((await post(part(lines(1)), "?part=1&of=2", as(KEY_B))).body.result).toBe("longer held");
  });

  it("what is set aside is deleted, bucket and table, 30 days after the removal, and an undo after that brings nothing back", async () => {
    await post(part(lines(2)), "", as(KEY_B));
    const removedAt = Date.now();
    await removal("POST");
    expect(alarm).not.toBeNull();
    expect(alarm!).toBeLessThanOrEqual(removedAt + 30 * 86_400_000);
    vi.setSystemTime(removedAt + 86_400_000);
    await post(part(lines(1)), "", as(KEY_A));
    // Before the 30 days are up the alarm deletes nothing.
    vi.setSystemTime(removedAt + 30 * 86_400_000 - 1000);
    await heard.alarm();
    expect(objects.has(at(B, DAY))).toBe(true);
    vi.setSystemTime(removedAt + 30 * 86_400_000 + 1000);
    await heard.alarm();
    expect([...objects.keys()]).toEqual([at(A, DAY)]);
    expect((db.prepare("SELECT key FROM history").all() as { key: string }[]).map((r) => r.key)).toEqual([at(A, DAY)]);
    // An undo now finds nothing of B's: A keeps the callsign.
    expect(await removal("DELETE")).toMatchObject({ status: 200, body: { history: 0 } });
    expect(await read(DAY)).toEqual([at(A, DAY)]);
    expect(await post(part(lines(1)), "", as(KEY_B))).toMatchObject(NOT_OWNER);
  });

  it("an undo after the 30 days, before the alarm has run, still brings nothing back", async () => {
    await post(part(lines(2)), "", as(KEY_B));
    const removedAt = Date.now();
    await removal("POST");
    vi.setSystemTime(removedAt + 31 * 86_400_000);
    expect(await removal("DELETE")).toMatchObject({ status: 200, body: { history: 0 } });
    expect(await read(DAY)).toEqual([]);
    expect(objects.size).toBe(0);
  });

  it("an undo sent again changes nothing: the owner it brought back keeps the callsign", async () => {
    await post(part(lines(2)), "", as(KEY_B));
    await removal("POST");
    await post(part(lines(1)), "", as(KEY_A));
    expect(await removal("DELETE")).toMatchObject({ status: 200, body: { history: 1 } });
    // A reply that asks for the request again may be answered twice.
    expect(await removal("DELETE")).toMatchObject({ status: 200, body: { history: 0 } });
    expect(await read(DAY)).toEqual([at(B, DAY)]);
    expect(aside()).toEqual([at(A, DAY)]);
    expect(await post(part(lines(1)), "?part=1&of=2", as(KEY_A))).toMatchObject(NOT_OWNER);
  });

  it("a part set aside more than 30 days ago never comes back on a later undo, even when its delete failed", async () => {
    await post(part(lines(2)), "", as(KEY_B));
    const removedAt = Date.now();
    await removal("POST");
    // The same install sends another day: it owns the callsign again, its old day stays aside.
    await post(part([nextDay]), "", as(KEY_B));
    const bucket = env.ARCHIVE as { delete: (...a: unknown[]) => Promise<void> };
    const real = bucket.delete;
    bucket.delete = async () => {
      throw new Error("bucket down");
    };
    vi.setSystemTime(removedAt + 31 * 86_400_000);
    await heard.alarm();
    await removal("POST");
    await removal("DELETE");
    bucket.delete = real;
    expect(aside()).toContain(at(B, DAY));
    expect(await read(DAY)).toEqual([]);
    expect(await read(DAY2)).toEqual([at(B, DAY2)]);
  });

  it("a failed delete of what is past its 30 days is tried again in an hour, not every minute", async () => {
    await post(part(lines(2)), "", as(KEY_B));
    const removedAt = Date.now();
    await removal("POST");
    const bucket = env.ARCHIVE as { delete: (...a: unknown[]) => Promise<void> };
    const real = bucket.delete;
    bucket.delete = async () => {
      throw new Error("bucket down");
    };
    const late = removedAt + 31 * 86_400_000;
    vi.setSystemTime(late);
    alarm = null;
    await heard.alarm();
    expect(alarm).toBe(late + 3_600_000);
    bucket.delete = real;
    vi.setSystemTime(late + 3_600_000);
    alarm = null;
    await heard.alarm();
    expect(objects.size).toBe(0);
    expect(alarm).toBeNull();
  });

  it("after a removal the 2 GB counts everything held for the callsign that is not set aside", async () => {
    await post(part(lines(1)), "", as(KEY_B));
    db.prepare("UPDATE history SET gz = ?").all(HISTORY_MAX_BYTES_A_CALL - 10);
    await removal("POST");
    // The same install sends again after the removal: what it held before is set aside, not counted.
    expect((await post(part(lines(2)), "?part=1&of=2", as(KEY_B))).body.result).toBe("stored");
    // A new owner's parts count from nothing too.
    await removal("POST");
    expect((await post(part(lines(2)), "?part=2&of=2", as(KEY_A))).body.result).toBe("stored");
    // And what is held, not set aside, does count.
    db.prepare("UPDATE history SET gz = ? WHERE aside IS NULL").all(HISTORY_MAX_BYTES_A_CALL - 10);
    expect(await post(part(lines(3)), "", as(KEY_A))).toMatchObject({ status: 403 });
  });

  it("a part whose write ends after a removal is set aside with it, never read", async () => {
    const bucket = env.ARCHIVE as { put: (...a: unknown[]) => Promise<void> };
    const real = bucket.put;
    let open!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const called = new Promise<void>((r) => (entered = r));
    bucket.put = async (...a) => {
      bucket.put = real;
      entered();
      await gate;
      return real(...a);
    };
    const sending = post(part(lines(1)), "", as(KEY_B));
    await called;
    await removal("POST");
    open();
    expect((await sending).status).toBe(200);
    expect(await read(DAY)).toEqual([]);
    expect(aside()).toEqual([at(B, DAY)]);
  });

  it("a removal or undo with nothing held changes nothing and answers 0", async () => {
    expect(await removal("POST")).toMatchObject({ status: 200, body: { history: 0 } });
    expect(await removal("DELETE")).toMatchObject({ status: 200, body: { history: 0 } });
    expect((await post(part(lines(1)), "", as(KEY_A))).body.result).toBe("stored");
  });
});

describe("the format number, ?fmt (decision 212): a higher format replaces a lower one for the same day", () => {
  const lines = (n: number) => [batch(), batch({ band: "40m", dial: 7_074_000 }), batch({ band: "15m", dial: 21_074_000 }), batch({ band: "10m", dial: 28_074_000 })].slice(0, n);
  const k = (d = "", owner = A) => `heard/v1/history/Q0TEST/${owner}/${DAY}${d}.gz`;
  const rows = () => db.prepare("SELECT key, fmt, tx FROM history ORDER BY key").all() as { key: string; fmt: number; tx: number | null }[];
  const count = async (key: string) => (await unzip(key)).split("\n").filter(Boolean).length;
  const read = () => heard.historyToRead("Q0TEST", DAY);

  it("a part sent without fmt is format 1, as is fmt=1; anything but 1 or 2 is refused", async () => {
    expect((await post(part(lines(1)))).body.result).toBe("stored");
    expect(rows()).toEqual([{ key: k(), fmt: 1, tx: 1 }]);
    expect((await post(part(lines(1)), "?fmt=1")).body.result).toBe("have it");
    for (const q of ["?fmt=0", "?fmt=3", "?fmt=x", "?fmt=1.5", "?fmt="]) expect(await post(part(lines(1)), q), q).toMatchObject({ status: 400, body: { why: "fmt: 1 or 2, the history format (1 when left out)" } });
  });

  it("a format-2 part replaces the format-1 part held for the same day even when shorter", async () => {
    await post(part(lines(3)));
    expect((await post(part(lines(1)), "?fmt=2")).body.result).toBe("replaced");
    expect(await count(k())).toBe(1);
    expect(rows()).toEqual([{ key: k(), fmt: 2, tx: 1 }]);
    expect(await read()).toEqual([k()]);
  });

  it("the same bytes sent again as format 2 are answered \"have it\" and held as format 2, nothing written", async () => {
    await post(part(lines(2)));
    objects.clear();
    expect((await post(part(lines(2)), "?fmt=2")).body.result).toBe("have it");
    expect(objects.size).toBe(0);
    expect(rows()).toEqual([{ key: k(), fmt: 2, tx: 2 }]);
  });

  it("a format-1 part never replaces a format-2 part, however long", async () => {
    await post(part(lines(1)), "?fmt=2");
    expect((await post(part(lines(4)))).body.result).toBe("newer held");
    expect((await post(part(lines(4)), "?fmt=1")).body.result).toBe("newer held");
    expect(await count(k())).toBe(1);
    expect(rows()).toEqual([{ key: k(), fmt: 2, tx: 1 }]);
  });

  it("between parts of one format the longer is kept, as before", async () => {
    await post(part(lines(2)), "?fmt=2");
    expect((await post(part(lines(1)), "?fmt=2")).body.result).toBe("longer held");
    expect((await post(part(lines(3)), "?fmt=2")).body.result).toBe("replaced");
    expect(await count(k())).toBe(3);
  });

  it("a complete split in format 2 retires a longer format-1 day split another way; a part-way one does not", async () => {
    await post(part(lines(4)));
    expect((await post(part(lines(1)), "?part=1&of=2&fmt=2")).body.result).toBe("stored");
    expect([...objects.keys()].sort()).toEqual([k(), k(".1of2")].sort());
    // A reader takes the complete format-1 day until the format-2 split is complete.
    expect(await read()).toEqual([k()]);
    expect((await post(part(lines(1)), "?part=2&of=2&fmt=2")).body.result).toBe("stored");
    expect([...objects.keys()].sort()).toEqual([k(".1of2"), k(".2of2")]);
    expect(rows().map((r) => r.key)).toEqual([k(".1of2"), k(".2of2")]);
    expect(await read()).toEqual([k(".1of2"), k(".2of2")]);
  });

  it("a complete format-1 split never retires a format-2 day, however long", async () => {
    await post(part(lines(1)), "?fmt=2");
    await post(part(lines(4)), "?part=1&of=2");
    await post(part(lines(4)), "?part=2&of=2");
    expect([...objects.keys()].sort()).toEqual([k(), k(".1of2"), k(".2of2")].sort());
    expect(await read()).toEqual([k()]);
  });

  it("a reader prefers the higher format among complete splits, then the most bytes; a split counts as its lowest part's format", () => {
    const held = (h: { key: string; raw: number; fmt?: number }[]) => splitToRead(h.map((x) => ({ ...x, owner: A })), A);
    expect(held([{ key: k(), raw: 5000, fmt: 1 }, { key: k(".1of2"), raw: 100, fmt: 2 }, { key: k(".2of2"), raw: 100, fmt: 2 }])).toEqual([k(".1of2"), k(".2of2")]);
    expect(held([{ key: k(), raw: 5000, fmt: 1 }, { key: k(".1of2"), raw: 100, fmt: 2 }, { key: k(".2of2"), raw: 100, fmt: 1 }, { key: k(".1of3"), raw: 9, fmt: 2 }])).toEqual([k()]);
    // Rows read before the format existed are format 1.
    expect(held([{ key: k(), raw: 5000 }, { key: k(".1of2"), raw: 100, fmt: 2 }, { key: k(".2of2"), raw: 100, fmt: 2 }])).toEqual([k(".1of2"), k(".2of2")]);
  });

  it("transmitting slots are counted at upload, over every line of the part", async () => {
    const tx = (t: number) => ({ t, tx: true, msg: "Q0ABC Q0TEST EN52", df: 1500 });
    await post(part([batch({ slots: [{ t: DAY_S + 60, dec: [] }, tx(DAY_S + 75), tx(DAY_S + 105)] }), batch({ band: "40m", dial: 7_074_000 }), batch({ band: "15m", dial: 21_074_000, slots: [{ t: DAY_S + 60, dec: [] }] })]), "?fmt=2");
    expect(rows()).toEqual([{ key: k(), fmt: 2, tx: 3 }]);
  });

  it("a removal sets aside every format, and its undo brings every format back", async () => {
    env.QUERY_TOKEN = "owner-token";
    const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
    subtle.timingSafeEqual ??= (a, b) => {
      const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
      return x.length === y.length && x.every((v, i) => v === y[i]);
    };
    env.OUTCOMES = { getByName: () => ({ setAside: async () => ({ outcomes: 0 }), undoSetAside: async () => ({ outcomes: 0 }), writeCardsWithheld: async () => {} }) };
    const removal = async (method: "POST" | "DELETE") => (await (await worker.fetch(new Request("https://api.example/v0/removal", { method, headers: { authorization: "Bearer owner-token" }, body: JSON.stringify({ call: "Q0TEST" }) }), env as never)).json()) as Record<string, unknown>;
    await post(part(lines(4)));
    await post(part(lines(1)), "?part=1&of=2&fmt=2");
    await post(part([batch({ slots: [{ t: DAY_S + 86_400, dec: [] }] })]), "?fmt=2");
    expect(await removal("POST")).toMatchObject({ history: 3 });
    expect(await read()).toEqual([]);
    expect((db.prepare("SELECT COUNT(*) AS n FROM history WHERE aside IS NULL").get() as { n: number }).n).toBe(0);
    expect(await removal("DELETE")).toMatchObject({ history: 3 });
    expect(await read()).toEqual([k()]);
    expect(rows().map((r) => [r.key, r.fmt])).toEqual([[k(".1of2"), 2], [k(), 1], [`heard/v1/history/Q0TEST/${A}/2022-03-02.gz`, 2]]);
  });

  it("a history table made before the format is given fmt and tx in place: its rows read as format 1, tx not counted", async () => {
    const old = new DatabaseSync(":memory:");
    old.prepare("CREATE TABLE history (key TEXT PRIMARY KEY, call TEXT NOT NULL, owner TEXT NOT NULL, hash TEXT NOT NULL, raw INTEGER NOT NULL, gz INTEGER NOT NULL, aside INTEGER)").all();
    old.prepare("INSERT INTO history (key, call, owner, hash, raw, gz, aside) VALUES (?, 'Q0TEST', ?, 'h', 10, 5, NULL)").all(k(), A);
    db = old;
    heard = new Heard(ctx() as never, env as never);
    // A second start finds the columns there and changes nothing.
    heard = new Heard(ctx() as never, env as never);
    expect(rows()).toEqual([{ key: k(), fmt: 1, tx: null }]);
    db.prepare("INSERT INTO history_owner (call, owner) VALUES ('Q0TEST', ?)").all(A);
    expect(await read()).toEqual([k()]);
    // And a format-2 part replaces it, shorter or not.
    expect((await post(part(lines(1)), "?fmt=2")).body.result).toBe("replaced");
  });
});
