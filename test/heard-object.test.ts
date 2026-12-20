// The heard record (decisions 160 and 167), step 2: the Heard object, POST
// /v0/heard, one gzipped object a minute in the osn-capture bucket, the limits and the off
// switch. The object runs here on node:sqlite in place of its Durable Object storage.
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Heard, heardRoute, HEARD_OFF_WHY } = await import("../src/heard-object");
const { default: worker } = await import("../src/index");
const { HEARD_BANDS_AT_ONCE, HEARD_CALL_PER_HOUR, HEARD_IP_PER_HOUR, HEARD_MAX_BATCHES } = await import("../src/heard");
const { refuseFirstPuts, throughRetries } = await import("./r2-flaky");

const MINUTE = 60_000;
/** 10:00:30 UTC: inside a minute, so the next flush is at 10:01:00. */
const START = Date.UTC(2026, 11, 12, 10, 0, 30);
const nowS = () => Math.floor(Date.now() / 1000);
/** The last whole FT8 slot before now, less `back` slots. */
const slotT = (back = 0) => Math.floor(nowS() / 15) * 15 - 15 * (back + 1);

const decode = (msg = "CQ Q0ABC EN52") => ({ df: 1234, snr: -12, dt: 0.3, msg });
const batch = (extra: Record<string, unknown> = {}) => ({
  v: 1, kind: "heard", call: "Q0TEST", me: "EN52", app: "OSN Companion 0.4.0", src: "WSJT-X", band: "20m", dial: 14_074_000, mode: "FT8",
  slots: [{ t: slotT(2), dec: [decode()] }, { t: slotT(1), tx: true }, { t: slotT(0), dec: [] }],
  ...extra,
});
const DIALS: Record<string, number> = { "160m": 1_840_000, "80m": 3_573_000, "40m": 7_074_000, "30m": 10_136_000, "20m": 14_074_000, "17m": 18_100_000, "15m": 21_074_000 };
const onBand = (band: string, extra: Record<string, unknown> = {}) => batch({ band, dial: DIALS[band], ...extra });

let db: DatabaseSync;
let alarmAt: number | null;
let objects: Map<string, Uint8Array>;
let putFails: "before" | "after" | null;
let env: { HEARD_ON?: string; ARCHIVE: unknown; HEARD: unknown };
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
/** A new object on the same storage, as after Cloudflare restarts it: memory gone, rows kept. */
const restart = async () => {
  heard = new Heard(ctx() as never, env as never);
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  db = new DatabaseSync(":memory:");
  alarmAt = null;
  objects = new Map();
  putFails = null;
  const bucket = {
    put: async (key: string, data: Uint8Array) => {
      if (putFails === "before") throw new Error("bucket down");
      objects.set(key, new Uint8Array(data));
      if (putFails === "after") throw new Error("lost the reply");
      return {};
    },
    // The live index's one-time catch-up (decision 215) lists the files written before it.
    list: async () => ({ objects: [], truncated: false }),
  };
  env = { HEARD_ON: "on", ARCHIVE: bucket, HEARD: { getByName: () => heard } };
  await restart();
});
afterEach(() => vi.useRealTimers());

const post = (body: unknown, ip = "192.0.2.1") =>
  heardRoute(new Request("https://api.example/v0/heard", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "cf-connecting-ip": ip } }), env as never);
const send = async (batches: unknown[], ip?: string) => {
  const r = await post({ batches }, ip);
  return { status: r.status, body: (await r.json()) as { accepted?: number; refused?: { i: number; why: string }[]; why?: string } };
};
/** Runs the alarm when it is due, as Cloudflare would, moving the clock there. */
const tick = async () => {
  if (alarmAt === null) return;
  vi.setSystemTime(Math.max(Date.now(), alarmAt));
  alarmAt = null;
  await heard.alarm();
};
async function lines(key: string): Promise<Record<string, unknown>[]> {
  const text = await new Response(new Blob([objects.get(key)!]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
  return text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
}
async function stored(): Promise<Record<string, unknown>[]> {
  const all: Record<string, unknown>[] = [];
  for (const key of [...objects.keys()].sort()) all.push(...(await lines(key)));
  return all;
}
const pending = () => (db.prepare("SELECT COUNT(*) AS n FROM pending").get() as { n: number }).n;

describe("promise 1: valid batches are taken, malformed ones refused with a reason", () => {
  it("a valid batch is accepted", async () => {
    expect(await send([batch()])).toEqual({ status: 200, body: { accepted: 1, refused: [] } });
  });

  it("a bad batch is refused by position with its reason, and the good ones are still taken", async () => {
    expect(await send([batch(), batch({ me: "EN52wa" }), batch({ mode: "WSPR" })])).toEqual({
      status: 200,
      body: { accepted: 1, refused: [{ i: 1, why: "me: must be a four-character locator" }, { i: 2, why: "mode: must be one of FT8, FT4" }] },
    });
  });

  it("a body that is not a list of batches, or too long, or not JSON, is refused whole", async () => {
    expect(await send(batch() as never)).toEqual({ status: 400, body: { accepted: 0, refused: [], why: "batches: must be a list" } });
    expect((await send(Array.from({ length: HEARD_MAX_BATCHES + 1 }, () => batch()))).body.why).toBe(`batches: at most ${HEARD_MAX_BATCHES} in one request`);
    const notJson = await post("{");
    expect([notJson.status, await notJson.json()]).toEqual([400, { why: "body is not JSON" }]);
    const big = await post({ batches: [], pad: "x".repeat(70_000) });
    expect(big.status).toBe(413);
  });

  it("only POST", async () => {
    const r = await heardRoute(new Request("https://api.example/v0/heard"), env as never);
    expect([r.status, r.headers.get("allow")]).toEqual([405, "POST"]);
  });
});

describe("promise 2: one gzipped object a minute; nothing acknowledged is lost", () => {
  it("nothing is written before the minute; then one object holds every batch of that minute", async () => {
    await send([batch(), onBand("40m")]);
    await send([batch({ call: "Q0ABC", me: "FN31" })], "192.0.2.2");
    expect(objects.size).toBe(0);
    expect(alarmAt).toBe(Date.UTC(2026, 11, 12, 10, 1, 0));
    await tick();
    // Named by the first batch's arrival (ms) and row, so a rewrite of the same batches lands on the same name.
    expect([...objects.keys()]).toEqual([`heard/v1/live/2026-12-12/${START}-1.gz`]);
    const got = await lines(`heard/v1/live/2026-12-12/${START}-1.gz`);
    expect(got.map((l) => [l.call, l.band])).toEqual([["Q0TEST", "20m"], ["Q0TEST", "40m"], ["Q0ABC", "20m"]]);
    expect(pending()).toBe(0);
  });

  it("a line is the batch as checked, with when it came and the address marker, never the address", async () => {
    const sent = batch({ me: "en52" });
    await send([sent]);
    await tick();
    const [line] = await stored();
    const { at, from, confirmed, ...rest } = line!;
    expect(at).toBe(START);
    expect(from).toMatch(/^[0-9a-f]{16}$/);
    expect(confirmed).toBe(false);
    expect(rest).toEqual({ ...sent, me: "EN52" });
    expect(JSON.stringify(line)).not.toContain("192.0.2.1");
  });

  it("each minute gets its own object, and a quiet minute none", async () => {
    await send([batch()]);
    await tick();
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    await send([batch({ slots: [{ t: slotT(0), dec: [decode("CQ Q0XYZ FN20")] }] })]);
    await tick();
    expect(objects.size).toBe(2);
    expect(alarmAt).toBeNull();
  });

  it("a restart before the minute loses nothing acknowledged", async () => {
    expect((await send([batch()])).body.accepted).toBe(1);
    await restart();
    await tick();
    expect((await stored()).map((l) => l.call)).toEqual(["Q0TEST"]);
  });

  it("a restart with no alarm set still writes what it holds once a batch comes", async () => {
    await send([batch()]);
    alarmAt = null; // as if the alarm were lost
    await restart();
    await send([onBand("40m")]);
    await tick();
    expect((await stored()).map((l) => l.band)).toEqual(["20m", "40m"]);
  });

  it("the bucket failing keeps the batches for the next minute", async () => {
    await send([batch()]);
    putFails = "before";
    await tick();
    expect(objects.size).toBe(0);
    expect(pending()).toBe(1);
    expect(alarmAt).not.toBeNull();
    putFails = null;
    await tick();
    expect((await stored()).length).toBe(1);
    expect(pending()).toBe(0);
  });

  it("R2's internal error (10001) once: the minute's file is put again a second later, under the same name, and nothing waits a minute", async () => {
    await send([batch()]);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    vi.setSystemTime(START);
    const { tries } = refuseFirstPuts(env.ARCHIVE as { put: (key: string, data: Uint8Array) => Promise<unknown> });
    await throughRetries(tick());
    expect(tries).toHaveLength(2);
    expect(tries[0]).toBe(tries[1]);
    expect([...objects.keys()]).toEqual([tries[0]]);
    expect((await stored()).length).toBe(1);
    expect(pending()).toBe(0);
  });

  it("a write that landed but was not confirmed is written again under the same name, not twice", async () => {
    await send([batch()]);
    putFails = "after";
    await tick();
    putFails = null;
    await restart();
    await tick();
    expect(objects.size).toBe(1);
    expect((await stored()).length).toBe(1);
  });

  it("a batch sent again (its reply lost) is stored once; new slots in it are kept", async () => {
    const first = batch();
    await send([first]);
    await send([first]);
    const more = batch({ slots: [...(first.slots as object[]), { t: slotT(0) + 15, dec: [decode("Q0ABC Q0XYZ -10")] }] });
    vi.setSystemTime(Date.now() + 20_000);
    expect((await send([more])).body.accepted).toBe(1);
    await tick();
    const got = await stored();
    expect(got.map((l) => (l.slots as unknown[]).length)).toEqual([3, 1]);
  });

  it("a repeat is caught across a restart before the minute", async () => {
    await send([batch()]);
    await restart();
    await send([batch()]);
    await tick();
    expect((await stored()).length).toBe(1);
  });

  it("a large store held through a bucket outage restarts with only the recent repeat keys, and still drains", async () => {
    // Rows from before the repeat window, as after a long outage: their keys are not reloaded.
    const old = db.prepare("INSERT INTO pending (at, lines, keys) VALUES (?, ?, ?)");
    const oldAt = START - 31 * MINUTE;
    for (let r = 0; r < 2000; r++) old.all(oldAt, `{"row":${r}}`, JSON.stringify(Array.from({ length: 50 }, (_, k) => `old-${r}-${k}`)));
    await send([batch()]);
    await restart();
    const inside = heard as unknown as { repeats: Map<string, number>; held: number };
    // Only the recent batch's three slots: memory on a restart does not grow with the store.
    expect(inside.repeats.size).toBe(3);
    expect(inside.held).toBe((db.prepare("SELECT SUM(LENGTH(lines)) AS n FROM pending").get() as { n: number }).n);
    // The recent repeat is still caught.
    await send([batch()]);
    await tick();
    expect(pending()).toBe(0);
    expect(inside.held).toBe(0);
    expect((await stored()).length).toBe(2001);
  });

  it("the same slot with other content, as from someone else claiming the callsign, is kept beside it", async () => {
    await send([batch()]);
    await send([batch({ slots: [{ t: slotT(2), dec: [decode("CQ Q0FAKE EN52")] }] })], "198.51.100.7");
    await tick();
    expect((await stored()).length).toBe(2);
  });
});

describe("promise 3: the limits", () => {
  it(`${HEARD_CALL_PER_HOUR} requests an hour from one callsign at one address; then 429 until the hour turns`, async () => {
    for (let i = 0; i < HEARD_CALL_PER_HOUR; i++) expect((await send([batch()])).status).toBe(200);
    const over = await send([batch(), batch({ call: "Q0ABC" })]);
    expect(over).toEqual({ status: 429, body: { accepted: 1, refused: [{ i: 0, why: `limit: ${HEARD_CALL_PER_HOUR} requests an hour from one callsign at one address` }], why: `limit: ${HEARD_CALL_PER_HOUR} requests an hour from one callsign at one address` } });
    // The same callsign from elsewhere is not held back by it.
    expect((await send([batch()], "192.0.2.9")).status).toBe(200);
    vi.setSystemTime(Date.UTC(2026, 11, 12, 11, 0, 0));
    expect((await send([batch()])).status).toBe(200);
  });

  it(`${HEARD_IP_PER_HOUR} requests an hour from one address, whatever the callsigns`, async () => {
    for (let i = 0; i < HEARD_IP_PER_HOUR; i++) expect((await send([batch({ call: `Q0A${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}` })])).status).toBe(200);
    const over = await send([batch({ call: "Q0NEW" })]);
    expect(over.status).toBe(429);
    expect(over.body.why).toBe(`limit: ${HEARD_IP_PER_HOUR} requests an hour from one address`);
    expect(over.body.accepted).toBe(0);
    expect((await send([batch()], "192.0.2.9")).status).toBe(200);
  });

  it("a request refused whole for its shape is not counted", async () => {
    for (let i = 0; i < HEARD_IP_PER_HOUR + 5; i++) await send("nope" as never);
    expect((await send([batch()])).status).toBe(200);
  });

  it(`${HEARD_BANDS_AT_ONCE} bands at once for one callsign at one address; a fifth waits until one has been quiet two minutes`, async () => {
    expect((await send(["160m", "80m", "40m", "20m"].map((b) => onBand(b)))).body).toEqual({ accepted: 4, refused: [] });
    const fifth = await send([onBand("17m"), onBand("20m")]);
    expect(fifth).toEqual({ status: 429, body: { accepted: 1, refused: [{ i: 0, why: `limit: ${HEARD_BANDS_AT_ONCE} bands at once from one callsign at one address` }], why: `limit: ${HEARD_BANDS_AT_ONCE} bands at once from one callsign at one address` } });
    expect((await send([onBand("17m", { call: "Q0ABC" })])).status).toBe(200);
    vi.setSystemTime(Date.now() + 2 * MINUTE + 1);
    expect((await send([onBand("17m")])).status).toBe(200);
  });
});

describe("Retry-After: each limit says when it frees", () => {
  const viaWorker = (body: unknown) =>
    worker.fetch(new Request("https://api.example/v0/heard", { method: "POST", body: JSON.stringify(body), headers: { "cf-connecting-ip": "192.0.2.1" } }), env as never);

  it("the hourly limits: until the clock hour turns", async () => {
    for (let i = 0; i < HEARD_CALL_PER_HOUR; i++) await send([batch()]);
    const r = await post({ batches: [batch()] });
    // 10:00:30 to 11:00:00.
    expect([r.status, r.headers.get("retry-after")]).toEqual([429, "3570"]);
    const w = await viaWorker({ batches: [batch()] });
    expect([w.status, w.headers.get("retry-after"), w.headers.get("access-control-expose-headers")]).toEqual([429, "3570", "Retry-After"]);
  });

  it("bands at once: until the band used longest ago has been quiet two minutes, not the hour", async () => {
    await send(["160m", "80m", "40m"].map((b) => onBand(b)));
    vi.setSystemTime(Date.now() + 20_000);
    await send([batch()]);
    vi.setSystemTime(Date.now() + 10_000);
    const r = await post({ batches: [onBand("17m")] });
    // The first three bands were last used 30 seconds ago: 90 seconds to go.
    expect([r.status, r.headers.get("retry-after")]).toEqual([429, "90"]);
    const w = await viaWorker({ batches: [onBand("17m")] });
    expect([w.status, w.headers.get("retry-after"), w.headers.get("access-control-expose-headers")]).toEqual([429, "90", "Retry-After"]);
    vi.setSystemTime(Date.now() + 90_000);
    expect((await send([onBand("17m")])).status).toBe(200);
  });
});

describe("promise 4: the off switch", () => {
  it("off unless HEARD_ON is exactly on: 503, the object never asked, nothing stored", async () => {
    for (const value of [undefined, "", "off", "ON", "true"]) {
      env.HEARD_ON = value;
      const asked = vi.spyOn(heard, "add");
      const r = await post({ batches: [batch()] });
      expect([r.status, await r.json()], String(value)).toEqual([503, { why: HEARD_OFF_WHY }]);
      expect(asked).not.toHaveBeenCalled();
    }
    expect(pending()).toBe(0);
    expect(objects.size).toBe(0);
  });

  it("the object itself takes nothing and writes nothing while off, and keeps what it acknowledged", async () => {
    await send([batch()]);
    env.HEARD_ON = "off";
    expect(await heard.add([onBand("40m")], "192.0.2.1")).toEqual({ accepted: 0, refused: [], error: { status: 503, why: HEARD_OFF_WHY } });
    await tick();
    expect(objects.size).toBe(0);
    expect(pending()).toBe(1);
    env.HEARD_ON = "on";
    await send([onBand("40m")]);
    await tick();
    expect((await stored()).map((l) => l.band)).toEqual(["20m", "40m"]);
  });
});

describe("promise 5: unconfirmed, and in no live product", () => {
  it("every stored line is marked unconfirmed", async () => {
    await send([batch(), onBand("40m"), batch({ call: "Q0ABC" })]);
    await tick();
    expect((await stored()).map((l) => l.confirmed)).toEqual([false, false, false]);
  });

  it("the object answers nothing back: it takes batches and writes them, no more", () => {
    const methods = Object.getOwnPropertyNames(Heard.prototype).filter((m) => m !== "constructor").sort();
    // addHistory takes one part of the history upload and says only what became of it;
    // setHistoryAside and undoHistoryAside, on a removal and its undo, answer only how many
    // parts they set aside or brought back; historyToRead names the stored parts a reader takes
    // as a callsign's day, never what they hold, and no route or live product calls it;
    // pastCallsOf, exportPastCalls and pastCallsCount give the past calls worked out from the
    // history to the owner's routes only (test/past-calls.test.ts, test/export-rows.test.ts); setLiveAside and undoLiveAside, on a removal
    // and its undo, answer only how many live files or lines they will change, and liveStatus
    // gives the owner's route how far that has got (decision 215). liveDecodesOf, exportDecodes,
    // historyPartsOf and historyPartHeld give the owner's copy of one callsign's records its
    // decodes, only behind the owner's token (legal audit P2-4.2, test/export-decodes.test.ts).
    // decodeCounts, historyHeld and historyPartHeld answer the owner alone (decision 203): counts with
    // no callsign, and the history parts held, for the owner's second copy (src/copy.ts).
    // uploadCounts gives the owner's GET /v0/counts the day's counts of uploads, no callsign
    // (test/owner-reads.test.ts). storage gives the owner's GET /v0/storage the object's size on
    // disk and rows per table, no callsign (test/storage.test.ts).
    expect(methods).toEqual(["add", "addHistory", "alarm", "decodeCounts", "exportDecodes", "exportPastCalls", "historyHeld", "historyPartHeld", "historyPartsOf", "historyToRead", "liveDecodesOf", "liveStatus", "pastCallsCount", "pastCallsOf", "setHistoryAside", "setLiveAside", "storage", "undoHistoryAside", "undoLiveAside", "uploadCounts"]);
  });

  it("no live product reads it: only the router and its own module name the Heard object or binding", () => {
    const users = readdirSync("src")
      .filter((f) => f.endsWith(".ts") && !["heard.ts", "heard-object.ts", "intake.ts"].includes(f))
      .filter((f) => /\.\/heard(-object)?"|\bHEARD\b/.test(readFileSync(`src/${f}`, "utf8")));
    // The history upload's route (src/heard-history.ts) only writes, as the live one does. The
    // owner's copy routes (src/copy.ts) read the parts held, behind the token, for the owner only.
    expect(users).toEqual(["copy.ts", "heard-history.ts", "index.ts"]);
    // The router only passes POST /v0/heard on, and a removal to the history's owner.
    const index = readFileSync("src/index.ts", "utf8");
    expect(index.match(/\bheardRoute\b|\bHEARD\b/g)).toEqual(["heardRoute", "heardRoute"]);
    expect(index.match(/\bsetHistoryAsideOf\b/g)).toEqual(["setHistoryAsideOf", "setHistoryAsideOf"]);
    // And the past calls to the owner's copy and count, each behind the owner's token.
    expect(index.match(/\bpastCalls(Of|PageOf|Count)\b/g)).toEqual(["pastCallsCount", "pastCallsOf", "pastCallsPageOf", "pastCallsOf", "pastCallsPageOf", "pastCallsCount"]);
    // And the decodes to the owner's copy (legal audit P2-4.2), behind the same token.
    expect(index.match(/\b(decodesOf|decodesPageOf|historyPartOf)\b/g)).toEqual(["decodesOf", "decodesPageOf", "historyPartOf", "decodesOf", "decodesPageOf", "historyPartOf"]);
    expect(index).not.toMatch(/historyToRead/);
  });
});
