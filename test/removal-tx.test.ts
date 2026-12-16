// Decision 215: a removal on request strips the transmission parts (msg, df, powerW, powerSrc)
// from the removed callsign's kept live decode records (heard/v1/live/), leaving what it heard;
// the parts are set aside for 30 days, so an undo within them puts them back. The object runs
// here on node:sqlite in place of its Durable Object storage, the bucket on a Map.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Heard, heardRoute, LIVE_FILES_AN_ALARM } = await import("../src/heard-object");
const { default: worker } = await import("../src/index");

// Node has no crypto.subtle.timingSafeEqual; the Workers runtime does.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const MINUTE = 60_000;
const DAY = 86_400_000;
const START = Date.UTC(2026, 11, 12, 10, 0, 30);
const nowS = () => Math.floor(Date.now() / 1000);
const slotT = (back = 0) => Math.floor(nowS() / 15) * 15 - 15 * (back + 1);
const SENT = ["msg", "df", "powerW", "powerSrc"];

/** A batch with one decoding slot and one transmitting slot carrying all four parts (or none). */
const batch = (call: string, parts = true, back = 0) => ({
  v: 1, kind: "heard", call, me: "EN52", app: "OSN Companion 0.5.0", src: "WSJT-X", band: "20m", dial: 14_074_000, mode: "FT8",
  slots: [
    { t: slotT(back + 1), dec: [{ df: 1234, snr: -12, dt: 0.3, msg: "CQ Q1XYZ FN31" }] },
    parts ? { t: slotT(back), tx: true, msg: `Q1XYZ ${call.split("/")[0]} EN52`, df: 1500, powerW: 50, powerSrc: "radio" } : { t: slotT(back), tx: true },
  ],
});

let db: DatabaseSync;
let alarmAt: number | null;
let objects: Map<string, Uint8Array>;
let io: { get: number; put: number; list: number };
let env: Record<string, unknown>;
let heard: InstanceType<typeof Heard>;

const ctx = () => ({
  storage: {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const rows = db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
        return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
      },
    },
    transactionSync: <T>(f: () => T) => f(),
    getAlarm: async () => alarmAt,
    setAlarm: async (t: number) => void (alarmAt = t),
    deleteAlarm: async () => void (alarmAt = null),
  },
  blockConcurrencyWhile: (f: () => Promise<void>) => f(),
});
const restart = () => void (heard = new Heard(ctx() as never, env as never));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  db = new DatabaseSync(":memory:");
  alarmAt = null;
  objects = new Map();
  io = { get: 0, put: 0, list: 0 };
  const bucket = {
    put: async (key: string, data: Uint8Array) => void (io.put++, objects.set(key, new Uint8Array(data))),
    get: async (key: string) => {
      io.get++;
      const data = objects.get(key);
      return data ? { body: new Blob([data]).stream() } : null;
    },
    list: async ({ prefix = "", startAfter = "", limit = 1000 }: { prefix?: string; startAfter?: string; limit?: number }) => {
      io.list++;
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && k > startAfter).sort();
      return { objects: keys.slice(0, limit).map((key) => ({ key })), truncated: keys.length > limit, cursor: undefined };
    },
    delete: async (keys: string | string[]) => void [keys].flat().forEach((k) => objects.delete(k)),
  };
  const outcomes = { setAside: async () => ({ outcomes: 0 }), undoSetAside: async () => ({ outcomes: 0 }), writeCardsWithheld: async () => {} };
  env = {
    HEARD_ON: "on",
    ARCHIVE: bucket,
    QUERY_TOKEN: "owner-token",
    OUTCOMES: { getByName: () => outcomes },
    HEARD: { getByName: (name: string) => (name === "heard" ? heard : { setHistoryAside: async () => 0, undoHistoryAside: async () => 0 }) },
  };
  restart();
});
afterEach(() => vi.useRealTimers());

const send = async (batches: unknown[], ip = "192.0.2.1") => {
  const r = await heardRoute(new Request("https://api.example/v0/heard", { method: "POST", body: JSON.stringify({ batches }), headers: { "cf-connecting-ip": ip } }), env as never);
  expect(r.status).toBe(200);
  expect(((await r.json()) as { accepted: number }).accepted).toBe(batches.length);
};
/** Runs every alarm due now or within `within` ms, as Cloudflare would, moving the clock there. */
const drain = async (within = MINUTE) => {
  const until = Date.now() + within;
  for (let i = 0; i < 1000 && alarmAt !== null && alarmAt <= until; i++) {
    vi.setSystemTime(Math.max(Date.now(), alarmAt));
    alarmAt = null;
    await heard.alarm();
  }
};
/** Sends, then lets the minute's file be written. */
const sendAndWrite = async (batches: unknown[], ip?: string) => {
  await send(batches, ip);
  await drain();
};
const text = async (key: string) => new Response(new Blob([objects.get(key)!]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
/** Every stored live line, as text, by file. */
async function files(): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const key of [...objects.keys()].filter((k) => k.startsWith("heard/v1/live/")).sort()) out.set(key, (await text(key)).split("\n").filter(Boolean));
  return out;
}
const linesOf = async (call: string) => [...(await files()).values()].flat().filter((l) => JSON.parse(l).call.split("/")[0] === call);
const partsIn = (line: string) => (JSON.parse(line).slots as Record<string, unknown>[]).flatMap((s) => SENT.filter((k) => k in s));
const removal = async (method: "POST" | "DELETE", call: string) => {
  const r = await worker.fetch(new Request("https://api.example/v0/removal", { method, headers: { authorization: "Bearer owner-token" }, body: JSON.stringify({ call }) }), env as never);
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};
/** The line as kept after a removal: the same, its slots without the four parts. */
const stripped = (line: string) => {
  const o = JSON.parse(line);
  o.slots = o.slots.map((s: Record<string, unknown>) => Object.fromEntries(Object.entries(s).filter(([k]) => !SENT.includes(k))));
  return JSON.stringify(o);
};

describe("promise 1: after a removal no kept live record of the callsign carries what it sent; the rest is untouched", () => {
  it("strips msg, df, powerW and powerSrc from every file, keeps what it heard and tx: true, and leaves other callsigns byte-identical", async () => {
    await sendAndWrite([batch("Q0TEST"), batch("Q0TEST/P", true, 2)]);
    await sendAndWrite([batch("Q1ABC")], "192.0.2.2");
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    await sendAndWrite([batch("Q0TEST")]);
    await send([batch("Q1ABC")], "192.0.2.2");
    // Still waiting in the object when the removal comes, written after it.
    await send([batch("Q0TEST", true, 3)]);
    const before = await files();
    expect(before.size).toBe(3);
    const mineBefore = await linesOf("Q0TEST");
    expect(mineBefore.every((l) => partsIn(l).length === 4)).toBe(true);
    const othersBefore = await linesOf("Q1ABC");

    const got = await removal("POST", "q0test");
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ history: 0 });
    await drain();

    const mine = await linesOf("Q0TEST");
    expect(mine).toHaveLength(4);
    expect(mine.flatMap(partsIn)).toEqual([]);
    expect(mine.slice(0, mineBefore.length)).toEqual(mineBefore.map(stripped));
    // What it heard, and that it transmitted, stay.
    for (const l of mine) expect(JSON.parse(l).slots[1]).toEqual({ t: expect.any(Number), tx: true });
    for (const l of mine) expect(JSON.parse(l).slots[0].dec).toEqual([{ df: 1234, snr: -12, dt: 0.3, msg: "CQ Q1XYZ FN31" }]);
    // Other operators' lines, in the same files, are the same bytes.
    expect((await linesOf("Q1ABC")).slice(0, othersBefore.length)).toEqual(othersBefore);
  });

  it("a batch sent after the removal keeps its parts", async () => {
    await sendAndWrite([batch("Q0TEST")]);
    await removal("POST", "Q0TEST");
    await drain();
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    await sendAndWrite([batch("Q0TEST")]);
    expect((await linesOf("Q0TEST")).map((l) => partsIn(l).length)).toEqual([0, 4]);
  });

  it("in one file, a line that came before the removal is stripped and one that came after keeps its parts", async () => {
    await send([batch("Q0TEST", true, 2)]);
    await removal("POST", "Q0TEST");
    vi.setSystemTime(Date.now() + 1000);
    await send([batch("Q0TEST", true, 0)]);
    await drain();
    expect((await files()).size).toBe(1);
    expect((await linesOf("Q0TEST")).map((l) => partsIn(l).length)).toEqual([0, 4]);
  });

  it("files written before this code (no index) are found by the one-time catch-up and stripped", async () => {
    // As written by the code before: a file of the day before, holding two callsigns.
    const old = [JSON.stringify({ at: START - DAY, from: "m", confirmed: false, ...batch("Q0TEST"), slots: [{ t: 1, tx: true, msg: "Q1XYZ Q0TEST EN52", df: 1500 }] }), JSON.stringify({ at: START - DAY, from: "n", confirmed: false, ...batch("Q1ABC") })];
    const key = `heard/v1/live/2026-12-11/${START - DAY}-1.gz`;
    objects.set(key, new Uint8Array(await new Response(new Blob([`${old.join("\n")}\n`]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer()));
    await removal("POST", "Q0TEST");
    await drain();
    expect(await files()).toEqual(new Map([[key, [stripped(old[0]!), old[1]!]]]));
  });
});

describe("promise 2: an undo within 30 days puts the parts back; after 30 days they are gone", () => {
  it("an undo restores every file byte for byte", async () => {
    await sendAndWrite([batch("Q0TEST"), batch("Q1ABC")]);
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    await sendAndWrite([batch("Q0TEST")]);
    const before = await files();
    await removal("POST", "Q0TEST");
    await drain();
    expect((await linesOf("Q0TEST")).flatMap(partsIn)).toEqual([]);
    vi.setSystemTime(Date.now() + 29 * DAY);
    const undo = await removal("DELETE", "Q0TEST");
    expect(undo.body).toMatchObject({ live: 2 });
    await drain();
    expect(await files()).toEqual(before);
    // And a second removal strips them again.
    await removal("POST", "Q0TEST");
    await drain();
    expect((await linesOf("Q0TEST")).flatMap(partsIn)).toEqual([]);
  });

  it("an undo sent before the strip has run leaves the files as they were", async () => {
    await sendAndWrite([batch("Q0TEST")]);
    const before = await files();
    await removal("POST", "Q0TEST");
    await removal("DELETE", "Q0TEST");
    await drain();
    expect(await files()).toEqual(before);
  });

  it("after 30 days the parts set aside are deleted, and an undo brings nothing back", async () => {
    await sendAndWrite([batch("Q0TEST")]);
    await removal("POST", "Q0TEST");
    await drain();
    expect((db.prepare("SELECT COUNT(*) AS n FROM live_aside").get() as { n: number }).n).toBe(1);
    vi.setSystemTime(Date.now() + 31 * DAY);
    await drain(31 * DAY);
    expect((db.prepare("SELECT COUNT(*) AS n FROM live_aside").get() as { n: number }).n).toBe(0);
    const undo = await removal("DELETE", "Q0TEST");
    expect(undo.body).toMatchObject({ live: 0 });
    await drain();
    expect((await linesOf("Q0TEST")).flatMap(partsIn)).toEqual([]);
  });

  it("an undo arriving while a stripped file is being written still gets the parts back", async () => {
    await sendAndWrite([batch("Q0TEST")]);
    const before = await files();
    await removal("POST", "Q0TEST");
    const bucket = env.ARCHIVE as { put: (k: string, d: Uint8Array) => Promise<void> };
    const put = bucket.put;
    bucket.put = async (k: string, d: Uint8Array) => {
      bucket.put = put;
      await removal("DELETE", "Q0TEST");
      return put(k, d);
    };
    await drain();
    expect(await files()).toEqual(before);
  });

  it("an undo sent 30 days after the removal brings nothing back, even before the deletion has run", async () => {
    await sendAndWrite([batch("Q0TEST")]);
    await removal("POST", "Q0TEST");
    await drain();
    vi.setSystemTime(Date.now() + 30 * DAY + 1);
    expect((await removal("DELETE", "Q0TEST")).body).toMatchObject({ live: 0 });
    await drain(0);
    expect((await linesOf("Q0TEST")).flatMap(partsIn)).toEqual([]);
  });

  it("an undo arriving while the alarm is between reading and writing a file still gets the parts back", async () => {
    await sendAndWrite([batch("Q0TEST")]);
    const before = await files();
    await removal("POST", "Q0TEST");
    const bucket = env.ARCHIVE as { get: (k: string) => Promise<unknown> };
    const get = bucket.get;
    bucket.get = async (k: string) => {
      const got = await get(k);
      bucket.get = get;
      await removal("DELETE", "Q0TEST");
      return got;
    };
    await drain();
    expect(await files()).toEqual(before);
  });
});

describe("promise 3: a removal of a callsign with no transmission parts changes nothing", () => {
  it("no file is read or written", async () => {
    await sendAndWrite([batch("Q0TEST", false), batch("Q1ABC")]);
    const before = await files();
    const writes = io.put;
    const reads = io.get;
    expect((await removal("POST", "Q0TEST")).body).toMatchObject({ live: 0 });
    await drain();
    expect(await files()).toEqual(before);
    expect([io.put - writes, io.get - reads]).toEqual([0, 0]);
  });
});

describe("promise 4: fast and bounded", () => {
  it("the request touches no file; the alarm reads only the callsign's files, a few at a time", async () => {
    // 60 minutes of files; the callsign sent its parts in 30 of them.
    for (let m = 0; m < 60; m++) {
      await sendAndWrite(m % 2 === 0 ? [batch("Q0TEST"), batch("Q1ABC")] : [batch("Q1ABC")]);
      vi.setSystemTime(Date.now() + MINUTE);
    }
    await drain(); // the catch-up: nothing written before this code
    const reads = io.get;
    const writes = io.put;
    const t0 = performance.now();
    const got = await removal("POST", "Q0TEST");
    const ms = performance.now() - t0;
    expect(got.body).toMatchObject({ live: 30 });
    expect([io.get - reads, io.put - writes]).toEqual([0, 0]);
    expect(ms).toBeLessThan(200);
    // One alarm takes at most LIVE_FILES_AN_ALARM files.
    vi.setSystemTime(alarmAt!);
    alarmAt = null;
    await heard.alarm();
    expect(io.get - reads).toBe(LIVE_FILES_AN_ALARM);
    await drain();
    expect([io.get - reads, io.put - writes]).toEqual([30, 30]);
    expect((await linesOf("Q0TEST")).flatMap(partsIn)).toEqual([]);
  });
});

describe("promise 5: nothing public changes", () => {
  it("POST /v0/heard answers as before, and only the owner's removal reply gains live", async () => {
    const r = await heardRoute(new Request("https://api.example/v0/heard", { method: "POST", body: JSON.stringify({ batches: [batch("Q0TEST")] }), headers: { "cf-connecting-ip": "192.0.2.1" } }), env as never);
    expect(await r.json()).toEqual({ accepted: 1, refused: [] });
    expect(Object.keys((await removal("POST", "Q0TEST")).body).sort()).toEqual(["history", "live", "outcomes"]);
    const anon = await worker.fetch(new Request("https://api.example/v0/removal", { method: "POST", body: JSON.stringify({ call: "Q0TEST" }) }), env as never);
    expect(anon.status).toBe(401);
  });
});

// The review's should-fixes (S1, S2, S3, S5).
const gz = async (text: string) => new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
/** `n` files as written by the code before this one, on the day before, each with a Q0TEST line with parts and a Q1ABC line. */
async function oldFiles(n: number): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < n; i++) {
    const at = START - DAY + i * MINUTE;
    const lines = [
      JSON.stringify({ at, from: "m", confirmed: false, ...batch("Q0TEST/P"), slots: [{ t: 15 * i, tx: true, msg: "Q1XYZ Q0TEST EN52", df: 1500 }] }),
      JSON.stringify({ at, from: "n", confirmed: false, ...batch("Q1ABC") }),
    ];
    const key = `heard/v1/live/2026-12-11/${at}-${i + 1}.gz`;
    objects.set(key, await gz(`${lines.join("\n")}\n`));
    out.set(key, lines);
  }
  return out;
}
const status = async () => {
  const r = await worker.fetch(new Request("https://api.example/v0/removals/live", { headers: { authorization: "Bearer owner-token" } }), env as never);
  return { status: r.status, body: (await r.json()) as { caughtUp: boolean; unreadable: { key: string; tries: number }[]; removals: { call: string; files: number; done: boolean }[] } };
};

describe("S1: a file that cannot be read stops nothing else", () => {
  it("in the strip: the others are stripped, the file is counted and logged by key only, and tried again later", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await sendAndWrite([batch("Q0TEST")]);
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    await sendAndWrite([batch("Q0TEST")]);
    const [bad, good] = [...objects.keys()].sort();
    const kept = objects.get(bad!)!;
    objects.set(bad!, new TextEncoder().encode("not gzip Q0TEST"));
    await removal("POST", "Q0TEST");
    await drain();
    expect(partsIn((await text(good!)).split("\n")[0]!)).toEqual([]);
    expect((await status()).body).toMatchObject({ unreadable: [{ key: bad, tries: 1 }], removals: [{ call: "Q0TEST", files: 1, done: false }] });
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).toContain(bad);
    expect(logged).not.toContain("Q0TEST");
    // Readable again: an hour later it is stripped too.
    objects.set(bad!, kept);
    await drain(2 * 60 * MINUTE);
    expect((await linesOf("Q0TEST")).flatMap(partsIn)).toEqual([]);
    expect((await status()).body).toMatchObject({ unreadable: [], removals: [{ call: "Q0TEST", files: 0, done: true }] });
    errors.mockRestore();
  });

  it("in the catch-up: the cursor moves past it, and the other old files are indexed and stripped", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const old = await oldFiles(3);
    const [, bad] = [...old.keys()];
    objects.set(bad!, new TextEncoder().encode("not gzip"));
    await removal("POST", "Q0TEST");
    await drain();
    for (const [key, lines] of old) if (key !== bad) expect((await text(key)).split("\n").filter(Boolean)).toEqual([stripped(lines[0]!), lines[1]!]);
    expect((await status()).body).toMatchObject({ caughtUp: true, unreadable: [{ key: bad }] });
    errors.mockRestore();
  });
});

describe("S2: the owner can see when a removal's strip has finished", () => {
  it("GET /v0/removals/live: files still to strip per callsign, done once none are left and the catch-up is through", async () => {
    await oldFiles(30);
    expect((await removal("POST", "Q0TEST")).status).toBe(200);
    expect((await status()).body).toMatchObject({ caughtUp: false, removals: [{ call: "Q0TEST", done: false }] });
    await drain();
    expect((await status()).body).toEqual({ caughtUp: true, unreadable: [], removals: [{ call: "Q0TEST", at: expect.any(Number), files: 0, done: true }], restoring: 0 });
    await removal("DELETE", "Q0TEST");
    expect((await status()).body).toMatchObject({ removals: [], restoring: 30 });
    await drain();
    expect((await status()).body).toMatchObject({ removals: [], restoring: 0 });
    const anon = await worker.fetch(new Request("https://api.example/v0/removals/live"), env as never);
    expect(anon.status).toBe(401);
  });
});

describe("S3: live work does not make the minute's file more often", () => {
  it("while the catch-up runs a second at a time, what came in is still written once, at the minute", async () => {
    await oldFiles(100);
    await send([batch("Q1ABC")], "192.0.2.2");
    await removal("POST", "Q0TEST");
    const today = () => [...objects.keys()].filter((k) => k.startsWith("heard/v1/live/2026-12-12/"));
    await drain(20_000);
    expect(today()).toEqual([]);
    await drain();
    expect(today()).toHaveLength(1);
  });
});

describe("S5: the review's two cases", () => {
  it("a removal arriving while a restored file is being written: stripped again, and a later undo restores all", async () => {
    await sendAndWrite([batch("Q0TEST"), batch("Q1ABC")]);
    const before = await files();
    await removal("POST", "Q0TEST");
    await drain();
    await removal("DELETE", "Q0TEST");
    const bucket = env.ARCHIVE as { put: (k: string, d: Uint8Array) => Promise<void> };
    const put = bucket.put;
    bucket.put = async (k: string, d: Uint8Array) => {
      bucket.put = put;
      vi.setSystemTime(Date.now() + 1);
      await removal("POST", "Q0TEST");
      return put(k, d);
    };
    await drain();
    expect((await linesOf("Q0TEST")).flatMap(partsIn)).toEqual([]);
    await removal("DELETE", "Q0TEST");
    await drain();
    expect(await files()).toEqual(before);
  });

  it("a catch-up over several pages, with a restart between alarms, resumes from its cursor and strips every old file", async () => {
    const old = await oldFiles(45);
    await removal("POST", "Q0TEST");
    vi.setSystemTime(alarmAt!);
    alarmAt = null;
    await heard.alarm();
    const read = io.get;
    expect(read).toBe(LIVE_FILES_AN_ALARM);
    restart();
    await drain();
    for (const [key, lines] of old) expect((await text(key)).split("\n").filter(Boolean)).toEqual([stripped(lines[0]!), lines[1]!]);
    // Each old file read once to index it and once to strip it: never again.
    expect(io.get).toBe(45 * 2);
  });
});
