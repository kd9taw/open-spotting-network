// Other modes on the feed (decision 204): every mode on the one connection, and the spots in
// modes the products do not take go to the bucket only. Every callsign here is made up (Q0).
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Spot } from "../src/spot";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
/** Every socket the bridge object opens, and the far end of the latest. */
let sockets: { host: string; port: number; sent: Uint8Array[] }[] = [];
let push: ((bytes: Uint8Array) => void) | undefined;
vi.mock("cloudflare:sockets", () => ({
  connect: (to: { hostname: string; port: number }) => {
    const s = { host: to.hostname, port: to.port, sent: [] as Uint8Array[] };
    sockets.push(s);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    push = (bytes) => stream.enqueue(bytes);
    return {
      opened: Promise.resolve(),
      readable: new ReadableStream({ start: (c) => void (stream = c) }),
      writable: new WritableStream({ write: (b) => void s.sent.push(b) }),
      close: async () => {},
    };
  },
}));

const { Bridge, MAX_ARCHIVE_BATCH, topicMatches } = await import("../src/bridge");
const { FeedBridge, MAX_ARCHIVE_PUTS, MAX_HELD_BATCHES } = await import("../src/feed-bridge");
const { gunzipSpots } = await import("../src/band-store");

const CONNACK = Uint8Array.from([0x20, 2, 0, 0]);
const SUBACK = Uint8Array.from([0x90, 3, 0, 1, 0]);
const PRODUCTS = ["pskr/filter/v2/+/FT8/#", "pskr/filter/v2/+/FT4/#"];
const ALL = ["pskr/filter/v2/#"];

/** The live configuration, as published in wrangler.jsonc. */
const vars = (() => {
  const text = readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "");
  return (JSON.parse(text) as { vars: Record<string, string> }).vars;
})();

function packetOf(header: number, body: number[]): Uint8Array {
  const len: number[] = [];
  let n = body.length;
  do {
    let d = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) d |= 0x80;
    len.push(d);
  } while (n > 0);
  return Uint8Array.from([header, ...len, ...body]);
}
const utf8 = new TextEncoder();
function publish(topic: string, payload: string): Uint8Array {
  const t = utf8.encode(topic);
  return packetOf(0x30, [t.length >> 8, t.length & 0xff, ...t, ...utf8.encode(payload)]);
}
let sq = 0;
/** One spot as the feed sends it, on the topic the feed would give it. */
function feedSpot(mode: string, band = "20m", t = 1_800_000_000, over: Record<string, unknown> = {}) {
  const o = { sq: ++sq, f: 14_074_000, b: band, md: mode, rp: -7, t, sc: "Q0AA", sl: "FN31pr12", sa: 291, rc: "Q0RB", rl: "JO22ab", ra: 230, ...over };
  return publish(`pskr/filter/v2/${band}/${mode}/Q0AA/Q0RB/FN31/JO22/291/230`, JSON.stringify(o));
}
const subscribed = (bytes: Uint8Array) => {
  // SUBSCRIBE: fixed header, packet id, then (length, filter, QoS) per filter.
  const out: string[] = [];
  let i = 2;
  while (bytes[i - 1]! & 0x80) i++;
  for (i += 2; i < bytes.length; ) {
    const n = (bytes[i]! << 8) | bytes[i + 1]!;
    out.push(new TextDecoder().decode(bytes.subarray(i + 2, i + 2 + n)));
    i += 3 + n;
  }
  return out;
};

describe("topic matching, as MQTT does it", () => {
  it("+ is one level, # the rest, anything else exactly", () => {
    expect(topicMatches("pskr/filter/v2/+/FT8/#", "pskr/filter/v2/20m/FT8/Q0AA/Q0RB/FN31/JO22/291/230")).toBe(true);
    expect(topicMatches("pskr/filter/v2/+/FT8/#", "pskr/filter/v2/20m/FT4/Q0AA/Q0RB/FN31/JO22/291/230")).toBe(false);
    expect(topicMatches("pskr/filter/v2/+/FT8/#", "pskr/filter/v2/20m/FT8X/Q0AA")).toBe(false);
    expect(topicMatches("pskr/filter/v2/+/FT8/#", "pskr/filter/v2raw/20m/FT8/Q0AA")).toBe(false);
    expect(topicMatches("pskr/filter/v2/#", "pskr/filter/v2/40m/CW/Q0AA")).toBe(true);
    expect(topicMatches("pskr/filter/v2/#", "pskr/filter/v2")).toBe(true);
    expect(topicMatches("a/+", "a/b/c")).toBe(false);
    expect(topicMatches("a/b", "a/b")).toBe(true);
  });
});

describe("the bridge with other modes on", () => {
  let now: number;
  let batches: Spot[][], archived: Spot[][], rows: unknown[], events: string[];
  let dials: number, sent: Uint8Array[], h: { onData(b: Uint8Array): void; onClose(reason: string): void } | undefined;

  beforeEach(() => {
    now = 1_800_000_000_000;
    batches = [];
    archived = [];
    rows = [];
    events = [];
    dials = 0;
    sent = [];
  });

  function make(archiveTopics?: string[]) {
    return new Bridge({
      dial: async (handlers) => {
        dials++;
        h = handlers;
        sent = [];
        return { write: (b) => void sent.push(b), close() {} };
      },
      now: () => now,
      random: () => 1,
      clientId: "osn-bridge-TEST-00000000",
      topics: PRODUCTS,
      archiveTopics,
      onBatch: (s) => void batches.push(s),
      onArchive: (s) => void archived.push(s),
      onMinute: (m) => void rows.push(structuredClone(m)),
      onEvent: (kind, detail) => void events.push(`${kind}: ${detail}`),
      onBackoff() {},
    });
  }
  async function connected(archiveTopics?: string[]) {
    const b = make(archiveTopics);
    await b.tick();
    h!.onData(CONNACK);
    h!.onData(SUBACK);
    return b;
  }

  it("promise 1: one connection, one SUBSCRIBE, carrying only the all-modes filter", async () => {
    const b = await connected(ALL);
    expect(dials).toBe(1);
    const subs = sent.filter((p) => p[0] === 0x82);
    expect(subs).toHaveLength(1);
    expect(subscribed(subs[0]!)).toEqual(ALL);
    expect(b.status().state).toBe("connected");
  });

  it("with no archive filters it subscribes to the products' filters, as before", async () => {
    await connected();
    expect(subscribed(sent.find((p) => p[0] === 0x82)!)).toEqual(PRODUCTS);
    await connected([]);
    expect(subscribed(sent.find((p) => p[0] === 0x82)!)).toEqual(PRODUCTS);
  });

  it("archive filters that do not cover the products' filters are not used: the products would lose spots", async () => {
    const b = new Bridge({
      dial: async (handlers) => {
        h = handlers;
        sent = [];
        return { write: (x) => void sent.push(x), close() {} };
      },
      now: () => now, random: () => 1, clientId: "c",
      topics: ["pskr/filter/v2raw_1pc/#"], archiveTopics: ALL,
      onBatch: (s) => void batches.push(s), onArchive: (s) => void archived.push(s),
      onMinute() {}, onEvent: (kind, detail) => void events.push(`${kind}: ${detail}`), onBackoff() {},
    });
    await b.tick();
    h!.onData(CONNACK);
    expect(subscribed(sent.find((p) => p[0] === 0x82)!)).toEqual(["pskr/filter/v2raw_1pc/#"]);
    expect(b.status().archive).toBeNull();
    expect(events).toContain("archive-off: pskr/filter/v2/# does not cover pskr/filter/v2raw_1pc/#");
  });

  it("promise 2: the FT8 and FT4 path is the same, spot for spot and row for row, whatever else arrives", async () => {
    // The same FT8 and FT4 publishes, with a duplicate and a malformed one among them; the
    // second bridge also gets other modes between them, malformed ones included.
    const ticks = Array.from({ length: 4 }, () => {
      const p = [feedSpot("FT8"), feedSpot("FT4", "40m"), feedSpot("FT8", "10m"), publish("pskr/filter/v2/20m/FT8/x", "{not json")];
      return [...p, p[0]!];
    });
    const others = () => [feedSpot("CW", "40m"), feedSpot("JS8"), feedSpot("WSPR", "30m"), feedSpot("PSK31"), publish("pskr/filter/v2/20m/CW/x", "{nope")];
    const runs: { batches: string; rows: string; totals: string; dedup: number }[] = [];
    for (const on of [false, true]) {
      batches = [];
      rows = [];
      now = 1_800_000_000_000;
      const b = await connected(on ? ALL : undefined);
      for (const products of ticks) {
        for (const p of products) {
          if (on) for (const o of others()) h!.onData(o);
          now += 1_000;
          h!.onData(p);
        }
        now += 30_000;
        await b.tick();
      }
      const s = b.status();
      runs.push({ batches: JSON.stringify(batches), rows: JSON.stringify(rows), totals: JSON.stringify(s.totals), dedup: s.dedupSize });
    }
    expect(runs[1]).toEqual(runs[0]);
    expect(JSON.parse(runs[0]!.batches).flat()).toHaveLength(12);
  });

  it("promise 3: a spot in another mode goes to the archive only, coarsened like the capture, and is counted apart", async () => {
    const b = await connected(ALL);
    h!.onData(feedSpot("FT8"));
    h!.onData(feedSpot("CW", "40m"));
    h!.onData(feedSpot("JS8", "20m"));
    h!.onData(publish("pskr/filter/v2/20m/CW/x", "{nope"));
    now += 30_000;
    await b.tick();
    expect(batches.flat().map((s) => s.mode)).toEqual(["FT8"]);
    expect(archived.flat().map((s) => s.mode)).toEqual(["CW", "JS8"]);
    expect(archived.flat()[0]!.senderGrid).toBe("FN31pr");
    const row = rows.at(-1) as { spots: number; malformed: number };
    expect([row.spots, row.malformed]).toEqual([1, 0]);
    expect(b.status().totals).toEqual({ spots: 1, duplicates: 0, malformed: 0 });
    expect(b.status().archive).toEqual({ topics: ALL, spots: 2, malformed: 1, dropped: 0 });
  });

  it("after a drop it backs off, dials again and subscribes to every mode again, still sorting by topic", async () => {
    const b = await connected(ALL);
    h!.onClose("reset by peer");
    expect(b.status().state).toBe("idle");
    while (dials < 2) {
      now = b.nextTickAt();
      await b.tick();
    }
    expect(now - 1_800_000_000_000).toBeGreaterThanOrEqual(5_000); // the backoff, not at once
    h!.onData(CONNACK);
    expect(sent.filter((p) => p[0] === 0x82).map(subscribed)).toEqual([ALL]);
    h!.onData(SUBACK);
    expect(b.status().state).toBe("connected");
    expect(events.filter((e) => e.startsWith("connected"))).toEqual([`connected: ${ALL[0]}`, `connected: ${ALL[0]}`]);
    batches = [];
    archived = [];
    h!.onData(feedSpot("FT4"));
    h!.onData(feedSpot("CW", "40m"));
    now += 30_000;
    await b.tick();
    expect(batches.flat().map((s) => s.mode)).toEqual(["FT4"]);
    expect(archived.flat().map((s) => s.mode)).toEqual(["CW"]);
  });

  it("with other modes off nothing is archived and the status has no archive part", async () => {
    const b = await connected();
    h!.onData(feedSpot("FT8"));
    now += 30_000;
    await b.tick();
    expect(archived).toEqual([]);
    expect(b.status().archive).toBeNull();
  });

  it("promise 4: a burst holds at most MAX_ARCHIVE_BATCH spots until the tick; the rest are counted as dropped, with one event", async () => {
    const b = await connected(ALL);
    const burst = MAX_ARCHIVE_BATCH + 500;
    for (let i = 0; i < burst; i++) h!.onData(feedSpot("CW", "40m"));
    h!.onData(feedSpot("FT8"));
    expect(b.status().archive).toMatchObject({ spots: MAX_ARCHIVE_BATCH, dropped: 500 });
    now += 30_000;
    await b.tick();
    expect(archived).toHaveLength(1);
    expect(archived[0]).toHaveLength(MAX_ARCHIVE_BATCH);
    expect(batches.flat()).toHaveLength(1); // the products lose nothing
    expect(events.filter((e) => e.startsWith("archive-full"))).toHaveLength(1);
    // The next tick starts empty again.
    for (let i = 0; i < 10; i++) h!.onData(feedSpot("CW", "40m"));
    now += 30_000;
    await b.tick();
    expect(archived[1]).toHaveLength(10);
  });
});

describe("the bridge object with other modes on", () => {
  let db: DatabaseSync;
  let puts: { key: string; data: Uint8Array }[];
  let hold: Promise<void> | undefined;
  /** Whether the bucket refuses other-mode objects. */
  let failOthers = false;
  /** Errors the bucket gives other-mode puts, one per attempt, before it takes them. */
  let refuse: string[] = [];
  /** Every attempt to put an other-mode object, taken or refused. */
  let attempts = 0;
  /** The same for capture rows. */
  let refuseCapture: string[] = [];
  let captureAttempts = 0;
  /** What a put waits for, by its key. */
  let onPut: ((key: string) => Promise<void> | undefined) | undefined;
  const START = Date.UTC(2027, 0, 15, 8);
  type Inside = { storing: Promise<void>; archiveOthers(spots: Spot[]): void; store: { stats(): { ringSpots: number } } };
  let feed: InstanceType<typeof FeedBridge>;
  const inside = () => feed as unknown as Inside;

  function ctxOver() {
    const sql = {
      databaseSize: 0,
      exec(query: string, ...bindings: unknown[]) {
        const args = bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b)) as never[];
        const rows = db.prepare(query).all(...args) as Record<string, unknown>[];
        return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
      },
    };
    const kv = new Map<string, unknown>();
    return {
      storage: { sql, kv: { get: (k: string) => kv.get(k), put: (k: string, v: unknown) => void kv.set(k, v) }, sync: async () => {}, getAlarm: async () => null, setAlarm: async () => {} },
      blockConcurrencyWhile: (f: () => Promise<void>) => f(),
    };
  }
  async function start(over: Record<string, string> = {}) {
    const ARCHIVE = {
      put: async (key: string, data: Uint8Array) => {
        if (key.startsWith("other-modes/")) attempts++;
        const noCapture = key.startsWith("capture/") && (captureAttempts++, refuseCapture.shift());
        if (noCapture) throw new Error(noCapture);
        if (failOthers && key.startsWith("other-modes/")) throw new Error("bucket down");
        const no = key.startsWith("other-modes/") && refuse.shift();
        if (no) throw new Error(no);
        puts.push({ key, data });
        await hold;
        await onPut?.(key);
      },
      get: async () => null,
    };
    feed = new FeedBridge(ctxOver() as never, { ARCHIVE, ...vars, CLIENT_CONTACT: "TEST", FEED_HOST: "127.0.0.1", FEED_PORT: "9", FEED_TLS: "off", ...over } as never);
    await inside().storing;
  }
  const settle = () => new Promise((r) => setTimeout(r, 5));
  /** Waits for what the bucket's work leads to, however long a loaded machine takes (no fixed sleep). */
  const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 0 });
  const archiving = () => (inside() as unknown as { archiving: number }).archiving;
  const INTERNAL = "put: We encountered an internal error. Please try again. (10001)";

  beforeEach(async () => {
    vi.useFakeTimers({ now: START, toFake: ["Date"] });
    db = new DatabaseSync(":memory:");
    puts = [];
    hold = undefined;
    failOthers = false;
    refuse = [];
    attempts = 0;
    refuseCapture = [];
    captureAttempts = 0;
    onPut = undefined;
    sockets = [];
  });
  afterEach(() => vi.useRealTimers());

  it("the published configuration takes the products from FT8 and FT4 and subscribes once to every mode", () => {
    expect(vars.FEED_TOPICS).toBe(PRODUCTS.join(","));
    expect(vars.FEED_ARCHIVE_TOPICS).toBe(ALL.join(","));
  });

  it("promise 1 and 3 end to end: one socket, every mode subscribed; other modes reach other-modes/ only, FT8 the capture", async () => {
    await start();
    await feed.alarm(); // dials
    await settle();
    push!(CONNACK);
    push!(SUBACK);
    await settle();
    expect(sockets).toHaveLength(1);
    const subs = sockets[0]!.sent.filter((p) => p[0] === 0x82);
    expect(subs.map(subscribed)).toEqual([ALL]);
    push!(feedSpot("FT8", "20m", START / 1000));
    push!(feedSpot("CW", "40m", START / 1000));
    push!(feedSpot("RTTY", "20m", START / 1000));
    await settle();
    vi.setSystemTime(START + 30_000);
    await feed.alarm();
    await inside().storing;
    await settle();
    expect(sockets).toHaveLength(1);
    const capture = puts.filter((p) => p.key.startsWith("capture/"));
    const others = puts.filter((p) => p.key.startsWith("other-modes/"));
    expect(capture.length + others.length).toBe(puts.length);
    expect((await Promise.all(capture.map((p) => gunzipSpots(p.data)))).flat().map((s) => s.mode)).toEqual(["FT8"]);
    expect(others.map((p) => p.key)).toEqual([`other-modes/2027-01-15/${START + 30_000}.gz`]);
    expect((await gunzipSpots(others[0]!.data)).map((s) => s.mode)).toEqual(["CW", "RTTY"]);
    expect(inside().store.stats().ringSpots).toBe(1);
    expect(db.prepare("SELECT SUM(spots) AS n FROM capture").get()).toEqual({ n: 1 });
  });

  it("with FEED_ARCHIVE_TOPICS empty the subscription is the products' filters, as before", async () => {
    await start({ FEED_ARCHIVE_TOPICS: "" });
    await feed.alarm();
    await settle();
    push!(CONNACK);
    await settle();
    expect(sockets[0]!.sent.filter((p) => p[0] === 0x82).map(subscribed)).toEqual([PRODUCTS]);
  });

  it("promise 4: a slow bucket holds at most MAX_ARCHIVE_PUTS batches; later ones are dropped and said once", async () => {
    await start();
    let release!: () => void;
    hold = new Promise((r) => (release = r));
    const spot = { sq: 1, freqHz: 7_030_000, band: "40m", mode: "CW", snrDb: 12, rxTime: START / 1000, senderCall: "Q0AA", senderGrid: "FN31", senderDxcc: 291, receiverCall: "Q0RB", receiverGrid: "JO22", receiverDxcc: 230 };
    for (let i = 0; i < MAX_ARCHIVE_PUTS + 3; i++) {
      vi.setSystemTime(START + i * 30_000);
      inside().archiveOthers([spot]);
      if (i < MAX_ARCHIVE_PUTS) await until(() => expect(puts).toHaveLength(i + 1));
    }
    expect(puts).toHaveLength(MAX_ARCHIVE_PUTS);
    expect(feed.status().live!.archive).toMatchObject({ behind: 3, failed: 0 });
    const said = db.prepare("SELECT detail FROM events WHERE kind = 'archive-behind'").all();
    expect(said).toHaveLength(1);
    release();
    await until(() => expect(archiving()).toBe(0));
    vi.setSystemTime(START + 10 * 30_000);
    inside().archiveOthers([spot]);
    await until(() => expect(puts).toHaveLength(MAX_ARCHIVE_PUTS + 1));
  });

  it("a failing bucket costs other-mode spots only: FT8 and FT4 go on into memory and the capture, the loss is counted and said once", async () => {
    failOthers = true;
    await start();
    await feed.alarm();
    await settle();
    push!(CONNACK);
    push!(SUBACK);
    await settle();
    const tick = async (...publishes: Uint8Array[]) => {
      for (const p of publishes) push!(p);
      await settle();
      vi.setSystemTime(Date.now() + 30_000);
      await feed.alarm();
      await inside().storing;
      await until(() => expect(archiving()).toBe(0));
    };
    for (let i = 0; i < 5; i++) {
      const t = Math.floor(Date.now() / 1000);
      await tick(feedSpot("FT8", "20m", t), feedSpot("CW", "40m", t), feedSpot("JS8", "20m", t));
    }
    expect(inside().store.stats().ringSpots).toBe(5);
    expect(puts.filter((p) => p.key.startsWith("capture/"))).toHaveLength(5);
    expect(puts.filter((p) => p.key.startsWith("other-modes/"))).toHaveLength(0);
    expect(feed.status().live!.archive).toMatchObject({ spots: 10, behind: 0, failed: 10 });
    expect(db.prepare("SELECT detail FROM events WHERE kind = 'archive-failed'").all()).toEqual([{ detail: "other modes: bucket down" }]);
    expect((inside() as unknown as { archiving: number }).archiving).toBe(0);
    failOthers = false;
    await tick(feedSpot("CW", "40m", Math.floor(Date.now() / 1000)));
    expect(puts.filter((p) => p.key.startsWith("other-modes/"))).toHaveLength(1);
    expect(feed.status().live!.archive).toMatchObject({ spots: 11, failed: 10 });
    expect(sockets).toHaveLength(1);
    expect(attempts).toBe(6);
  });

  const SPOT = { sq: 1, freqHz: 7_030_000, band: "40m", mode: "CW", snrDb: 12, rxTime: START / 1000, senderCall: "Q0AA", senderGrid: "FN31", senderDxcc: 291, receiverCall: "Q0RB", receiverGrid: "JO22", receiverDxcc: 230 };

  it("R2's internal error (10001) once: the batch is put again a second later, holding its slot meanwhile, and nothing is lost", async () => {
    await start();
    vi.useFakeTimers({ now: START, toFake: ["Date", "setTimeout"] });
    refuse = [INTERNAL];
    inside().archiveOthers([SPOT]);
    await until(() => expect(attempts).toBe(1));
    expect(archiving()).toBe(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => expect(archiving()).toBe(0));
    expect(attempts).toBe(2);
    expect(puts.map((p) => p.key)).toEqual([`other-modes/2027-01-15/${START}.gz`]);
    expect(feed.status().live!.archive).toMatchObject({ behind: 0, failed: 0 });
    expect(db.prepare("SELECT detail FROM events WHERE kind = 'archive-failed'").all()).toEqual([]);
  });

  /** Hands on a batch of `n` spots at START + `i` ticks and lets its two tries, a second apart, end. */
  async function others(i: number, n = 1) {
    vi.setSystemTime(START + i * 30_000);
    inside().archiveOthers(Array.from({ length: n }, () => ({ ...SPOT, sq: i })));
    await ended(() => archiving() === 0 && !retrying());
  }
  /** Runs the clock on until `done`: compression ends in its own time, the retry's wait on the clock. */
  async function ended(done: () => boolean) {
    await until(async () => {
      await vi.advanceTimersByTimeAsync(100);
      expect(done()).toBe(true);
    });
  }
  const retrying = () => (inside() as unknown as { retrying: boolean }).retrying;
  const archive = () => feed.status().live!.archive;
  const events = (kind: string) => (db.prepare("SELECT detail FROM events WHERE kind = ? ORDER BY id").all(kind) as { detail: string }[]).map((e) => e.detail);
  const otherKey = (i: number, day = "2027-01-15") => `other-modes/${day}/${START + i * 30_000}.gz`;
  const refusals = (n: number) => Array.from({ length: n }, () => INTERNAL);

  it("R2's internal error (10001) twice: the batch is held, not lost, and goes in after the next batch under its own name", async () => {
    await start();
    vi.useFakeTimers({ now: START, toFake: ["Date", "setTimeout"] });
    refuse = refusals(2);
    await others(0, 2);
    expect([attempts, puts.length]).toEqual([2, 0]);
    expect(archive()).toMatchObject({ behind: 0, failed: 0, held: 1 });
    expect(events("archive-held")).toEqual([`other modes: ${INTERNAL}`]);
    expect(events("archive-failed")).toEqual([]);
    await others(1);
    expect(puts.map((p) => p.key)).toEqual([otherKey(1), otherKey(0)]);
    expect(await gunzipSpots(puts[1]!.data)).toEqual([{ ...SPOT, sq: 0 }, { ...SPOT, sq: 0 }]);
    expect(archive()).toMatchObject({ behind: 0, failed: 0, held: 0 });
    await others(2);
    expect(puts).toHaveLength(3); // each file once
  });

  it("a batch held over midnight keeps the folder of its own day", async () => {
    await start();
    const last = (Date.UTC(2027, 0, 16) - START) / 30_000 - 1;
    vi.useFakeTimers({ now: START, toFake: ["Date", "setTimeout"] });
    refuse = refusals(2);
    await others(last);
    await others(last + 1);
    expect(puts.map((p) => p.key)).toEqual([otherKey(last + 1, "2027-01-16"), otherKey(last)]);
  });

  it("a bucket that refuses for longer: MAX_HELD_BATCHES are held, the oldest given up and counted, and no more is tried than the new batch", async () => {
    await start();
    vi.useFakeTimers({ now: START, toFake: ["Date", "setTimeout"] });
    const n = MAX_HELD_BATCHES + 3;
    refuse = refusals(2 * n);
    // Batch i has i + 1 spots, so the count says which were given up.
    for (let i = 0; i < n; i++) {
      await others(i, i + 1);
      if (i === MAX_HELD_BATCHES - 1) expect(archive()).toMatchObject({ failed: 0, held: MAX_HELD_BATCHES });
    }
    expect([attempts, puts.length]).toEqual([2 * n, 0]);
    expect(archive()).toMatchObject({ behind: 0, failed: 1 + 2 + 3, held: MAX_HELD_BATCHES });
    expect(events("archive-held")).toHaveLength(1);
    expect(events("archive-failed")).toHaveLength(1);
    await others(n);
    expect(puts.map((p) => p.key)).toEqual([otherKey(n), ...Array.from({ length: MAX_HELD_BATCHES }, (_, k) => otherKey(3 + k))]);
    expect(archive()).toMatchObject({ failed: 6, held: 0 });
  });

  it("a held batch refused again stays first in line, and the others wait for the next batch", async () => {
    await start();
    vi.useFakeTimers({ now: START, toFake: ["Date", "setTimeout"] });
    refuse = refusals(4);
    await others(0);
    await others(1);
    refuse = ["", INTERNAL]; // the new batch goes in, the first held one does not
    await others(2);
    expect(puts.map((p) => p.key)).toEqual([otherKey(2)]);
    expect(attempts).toBe(6);
    expect(archive()).toMatchObject({ failed: 0, held: 2 });
    await others(3);
    expect(puts.map((p) => p.key)).toEqual([2, 3, 0, 1].map((i) => otherKey(i)));
  });

  it("a held batch refused with another error is given up and counted", async () => {
    await start();
    vi.useFakeTimers({ now: START, toFake: ["Date", "setTimeout"] });
    refuse = refusals(2);
    await others(0, 5);
    refuse = ["", "put: no such bucket (10006)"];
    await others(1);
    expect(archive()).toMatchObject({ failed: 5, held: 0 });
    expect(events("archive-failed")).toEqual(["other modes: put: no such bucket (10006)"]);
  });

  it("a slow retry takes no slot from new batches, and only one runs at a time", async () => {
    await start();
    vi.useFakeTimers({ now: START, toFake: ["Date", "setTimeout"] });
    refuse = refusals(4);
    await others(0);
    await others(1);
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    onPut = (key) => (key === otherKey(0) ? slow : undefined);
    const send = async (i: number) => {
      vi.setSystemTime(START + i * 30_000);
      inside().archiveOthers([SPOT]);
      await ended(() => archiving() === 0);
    };
    for (let i = 2; i < 6; i++) await send(i);
    expect(puts.map((p) => p.key)).toEqual([2, 0, 3, 4, 5].map((i) => otherKey(i)));
    expect(archive()).toMatchObject({ behind: 0, failed: 0 });
    release();
    await ended(() => !retrying());
    expect(puts.map((p) => p.key)).toEqual([2, 0, 3, 4, 5, 1].map((i) => otherKey(i)));
  });

  /** Starts the object on a clock that only `ended` moves: the store keeps the clock it was made with. */
  async function startAt(i: number) {
    vi.useFakeTimers({ now: START + i * 30_000, toFake: ["Date", "setTimeout"] });
    let done = false;
    void start().finally(() => (done = true));
    await ended(() => done);
  }
  /** Stores one FT8 batch at START + `i` ticks and lets its bucket copy, and any retry, end. */
  async function ft8(i: number) {
    vi.setSystemTime(START + i * 30_000);
    let done = false;
    void (inside().store as unknown as { add(spots: Spot[]): Promise<void> }).add([{ ...SPOT, sq: i, mode: "FT8", band: "20m" }]).finally(() => (done = true));
    await ended(() => done && !retrying() && (puts.some((p) => p.key === captureKey(i)) || db.prepare("SELECT 1 FROM uncopied WHERE at = ?").all(START + i * 30_000).length > 0));
  }
  const captureKey = (i: number) => `capture/2027-01-15/${START + i * 30_000}.gz`;
  const uncopied = () => feed.status().store.uncopiedRows;

  it("capture rows refused for an hour are all copied from the object's own store once the bucket takes files, each under its own name", async () => {
    await startAt(0);
    refuseCapture = refusals(2 * 120);
    for (let i = 0; i < 120; i++) await ft8(i);
    expect([captureAttempts, puts.length, uncopied()]).toEqual([240, 0, 120]);
    await ft8(120);
    expect(puts.map((p) => p.key)).toEqual([captureKey(120), ...Array.from({ length: 120 }, (_, i) => captureKey(i))]);
    expect((await gunzipSpots(puts[8]!.data)).map((s) => s.sq)).toEqual([7]);
    expect(uncopied()).toBe(0);
  }, 60_000);

  it("refused capture rows are still copied after a restart", async () => {
    await startAt(0);
    refuseCapture = refusals(2);
    await ft8(0);
    await startAt(1);
    expect(uncopied()).toBe(1);
    await ft8(1);
    expect(puts.map((p) => p.key)).toEqual([captureKey(1), captureKey(0)]);
  });

  it("a noted capture row refused again keeps its note, and is copied after a later batch", async () => {
    await startAt(0);
    refuseCapture = refusals(2);
    await ft8(0);
    refuseCapture = ["", INTERNAL]; // the new row goes in, the noted one does not
    await ft8(1);
    expect(puts.map((p) => p.key)).toEqual([captureKey(1)]);
    expect([captureAttempts, uncopied()]).toEqual([4, 1]);
    await ft8(2);
    expect(puts.map((p) => p.key)).toEqual([1, 2, 0].map(captureKey));
    expect(uncopied()).toBe(0);
  });

  it("a capture row refused with another error is said, not noted, and not tried again", async () => {
    await startAt(0);
    refuseCapture = ["put: no such bucket (10006)"];
    void (inside().store as unknown as { add(spots: Spot[]): Promise<void> }).add([{ ...SPOT, mode: "FT8", band: "20m" }]);
    await ended(() => events("archive-failed").length > 0);
    expect([captureAttempts, uncopied()]).toEqual([1, 0]);
    await ft8(1);
    expect(puts.map((p) => p.key)).toEqual([captureKey(1)]);
  });

  it("a refused capture row that has left the object's own store is let go, and the next is copied", async () => {
    await startAt(0);
    refuseCapture = refusals(4);
    await ft8(0);
    await ft8(1);
    db.prepare("DELETE FROM capture WHERE at = ?").all(START);
    await ft8(2);
    expect(puts.map((p) => p.key)).toEqual([captureKey(2), captureKey(1)]);
    expect(uncopied()).toBe(0);
  });

  it("a capture row refused with R2's internal error (10001) once is put again a second later, and the spots are held", async () => {
    await start();
    vi.useFakeTimers({ now: START, toFake: ["Date", "setTimeout"] });
    refuseCapture = [INTERNAL];
    const store = (inside().store as unknown as { add(spots: Spot[]): Promise<void>; stats(): { ringSpots: number } });
    // Not awaited yet: the place snapshot the add saves waits on a timer too.
    const adding = store.add([{ ...SPOT, mode: "FT8", freqHz: 14_074_000, band: "20m" }]);
    await until(() => expect(captureAttempts).toBe(1));
    await vi.advanceTimersByTimeAsync(999);
    expect(captureAttempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => expect(puts.filter((p) => p.key.startsWith("capture/"))).toHaveLength(1));
    expect(captureAttempts).toBe(2);
    // The snapshot's timer may be set after the second above has passed: the clock runs on until the add ends.
    let ended = false;
    const end = () => void (ended = true);
    void adding.then(end, end);
    while (!ended) await vi.advanceTimersByTimeAsync(1);
    await adding;
    expect(store.stats().ringSpots).toBe(1);
    expect(puts[0]!.key).toBe(`capture/2027-01-15/${START}.gz`);
    expect((await gunzipSpots(puts[0]!.data)).map((s) => s.mode)).toEqual(["FT8"]);
    expect(db.prepare("SELECT detail FROM events WHERE kind = 'archive-failed'").all()).toEqual([]);
  });

  it("any other bucket error is not retried", async () => {
    await start();
    refuse = ["put: Your proposed upload exceeds the maximum allowed object size. (100100)"];
    inside().archiveOthers([SPOT]);
    await until(() => expect(archiving()).toBe(0));
    expect(attempts).toBe(1);
    expect(feed.status().live!.archive).toMatchObject({ failed: 1 });
  });
});
