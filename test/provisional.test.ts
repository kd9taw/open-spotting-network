// The station report card's provisional figures (decision 170 (4), the design's section 2
// step 3): a newcomer, a station the last daily run never saw, gets a sending figure at 10+
// receivers from the 15-minute cron, applying the daily run's frozen offsets; the daily card
// replaces it at the next daily run. Every callsign here is made up (Q prefix).
import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Shard, StoredStation } from "../src/cards";
import type { FrozenJson } from "../src/provisional";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

// The one part of Node's process this file uses: the project has no @types/node.
declare const process: { cpuUsage(since?: { user: number; system: number }): { user: number; system: number } };

const C = await import("../src/cards");
const N = await import("../src/bands-now");
const P = await import("../src/provisional");
const SM = await import("../src/station-model");
const { default: worker } = await import("../src/index");
const { ATTRIBUTION, PUBLIC } = await import("../src/intake");
const { valid } = await import("./json-schema");
const { default: cardSchema } = await import("../schema/v0/card-reply.schema.json");

const Q = 900_000, H = 3_600_000;
/** A quarter end: the cron at END + Q folds the quarter [END - Q, END). */
const END = Date.UTC(2026, 11, 14, 12, 0);
const AS_OF = Date.UTC(2026, 11, 14) / 1000; // the daily run's end: midnight before
const BANDS = SM.BANDS as readonly string[];
/** The daily run's folder in force, as the meta file names it (train 3). */
const SET = `${AS_OF}-${AS_OF + 1200}`;

type Spot = { band: string; mode: string; senderCall: string; receiverCall: string; senderGrid: string; receiverGrid: string; snrDb: number; rxTime: number };
const spot = (sender: string, receiver: string, snrDb: number, o: Partial<Spot> = {}): Spot =>
  ({ band: "20m", mode: "FT8", senderCall: sender, receiverCall: receiver, senderGrid: "EN52", receiverGrid: "JO22", snrDb, rxTime: (END - 10 * 60_000) / 1000, ...o });
const known = Array.from({ length: 9 }, (_, i) => `Q1K${String.fromCharCode(65 + i)}`);
const receivers = (n: number) => Array.from({ length: n }, (_, i) => `Q2R${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`);

/** The frozen offsets of a daily run: known senders at 0 dB, receivers at 0 dB except the first (+2), the area's middle station at -1 dB. */
function frozen(o: Partial<FrozenJson> = {}): FrozenJson {
  const calls = [...known, ...receivers(30), "Q3CARD"].sort();
  const offsets: number[] = [];
  const b20 = BANDS.indexOf("20m");
  calls.forEach((c, i) => offsets.push(i * BANDS.length + b20, 0, c === "Q2RAA" ? 2 : 0));
  return { v: 1, mode: "FT8", asOf: AS_OF, held: null, provisionalHeld: [null, null], calls, offsets, middle: [b20 * 324 + (4 * 18 + 13), -1], withheld: [], ...o };
}
/** Stores a mode's frozen offsets in the cards' bucket as the daily run writes them. */
const setFrozen = (o: Partial<FrozenJson> = {}) => bucket.held.set(C.frozenKey(o.mode ?? "FT8"), P.frozenText(frozen(o)));

/** The quarter's spots: each known sender heard by every receiver at -10 dB, `newcomer` by `heardBy` receivers at -4 dB. */
function quarter(newcomer: string, heardBy: number, extra: Spot[] = []): Spot[] {
  const rs = receivers(Math.max(heardBy, 12));
  return [
    ...known.flatMap((s) => rs.map((r) => spot(s, r, -10))),
    ...rs.slice(0, heardBy).map((r) => spot(newcomer, r, -4)),
    ...extra,
  ];
}

/** The bridge's capture rows: one a minute through [from, to). */
function captureOf(spots: Spot[], from = END - Q, to = END) {
  const times: number[] = [];
  for (let at = from + 30_000; at < to; at += 60_000) times.push(at);
  return times.map((at, i) => ({ at, data: gzipSync(spots.filter((_, j) => j % times.length === i).map((s) => JSON.stringify(s)).join("\n")) }));
}
function fakeBridge(rows: { at: number; data: Uint8Array }[]) {
  return {
    captureList: async (after: number, limit: number) => rows.filter((r) => r.at > after).sort((a, b) => a.at - b.at).slice(0, limit).map((r) => ({ at: r.at, spots: 0, bytes: r.data.length })),
    captureGet: async (at: number) => rows.find((r) => r.at === at)?.data ?? null,
  };
}
function fakeBucket() {
  const held = new Map<string, Uint8Array | string>();
  const puts: string[] = [];
  return {
    held, puts,
    async get(key: string) {
      const v = held.get(key);
      if (v === undefined) return null;
      const bytes = typeof v === "string" ? new TextEncoder().encode(v) : v;
      return { arrayBuffer: async () => Uint8Array.from(bytes).buffer, json: async () => JSON.parse(new TextDecoder().decode(bytes)), text: async () => new TextDecoder().decode(bytes) };
    },
    async put(key: string, value: string) { puts.push(key); held.set(key, value); },
    async delete(key: string) { held.delete(key); },
  };
}
function fakeCache() {
  const held = new Map<string, { body: string; init: ResponseInit }>();
  return {
    held,
    async match(key: Request | string) {
      const e = held.get(typeof key === "string" ? key : key.url);
      return e ? new Response(e.body, e.init) : undefined;
    },
    async put(key: Request | string, r: Response) {
      held.set(typeof key === "string" ? key : key.url, { body: await r.text(), init: { status: r.status, headers: [...r.headers] } });
    },
  };
}
/** Every shard of the daily run, as tools/build-cards.mjs writes them. */
function shards(stations: Record<string, StoredStation>) {
  const files = new Map<string, Uint8Array>();
  for (let i = 0; i < C.SHARDS; i++) {
    const shard = i.toString(16).padStart(3, "0");
    const st = Object.fromEntries(Object.keys(stations).filter((c) => C.shardOf(c) === shard).map((c) => [c, stations[c]!]));
    const doc: Shard = { v: 1, asOf: AS_OF, shard, models: { FT8: { atOtherEnd: null, why: "this line is not measured yet" } }, stations: st };
    files.set(C.shardKey(SET, shard), gzipSync(JSON.stringify(doc)));
  }
  files.set(C.META_KEY, new TextEncoder().encode(JSON.stringify({ v: 1, asOf: AS_OF, set: SET, modes: {} })));
  return files;
}
const NOT = "not enough data";
const CARDED: Record<string, StoredStation> = { Q3CARD: { status: "thin", modes: { FT8: { "20m": { sending: null, hearing: null, balance: null, direction: null, pattern: null, dayNight: null, worstHours: null, reach: null, middleHalf: null, weekly: null, why: { sending: NOT } } } } } };

/** The cards' bucket (frozen offsets, provisional state and figures, shards) and the Worker's own (bands/). */
let bucket: ReturnType<typeof fakeBucket>, archive: ReturnType<typeof fakeBucket>, cache: ReturnType<typeof fakeCache>, env: Env, now = END + Q + 1_000;
beforeEach(() => {
  bucket = fakeBucket();
  archive = fakeBucket();
  cache = fakeCache();
  (globalThis as { caches?: unknown }).caches = { default: cache };
  for (const [k, v] of shards(CARDED)) bucket.held.set(k, v);
  setFrozen();
  now = END + Q + 1_000;
  vi.useFakeTimers({ now, toFake: ["Date"] });
  return () => vi.useRealTimers();
});
const cron = (spots: Spot[], at = END + Q + 1_000, rows = captureOf(spots)) => {
  // The Outcomes object answers nothing here: no card or cron reads it.
  env = { ARCHIVE: archive, CARDS: bucket, BRIDGE: { getByName: () => fakeBridge(rows) }, OUTCOMES: { getByName: () => ({}) } } as unknown as Env;
  return worker.scheduled!({ scheduledTime: at, cron: "*/15 * * * *", noRetry() {} } as never, env);
};
const MODEL = (await import("../src/bands-model.json")).default as never;
const bandsFiles = (b: ReturnType<typeof fakeBucket>) => new Map([...b.held].filter(([k]) => k.startsWith("bands/")));
/** The bands run alone, as main has it, on the same capture. */
async function bandsAlone(spots: Spot[], at = END + Q + 1_000) {
  const plain = fakeBucket();
  await N.refreshBands(at, { bucket: plain, capture: fakeBridge(captureOf(spots)), model: MODEL });
  return bandsFiles(plain);
}
const card = async (call: string, query = "") => {
  const r = await worker.fetch(new Request(`https://api.openspotting.org/v0/stations/${call}/card${query}`), env);
  return { r, body: (await r.json()) as Record<string, any> };
};
/** The sending offset the model gives the newcomer: its pair-hours' mean residual, shrunk by 5, against the area's middle station. */
function expected(heardBy: number) {
  const rs = receivers(Math.max(heardBy, 12)), heard = rs.slice(0, heardBy);
  const H = (r: string) => (r === "Q2RAA" ? 2 : 0);
  const rows = [...known.flatMap((s) => rs.map((r) => ({ y: -10, s: 0, r }))), ...heard.map((r) => ({ y: -4, s: 0, r }))];
  const mean = rows.reduce((a, x) => a + x.y - x.s - H(x.r), 0) / rows.length;
  const sum = heard.reduce((a, r) => a + (-4 - mean - H(r)), 0);
  return Math.round((Math.fround(sum / (heardBy + 5)) - -1) * 10) / 10;
}

describe("promise 1: a station with 10+ receivers and no daily card gets a provisional figure, marked provisional", () => {
  it("status provisional; sending in dB against the area's middle station, pm null, its pair-hours and receivers", async () => {
    await cron(quarter("Q9NEW", 12));
    const { r, body } = await card("Q9NEW");
    expect(r.status).toBe(200);
    expect(body.status).toBe("provisional");
    expect(body.bands).toEqual([{ mode: "FT8", band: "20m", receivers: 12, sending: { db: expected(12), pm: null, pairHours: 12, receivers: 12 }, hearing: null, why: { hearing: C.TEXT.firstCard } }]);
    expect(body.asOf).toBe(END / 1000);
    expect(r.headers.get("cache-control")).toBe("public, max-age=300");
    expect(body).not.toHaveProperty("credit");
    expect(body).toMatchObject({ attribution: ATTRIBUTION });
    expect(valid(cardSchema, body)).toBe(true);
  });
  it("one band's card: every other part null, its reason the daily card", async () => {
    await cron(quarter("Q9NEW", 12));
    const { body } = await card("Q9NEW", "?band=20m");
    expect(body.status).toBe("provisional");
    expect(body).not.toHaveProperty("credit");
    expect(body).toMatchObject({ attribution: ATTRIBUTION });
    const b = body.bands[0];
    expect(b.sending).toMatchObject({ pm: null, receivers: 12 });
    for (const part of ["hearing", "balance", "direction", "pattern", "dayNight", "worstHours", "reach", "middleHalf", "weekly"]) {
      expect(b[part]).toBeNull();
      expect(b.why[part]).toBe(C.TEXT.firstCard);
    }
    expect(valid(cardSchema, body)).toBe(true);
  });
  it("adds up across quarters of the hour without counting a pair-hour twice", async () => {
    const spots = quarter("Q9NEW", 12);
    await cron(spots, END + Q + 1_000);
    // The next quarter: the same pairs again in the same hour, under a new capture.
    const next = spots.map((s) => ({ ...s, rxTime: s.rxTime + 300 }));
    await cron([], END + 2 * Q + 1_000, captureOf(next, END, END + Q));
    vi.setSystemTime(END + 2 * Q + 2_000);
    const { body } = await card("Q9NEW");
    expect(body.bands[0].sending).toMatchObject({ pairHours: 12, receivers: 12 });
    expect(body.asOf).toBe((END + Q) / 1000);
  });
  it("FT4 too, from its own frozen offsets", async () => {
    setFrozen({ mode: "FT4" });
    await cron(quarter("Q9NEW", 12).map((s) => ({ ...s, mode: "FT4" })));
    const { body } = await card("Q9NEW");
    expect(body.bands).toEqual([expect.objectContaining({ mode: "FT4", band: "20m", sending: expect.objectContaining({ receivers: 12 }) })]);
  });
});

describe("promise 2: below 10 receivers, not enough data", () => {
  it("9 receivers: status thin, sending null with the reason, and how many have heard it", async () => {
    await cron(quarter("Q9NEW", 9));
    const { body } = await card("Q9NEW");
    expect(body.status).toBe("thin");
    expect(body.bands).toEqual([{ mode: "FT8", band: "20m", receivers: 9, sending: null, hearing: null, why: { sending: NOT, hearing: C.TEXT.firstCard } }]);
    expect((await card("Q9NEW", "?band=20m")).body.bands[0].receivers).toBe(9);
    expect(valid(cardSchema, (await card("Q9NEW", "?band=20m")).body)).toBe(true);
    expect(valid(cardSchema, body)).toBe(true);
  });
  it("a station whose area has no middle station: no figure, not enough data", async () => {
    await cron(quarter("Q9NEW", 12).map((s) => (s.senderCall === "Q9NEW" ? { ...s, senderGrid: "FN31" } : s)));
    const { body } = await card("Q9NEW");
    expect(body.bands[0].sending).toBeNull();
    expect(body.bands[0].why.sending).toBe(NOT);
  });
  it("a figure the daily run's next-day check holds back is held back here too, with its reason", async () => {
    setFrozen({ held: C.TEXT.failed });
    await cron(quarter("Q9NEW", 12));
    const { body } = await card("Q9NEW");
    expect(body.status).toBe("provisional");
    expect(body.bands[0].sending).toBeNull();
    expect(body.bands[0].why.sending).toBe(C.TEXT.failed);
  });
});

describe("promise 3: a station with a daily card is served the daily card, never a provisional one", () => {
  it("a station the daily run saw is not counted as a newcomer", async () => {
    await cron(quarter("Q3CARD", 12));
    const doc = JSON.parse(bucket.held.get(P.PROVISIONAL_KEY) as string);
    expect(doc.stations.Q3CARD).toBeUndefined();
    const { body } = await card("Q3CARD");
    expect(body.status).toBe("thin");
    expect(body.asOf).toBe(AS_OF);
  });
  it("even when the provisional figures name it, the shard's card wins", async () => {
    await cron(quarter("Q9NEW", 12));
    for (const [k, v] of shards({ ...CARDED, Q9NEW: CARDED.Q3CARD! })) bucket.held.set(k, v);
    const { body } = await card("Q9NEW");
    expect(body.status).toBe("thin");
    expect(body.asOf).toBe(AS_OF);
  });
  it("the next daily run's offsets drop a newcomer it now covers", async () => {
    await cron(quarter("Q9NEW", 12));
    const f = frozen();
    f.calls = [...f.calls, "Q9NEW"].sort();
    bucket.held.set(C.frozenKey("FT8"), P.frozenText({ ...f, offsets: [], asOf: AS_OF + 86400 }));
    await cron([], END + 2 * Q + 1_000);
    const doc = JSON.parse(bucket.held.get(P.PROVISIONAL_KEY) as string);
    expect(doc.stations.Q9NEW).toBeUndefined();
  });
});

describe("promise 4: a withheld station gets no provisional figure", () => {
  it("a newcomer removed on request: withheld, no figure, not counted", async () => {
    setFrozen({ withheld: ["Q9NEW"] });
    await cron(quarter("Q9NEW/P", 12));
    const { body } = await card("Q9NEW");
    expect(body.status).toBe("withheld");
    expect(body.bands).toEqual([]);
    expect(bucket.held.get(P.PROVISIONAL_KEY)).not.toMatch(/"db"/);
  });
});

describe("promise 5: the cron's existing outputs are unchanged byte for byte", () => {
  it("bands/ files and now.json are the same with and without provisional figures", async () => {
    const spots = [...quarter("Q9NEW", 12), ...quarter("Q9TWO", 15), spot("Q9NEW", "Q2RAA", -3, { band: "40m", mode: "FT4" })];
    await cron(spots);
    expect(bucket.held.has(P.PROVISIONAL_KEY)).toBe(true);
    expect(bandsFiles(archive)).toEqual(await bandsAlone(spots));
  });
  it("without the daily run's offsets the cron writes no provisional file and bands/now as before", async () => {
    bucket.held.delete(C.frozenKey("FT8"));
    await cron(quarter("Q9NEW", 12));
    expect(bucket.held.has(P.PROVISIONAL_KEY)).toBe(false);
    expect(archive.held.has("bands/now.json")).toBe(true);
  });
});

describe("promise 7: no route lists provisional stations", () => {
  it("nothing public reads the provisional files but one station's card", async () => {
    await cron(quarter("Q9NEW", 12));
    for (const path of ["/v0/cards", "/v0/cards/provisional", "/v0/stations", "/v0/stations/provisional", "/v0/cards/check", "/v0/bands/now?field=EN", "/cards/v1/provisional.json"]) {
      const r = await worker.fetch(new Request(`https://api.openspotting.org${path}`), env);
      expect(await r.text()).not.toMatch(/Q9NEW/);
    }
    expect(Object.keys(PUBLIC).filter((p) => /provisional|cards$/.test(p))).toEqual([]);
    expect(C.isCardPath("/v0/cards/provisional")).toBe(false);
  });
  it("a card names only the station asked for", async () => {
    await cron([...quarter("Q9NEW", 12), ...quarter("Q9TWO", 12)]);
    const { body } = await card("Q9NEW");
    expect(JSON.stringify(body)).not.toMatch(/Q9TWO/);
  });
});

describe("the provisional figure is the daily figure it stands in for", () => {
  // A made-up world: 6 hours of 20m FT8, every report its path's mean that hour + the sender's
  // offset + the receiver's + noise. The newcomer is left out of the daily run's fit, then its
  // spots go through the cron; the reference is the daily card the fit gives it with them.
  let seed = 11;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const GRIDS = ["EN52", "JO22", "FN31"];
  const calls = Array.from({ length: 45 }, (_, i) => `Q${i % 10}W${String.fromCharCode(65 + Math.floor(i / 10))}`);
  const S = calls.map(() => Math.floor(rnd() * 13) - 6), Hr = calls.map(() => Math.floor(rnd() * 11) - 5);
  const H0 = AS_OF - 6 * 3600;
  const spots: Spot[] = [];
  for (let h = 0; h < 6; h++) {
    const path = new Map<string, number>();
    const mean = (sg: string, rg: string) => path.get(sg + rg) ?? path.set(sg + rg, Math.floor(rnd() * 15) - 18).get(sg + rg)!;
    for (let s = -1; s < calls.length; s++)
      for (let r = 0; r < calls.length; r++) {
        if (s === r || rnd() >= 0.5) continue;
        const sg = s < 0 ? "EN52" : GRIDS[s % 3]!, rg = GRIDS[r % 3]!;
        const y = mean(sg, rg) + (s < 0 ? 4 : S[s]!) + Hr[r]! + Math.round((rnd() * 2 - 1) * 2);
        spots.push(spot(s < 0 ? "Q9NEW" : calls[s]!, calls[r]!, y, { senderGrid: sg, receiverGrid: rg, rxTime: H0 + h * 3600 + 7 }));
      }
  }
  const tables = (without?: string) =>
    Array.from({ length: 6 }, (_, h) => {
      const b = new SM.HourBuilder(H0 + h * 3600, "FT8");
      for (const x of spots) if (x.rxTime === H0 + h * 3600 + 7 && x.senderCall !== without) b.add(x);
      return b.table();
    });
  const daily = async (without?: string) => {
    const { buildCards } = await import("../src/card-build");
    const t = tables(without);
    return buildCards([{ mode: "FT8", hours: (visit) => t.forEach(visit), checks: { nextDay: { figure: 0.16, n: 2000, pass: true }, coverage: { sending: { figure: 0.8, n: 900, pass: true, plusMinus: { "50+": 2.5, "100+": 2.1, "200+": 1.6, "500+": 1.1 } }, hearing: { figure: 0.8, n: 900, pass: true, plusMinus: { "50+": 2.5, "100+": 2.1, "200+": 1.6, "500+": 1.1 } }, balance: { figure: 0.8, n: 900, pass: true, plusMinus: { "50+": 3.4, "100+": 2.9, "200+": 2.3, "500+": 1.6 } } }, direction: { figure: 0.9, n: 400, pass: true }, dayNight: { figure: 0.9, n: 400, pass: true }, balance: { figure: 0.74, n: 5000, pass: true } }, atOtherEnd: null, history: [] }], { asOf: AS_OF, withheld: [] });
  };

  it("within 1 dB of the newcomer's daily figure from the same reports", async () => {
    const before = await daily("Q9NEW"), after = await daily();
    const full = after.shards.get(C.shardOf("Q9NEW"))!.stations.Q9NEW!.modes!.FT8!["20m"]!.sending!;
    const b = fakeBucket();
    b.held.set(C.frozenKey("FT8"), P.frozenText({ ...before.frozen.FT8!, provisionalHeld: [null, null] }));
    const prov = (await P.openProvisional(b, AS_OF * 1000))!;
    for (let h = 0; h < 6; h++) {
      const sink = prov.quarter((H0 + (h + 1) * 3600) * 1000)!;
      sink.add(spots.filter((x) => x.rxTime === H0 + h * 3600 + 7));
      sink.done();
    }
    await prov.save();
    const e = (JSON.parse(b.held.get(P.PROVISIONAL_KEY) as string) as import("../src/provisional").ProvisionalDoc).stations.Q9NEW as Record<string, Record<string, { db: number; pairHours: number }>>;
    expect(e.FT8!["20m"]!.pairHours).toBe(full.pairHours);
    expect(Math.abs(e.FT8!["20m"]!.db - full.db)).toBeLessThanOrEqual(1);
  }, 30_000);
});

describe("promise 6: the added CPU per cron run stays under its budget", () => {
  // Budget: the provisional figures add at most 1.25 times what the bands run spends on the
  // same quarter. They run after it and read the quarter from the capture again (fix 1: nothing
  // of theirs may delay bands/now), so most of what they add is that second read: on this
  // test's quarter 0.61-0.88 of the bands run's CPU time.
  // CPU time, every thread's, not time on the clock: a run that waits for a processor on a busy
  // machine spends none. A ratio of the best of three runs each, so a slower machine slows both alike.
  it("a quarter of 400,000 spots and a week's frozen offsets: added CPU time at most 1.25 times the bands run's own", async () => {
    let seed = 17;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const L = "ABCDEFGHIJKLMNOPQR";
    const fields = Array.from({ length: 40 }, (_, i) => L[(i * 7) % 18]! + L[(i * 5 + 3) % 18]!);
    const name = (p: string, i: number) => `Q${i % 10}${p}${L[Math.floor(i / 10) % 18]}${L[Math.floor(i / 180) % 18]}${L[Math.floor(i / 3240) % 18]}`;
    const stations = Array.from({ length: 16_000 }, (_, i) => ({ call: name("S", i), grid: fields[Math.floor(rnd() ** 2 * 40)]! + Math.floor(rnd() * 10) + Math.floor(rnd() * 10) }));
    const bands = ["20m", "40m", "15m", "30m", "10m", "17m"];
    const spots: Spot[] = [];
    for (let k = 0; k < 400_000; k++) {
      const s = stations[Math.floor(rnd() * 16_000)]!, r = stations[Math.floor(rnd() * 4_000)]!;
      const newcomer = rnd() < 0.02;
      spots.push(spot(newcomer ? name("N", Math.floor(rnd() * 400)) : s.call, r.call, Math.floor(rnd() * 40) - 25, { band: bands[Math.floor(rnd() ** 2 * 6)]!, mode: rnd() < 0.9 ? "FT8" : "FT4", senderGrid: s.grid, receiverGrid: r.grid, rxTime: (END - Q) / 1000 + Math.floor(rnd() * 900) }));
    }
    const rows = captureOf(spots);
    spots.length = 0;
    const calls = [...stations.map((s) => s.call), ...Array.from({ length: 134_000 }, (_, i) => name("F", i) + i)];
    const offsets: number[] = [];
    for (let i = 0; i < calls.length; i++) for (const b of [3, 5, 7]) offsets.push(i * 11 + b, Math.round((rnd() * 12 - 6) * 1000) / 1000, Math.round((rnd() * 10 - 5) * 1000) / 1000);
    const middle: number[] = [];
    for (let b = 0; b < 11; b++) for (let f = 0; f < 324; f++) if (rnd() < 0.4) middle.push(b * 324 + f, 0.5);
    const model = (await import("../src/bands-model.json")).default as never;
    const time = async (withIt: boolean) => {
      const b = fakeBucket(), cards = fakeBucket();
      if (withIt) for (const mode of ["FT8", "FT4"]) cards.held.set(C.frozenKey(mode), P.frozenText(frozen({ mode, calls, offsets, middle })));
      const t0 = process.cpuUsage();
      await N.refreshBands(END + Q + 1_000, { bucket: b, capture: fakeBridge(rows), model });
      // After the bands run, reading the quarter's capture again.
      if (withIt) await P.runProvisional(cards, fakeBridge(rows), END + Q + 1_000);
      const { user, system } = process.cpuUsage(t0);
      return (user + system) / 1000;
    };
    const base: number[] = [], withIt: number[] = [];
    for (let rep = 0; rep < 3; rep++) base.push(await time(false)), withIt.push(await time(true));
    const added = Math.min(...withIt) - Math.min(...base);
    expect(added).toBeLessThanOrEqual(1.25 * Math.min(...base));
  }, 180_000);
});

describe("fix 1: the provisional figures never stop or delay bands/now", () => {
  it("a frozen file that cannot be read: bands/now.json is written byte for byte as without them; the run then reports the failure", async () => {
    bucket.held.set(C.frozenKey("FT8"), "{ not the daily run's file");
    const spots = quarter("Q9NEW", 12);
    await expect(cron(spots)).rejects.toThrow();
    expect(archive.held.has("bands/now.json")).toBe(true);
    expect(bandsFiles(archive)).toEqual(await bandsAlone(spots));
  });
  it("the cards' bucket refusing a read: bands/now.json the same", async () => {
    bucket.get = async () => {
      throw new Error("the bucket refused");
    };
    const spots = quarter("Q9NEW", 12);
    await expect(cron(spots)).rejects.toThrow("the bucket refused");
    expect(bandsFiles(archive)).toEqual(await bandsAlone(spots));
  });
  it("the cards' bucket refusing a write: bands/now.json the same", async () => {
    bucket.put = async () => {
      throw new Error("the bucket refused");
    };
    const spots = quarter("Q9NEW", 12);
    await expect(cron(spots)).rejects.toThrow("the bucket refused");
    expect(bandsFiles(archive)).toEqual(await bandsAlone(spots));
  });
  it("the state refused by R2's internal error: the figures are stored all the same, the run says it failed, and the next counts the quarter again", async () => {
    const { faultyPuts, throughRetries } = await import("./r2-flaky");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const spots = quarter("Q9NEW", 12);
      const f = faultyPuts(bucket, (k) => k === P.STATE_KEY);
      await expect(throughRetries(cron(spots))).rejects.toThrow("(10001)");
      const figures = bucket.held.get(P.PROVISIONAL_KEY);
      expect(JSON.parse(figures as string).stations.Q9NEW).toBeDefined();
      f.on = false;
      await cron(spots);
      expect(bucket.held.has(P.STATE_KEY)).toBe(true);
      expect(bucket.held.get(P.PROVISIONAL_KEY)).toBe(figures);
    } finally {
      vi.useRealTimers();
    }
  });
  it("bands/now.json is stored before the provisional figures read anything", async () => {
    const order: string[] = [];
    const [get, put] = [bucket.get.bind(bucket), archive.put.bind(archive)];
    bucket.get = (key: string) => (order.push(`cards ${key}`), get(key));
    archive.put = (key: string, value: string) => (order.push(`archive ${key}`), put(key, value));
    await cron(quarter("Q9NEW", 12));
    const first = order.findIndex((x) => x.startsWith("cards "));
    expect(first).toBeGreaterThan(order.indexOf("archive bands/now.json"));
    expect(order.indexOf("archive bands/now.json")).toBeGreaterThanOrEqual(0);
  });
});

describe("fix 2: provisional figures wait for their own daily check (the design's section 4)", () => {
  it("until a daily run has judged provisional figures: held back, not yet checked; the figure itself is never served", async () => {
    setFrozen({ provisionalHeld: undefined });
    await cron(quarter("Q9NEW", 12));
    const { body } = await card("Q9NEW");
    expect(body.status).toBe("provisional");
    expect(body.bands).toEqual([{ mode: "FT8", band: "20m", receivers: 12, sending: null, hearing: null, why: { sending: C.TEXT.unchecked, hearing: C.TEXT.firstCard } }]);
    expect(valid(cardSchema, body)).toBe(true);
    // The figure is kept for the daily run to judge, in the private bucket only.
    expect(JSON.parse(bucket.held.get(P.PROVISIONAL_KEY) as string).stations.Q9NEW.FT8["20m"]).toMatchObject({ db: expected(12), why: C.TEXT.unchecked });
  });
  it("a failed check holds back 10-29 receivers' figures, its daily check failed; 30+ are judged apart", async () => {
    setFrozen({ provisionalHeld: [C.TEXT.failed, null] });
    await cron([...quarter("Q9NEW", 12), ...quarter("Q9THR", 30)].filter((x, i, a) => a.findIndex((y) => y.senderCall === x.senderCall && y.receiverCall === x.receiverCall) === i));
    expect((await card("Q9NEW")).body.bands[0]).toMatchObject({ sending: null, receivers: 12, why: { sending: C.TEXT.failed } });
    expect((await card("Q9THR")).body.bands[0].sending).toMatchObject({ receivers: 30, pm: null });
  });
  it("too few judged at 30+ receivers: too few to judge there, shown at 10-29", async () => {
    setFrozen({ provisionalHeld: [null, C.TEXT.tooFew] });
    await cron([...quarter("Q9NEW", 12), ...quarter("Q9THR", 30)].filter((x, i, a) => a.findIndex((y) => y.senderCall === x.senderCall && y.receiverCall === x.receiverCall) === i));
    expect((await card("Q9THR")).body.bands[0]).toMatchObject({ sending: null, receivers: 30, why: { sending: C.TEXT.tooFew } });
    expect((await card("Q9NEW")).body.bands[0].sending).toMatchObject({ receivers: 12 });
  });
});

describe("fix 4 (b): the cron's provisional files are in the cards' bucket, never the Worker's own", () => {
  it("frozen offsets, state and figures are read from and written to env.CARDS; env.ARCHIVE holds only bands/", async () => {
    archive.held.set(C.frozenKey("FT8"), P.frozenText(frozen()));
    await cron(quarter("Q9NEW", 12));
    // bands/ and reach/ (GET /v0/reach's counts, test/reach.test.ts) are the bands run's own,
    // and so are their copies kept as issued (issued/, decision 203, test/issued.test.ts).
    const own = (k: string) => k.startsWith("bands/") || k.startsWith("reach/") || k.startsWith("issued/");
    expect([...archive.held.keys()].filter((k) => !own(k))).toEqual([C.frozenKey("FT8")]);
    expect(archive.puts.filter((k) => !own(k))).toEqual([]);
    expect(bucket.puts.sort()).toEqual([P.PROVISIONAL_KEY, P.STATE_KEY].sort());
  });
});

describe("the nits", () => {
  it("a station the run never saw and nobody has heard: none, kept at the edge 5 minutes, as a provisional card is", async () => {
    await cron(quarter("Q9NEW", 12));
    const { r, body } = await card("Q9ZZZ");
    expect(body.status).toBe("none");
    expect(r.headers.get("cache-control")).toBe("public, max-age=300");
    expect((await card("Q3CARD")).r.headers.get("cache-control")).toBe("public, max-age=3600");
  });
  it("a quarter a failed or missing cron run never counted is counted by the next run", async () => {
    // The run at END + Q counts [END - Q, END); the run at END + 2Q fails before counting; the run at END + 3Q counts both quarters since.
    await cron(quarter("Q9OLD", 12));
    const a = quarter("Q9NEW", 6).map((x) => ({ ...x, rxTime: x.rxTime + 900 }));
    const b = quarter("Q9NEW", 12).slice(-6).map((x) => ({ ...x, rxTime: x.rxTime + 1800 }));
    const rows = [...captureOf(a, END, END + Q), ...captureOf(b, END + Q, END + 2 * Q)];
    await cron([], END + 3 * Q + 1_000, rows);
    const doc = JSON.parse(bucket.held.get(P.PROVISIONAL_KEY) as string);
    expect(doc.asOf).toBe((END + 2 * Q) / 1000);
    expect(doc.stations.Q9NEW.FT8["20m"]).toMatchObject({ receivers: 12 });
  });
  it("catches up at most an hour of quarters in one run", async () => {
    await cron(quarter("Q9OLD", 12));
    await cron([], END + 9 * Q + 1_000, []);
    expect(JSON.parse(bucket.held.get(P.STATE_KEY) as string).through).toBe(END + 8 * Q);
  });
});

describe("the state's limits: what one run holds and what the state keeps are bounded", () => {
  /** Known senders heard by 12 receivers (their paths take part), and each newcomer by its own count of receivers. */
  const crowd = (heard: Record<string, number>) => [
    ...known.flatMap((s) => receivers(12).map((r) => spot(s, r, -10))),
    ...Object.entries(heard).flatMap(([c, k]) => receivers(30).slice(0, k).map((r) => spot(c, r, -4))),
  ];
  const HEARD = { Q9AA: 12, Q9BB: 11, Q9CC: 10, Q9DD: 9, Q9EE: 3 };
  const NONE = { newcomers: Infinity, receivers: Infinity, reports: Infinity };
  /** The provisional part of the cron alone, with the given limits. */
  const run = (spots: Spot[], limits: typeof P.LIMITS, at = END + Q + 1_000, rows = captureOf(spots)) => {
    env = { ARCHIVE: archive, CARDS: bucket, BRIDGE: { getByName: () => fakeBridge(rows) }, OUTCOMES: { getByName: () => ({}) } } as unknown as Env;
    return P.runProvisional(bucket, fakeBridge(rows), at, limits);
  };
  const doc = () => JSON.parse(bucket.held.get(P.PROVISIONAL_KEY) as string) as import("../src/provisional").ProvisionalDoc;
  const state = () => JSON.parse(bucket.held.get(P.STATE_KEY) as string) as { modes: Record<string, { calls: Record<string, unknown>; open: Record<string, { reports: unknown[] }> }> };
  const openReports = () => Object.values(state().modes).reduce((a, m) => a + Object.values(m.open).reduce((b, o) => b + o.reports.length / 5, 0), 0);
  const forget = () => (bucket.held.delete(P.STATE_KEY), bucket.held.delete(P.PROVISIONAL_KEY));
  /** The figures with no limit, from the same runs, for comparison. */
  async function unlimited(runs: [Spot[], number][]) {
    for (const [spots, at] of runs) await run(spots, NONE, at);
    const d = doc();
    forget();
    return d;
  }
  const logged = (log: { mock: { calls: unknown[][] } }) =>
    log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("provisional-limit")).map((l) => JSON.parse(l) as Record<string, number>);

  it("over the newcomer limit, those heard by most receivers are kept, the rest dropped, with a count in the log and no callsign", async () => {
    const free = await unlimited([[crowd(HEARD), END + Q + 1_000]]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await run(crowd(HEARD), { ...P.LIMITS, newcomers: 3 });
    expect(Object.keys(state().modes.FT8!.calls).sort()).toEqual(["Q9AA", "Q9BB", "Q9CC"]);
    expect(Object.keys(doc().stations).sort()).toEqual(["Q9AA", "Q9BB", "Q9CC"]);
    // Never a wrong figure: each kept newcomer's figures are those it has with no limit.
    for (const c of ["Q9AA", "Q9BB", "Q9CC"]) expect(doc().stations[c]).toEqual(free.stations[c]);
    const lines = logged(log);
    expect(lines).toEqual([expect.objectContaining({ msg: "provisional-limit", dropped: 2, newcomers: 3 })]);
    expect(log.mock.calls.map((c) => String(c[0])).join("\n")).not.toMatch(/Q9/);
    log.mockRestore();
  });
  it("a dropped newcomer gets no figure: none, as a station nobody has heard", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await run(crowd(HEARD), { ...P.LIMITS, newcomers: 3 });
    vi.mocked(console.log).mockRestore();
    const { body } = await card("Q9DD");
    expect(body.status).toBe("none");
    expect(body.bands).toEqual([]);
    expect(valid(cardSchema, body)).toBe(true);
    expect((await card("Q9AA")).body.status).toBe("provisional");
  });
  it("over the receivers limit once an hour closes: the most-heard kept whole, their figures as with no limit", async () => {
    const runs: [Spot[], number][] = [[crowd(HEARD), END + Q + 1_000], [[], END + 2 * Q + 1_000]];
    const free = await unlimited(runs);
    vi.spyOn(console, "log").mockImplementation(() => {});
    await run(runs[0]![0], { ...P.LIMITS, receivers: 23 }, runs[0]![1]);
    expect(Object.keys(state().modes.FT8!.calls)).toHaveLength(5);
    await run([], { ...P.LIMITS, receivers: 23 }, runs[1]![1]);
    vi.mocked(console.log).mockRestore();
    expect(Object.keys(state().modes.FT8!.calls).sort()).toEqual(["Q9AA", "Q9BB"]);
    expect(doc().stations).toEqual({ Q9AA: free.stations.Q9AA, Q9BB: free.stations.Q9BB });
  });
  it("over the reports limit: the state keeps at most the limit, and one run never holds more than twice it", async () => {
    const free = await unlimited([[crowd(HEARD), END + Q + 1_000]]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await run(crowd(HEARD), { ...P.LIMITS, reports: 20 });
    expect(openReports()).toBeLessThanOrEqual(20);
    const [line] = logged(log);
    log.mockRestore();
    expect(line).toMatchObject({ msg: "provisional-limit" });
    expect(line!.peakReports).toBeGreaterThan(20);
    expect(line!.peakReports).toBeLessThanOrEqual(40);
    expect(doc().stations.Q9AA).toEqual(free.stations.Q9AA);
  });
  it("a realistic share of newcomers: the same figures as with no limit, and nothing logged", async () => {
    const spots = [...quarter("Q9NEW", 12), ...quarter("Q9TWO", 15)];
    const runs: [Spot[], number][] = [[spots, END + Q + 1_000], [[], END + 2 * Q + 1_000]];
    const free = await unlimited(runs);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    for (const [s, at] of runs) await run(s, P.LIMITS, at);
    expect(logged(log)).toEqual([]);
    log.mockRestore();
    expect(doc()).toEqual(free);
    expect(Object.keys(doc().stations).sort()).toEqual(["Q9NEW", "Q9TWO"]);
  });
  it("the limits are above a real day's need (measured on the capture of 11-13 Dec 2026)", () => {
    // The most a real day held, both modes, by the end of the day before its daily run.
    expect(P.LIMITS.newcomers).toBeGreaterThanOrEqual(2 * 9_000);
    expect(P.LIMITS.receivers).toBeGreaterThanOrEqual(1.5 * 700_000);
    expect(P.LIMITS.reports).toBeGreaterThanOrEqual(2 * 70_000);
  });
});
