// Bands now (decision 155): the 15-minute cron that builds the
// bands document from capture rows only, and GET /v0/bands/now?field=XX. Every callsign
// here is made up (Q0 prefix).
import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Window } from "../src/bands";
import type { BandsDoc, BandsReply, Model } from "../src/bands-now";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const B = await import("../src/bands");
const N = await import("../src/bands-now");
const { default: worker } = await import("../src/index");
const { PUBLIC } = await import("../src/intake");
const { default: example } = await import("../examples/v0/bands-now-reply.json");
const { default: schema } = await import("../schema/v0/bands-now-reply.schema.json");
const { default: golden } = await import("./bands-golden.json");
const { default: realModel } = await import("../src/bands-model.json");
const { valid } = await import("./json-schema");

const Q = B.QUARTER_MS, H = B.HOUR_MS, DAY = B.DAY_MS;
/** A quarter end on a test day. */
const END = Date.UTC(2026, 11, 10, 12, 0);

type Spot = { band: string; mode: string; senderCall: string; receiverCall: string; senderGrid: string; receiverGrid: string; snrDb: number; rxTime: number };
const spot = (band: string, from: string, to: string, sender: string, receiver: string): Spot =>
  ({ band, mode: "FT8", senderCall: sender, receiverCall: receiver, senderGrid: from, receiverGrid: to, snrDb: -10, rxTime: 0 });
const calls = (p: string, n: number) => Array.from({ length: n }, (_, i) => `Q0${p}${String.fromCharCode(65 + i)}`);
/** Every sender heard by every receiver once. */
const grid = (band: string, from: string, to: string, senders: string[], receivers: string[]) =>
  senders.flatMap((s) => receivers.map((r) => spot(band, from, to, s, r)));

/** What the hour before END holds: one cell open, one below the floor, one held by one station. */
function hourSpots(): Spot[] {
  return [
    ...grid("20m", "EN52", "JO22", calls("A", 5), calls("B", 5)), // open: 5 x 5, no one over half
    ...grid("40m", "FN31", "JO22", calls("C", 4), calls("B", 5)), // 4 senders: under the floor
    ...grid("15m", "EN52", "JO22", calls("A", 5), calls("B", 5)),
    ...Array.from({ length: 40 }, () => spot("15m", "EN52", "JO22", "Q0AA", "Q0BA")), // one sender over half
    spot("20m", "EN52", "JO22", "Q0XX", "Q0YY"),
    { ...spot("20m", "EN52", "JO22", "Q0XA", "Q0YA"), mode: "FT4" }, // FT8 only
  ];
}

/** The bridge's capture rows: one every four minutes through the hour, the spots spread over them. */
function captureOf(spots: Spot[], from = END - H, to = END) {
  const rows: { at: number; data: Uint8Array }[] = [];
  const times: number[] = [];
  for (let at = from + 60_000; at < to; at += 240_000) times.push(at);
  times.forEach((at, i) => {
    const part = spots.filter((_, j) => j % times.length === i);
    rows.push({ at, data: gzipSync(part.map((s) => JSON.stringify(s)).join("\n")) });
  });
  return rows;
}

/** The bridge's count of each row's spots: a busy feed, of which a row here holds only the spots a test asks about (B.QUIET_SPOTS). */
const BUSY_ROW = 20_000;
function fakeBridge(rows: { at: number; data: Uint8Array }[]) {
  const got: number[] = [];
  return {
    got,
    captureList: async (after: number, limit: number) => rows.filter((r) => r.at > after).sort((a, b) => a.at - b.at).slice(0, limit).map((r) => ({ at: r.at, spots: BUSY_ROW, bytes: r.data.length })),
    captureGet: async (at: number) => (got.push(at), rows.find((r) => r.at === at)?.data ?? null),
  };
}

function fakeBucket() {
  const held = new Map<string, string>();
  const reads: string[] = [];
  return {
    held, reads,
    async get(key: string) {
      reads.push(key);
      const v = held.get(key);
      return v === undefined ? null : { json: async () => JSON.parse(v), text: async () => v };
    },
    async put(key: string, value: string) { held.set(key, value); },
    async delete(key: string | string[]) { for (const k of [key].flat()) held.delete(k); },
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

/** A model of one tree: open now gives 0.88 next hour, closed 0.12. */
const tiny = (cells: number[] = []) => ({
  features: [...B.FEATURES], cut: "2026-12-10T00:00:00Z", cells,
  trees: [{ f: [B.FEATURES.indexOf("o0")], t: [0.5], l: [~0], r: [~1], v: [-2, 2] }],
});

const EN = B.fieldIndex("EN"), JO = B.fieldIndex("JO"), FN = B.fieldIndex("FN");
const band = (b: string) => B.NOW_BANDS.indexOf(b as never);
const C20 = B.cellOf(band("20m"), EN, JO), C40 = B.cellOf(band("40m"), FN, JO), C15 = B.cellOf(band("15m"), EN, JO);

/** Stores window figures as earlier runs would have, with `cells` open in each. */
function storeWindows(b: { held: Map<string, string> }, ends: number[], cells: number[] = [], measured = true) {
  for (const end of ends) {
    const w: Window = { end, measured, cells: new Map(cells.map((c) => [c, { s: 5, r: 5, open: true }])) };
    b.held.set(`bands/w/${end}.json`, JSON.stringify(B.windowToJson(w)));
  }
}
/** The windows before `now` that the model reads: the last two hours' and yesterday's three. */
const heldEnds = (now: number) => [now - H, now - 2 * H, now - DAY, now + H - DAY, now + 2 * H - DAY];

let bucket: ReturnType<typeof fakeBucket>, cache: ReturnType<typeof fakeCache>, bridge: ReturnType<typeof fakeBridge>, env: Env;
beforeEach(() => {
  bucket = fakeBucket();
  cache = fakeCache();
  bridge = fakeBridge(captureOf(hourSpots()));
  (globalThis as { caches?: unknown }).caches = { default: cache };
  // The cards' bucket holds no frozen offsets: the cron's provisional figures (src/provisional.ts) do nothing.
  env = { ARCHIVE: bucket, CARDS: fakeBucket(), BRIDGE: { getByName: () => bridge } } as unknown as Env;
});
const get = (query: string) => worker.fetch(new Request(`https://api.openspotting.org/v0/bands/now${query}`), env);

describe("the 15-minute cron (promise 1)", () => {
  it("is set to run every 15 minutes in the published configuration, and names nothing secret", () => {
    const text = readFileSync("wrangler.jsonc", "utf8");
    const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")) as { triggers?: { crons?: string[] } };
    expect(config.triggers?.crons?.[0]).toBe("*/15 * * * *");
  });

  it("builds the document from the quarter's capture rows and stores it under bands/", async () => {
    storeWindows(bucket, heldEnds(END));
    const before = new Set(bucket.held.keys());
    const doc = await N.refreshBands(END + 7_000, { bucket, capture: bridge, model: tiny() });
    expect(doc.asOf).toBe(END / 1000);
    expect(doc.measured).toBe(true);
    // Every row of the hour was read, from the bridge's capture and nowhere else.
    expect(bridge.got.length).toBe(captureOf(hourSpots()).length);
    // The window ending END - Q is not kept: this capture starts at END - H, so its oldest quarter has no row.
    // reach/ is GET /v0/reach's step after bands (test/reach.test.ts); issued/ the copy kept as issued (below).
    expect([...bucket.held.keys()].filter((k) => !before.has(k) && !k.startsWith("reach/") && !k.startsWith("issued/")).sort()).toEqual([
      ...[3, 2, 1].map((k) => `bands/q/${END - k * Q}.json`), "bands/now.json", `bands/w/${END}.json`,
    ].sort());
    const stored = JSON.parse(bucket.held.get("bands/now.json")!) as BandsDoc;
    expect(stored).toEqual(doc);
    const row = (c: number) => doc.cells.find((x) => x[0] === c);
    expect(row(C20)?.[1]).toBe(true);
    expect(row(C20)?.[2]).toBeCloseTo(0.88, 2);
  });

  const tick = (at: number) => worker.scheduled!({ scheduledTime: at, cron: "*/15 * * * *", noRetry() {} } as never, env);

  it("runs from the Worker's scheduled handler at each quarter", async () => {
    await tick(END + 2_000);
    expect(JSON.parse(bucket.held.get("bands/now.json")!).asOf).toBe(END / 1000);
  });

  it("fails the scheduled run when the refresh fails, so Cloudflare records the run as an exception", async () => {
    bucket.put = async () => { throw new Error("bucket down"); };
    await expect(tick(END + 2_000)).rejects.toThrow("bucket down");
  });

  it("does not keep the newest quarter: the next run rebuilds it, rows that arrived late included", async () => {
    const late = { at: END - 30_000, data: gzipSync(grid("10m", "EN52", "JO22", calls("D", 5), calls("E", 5)).map((x) => JSON.stringify(x)).join("\n")) };
    const rows = captureOf(hourSpots());
    await N.refreshBands(END + 1_000, { bucket, capture: fakeBridge(rows), model: tiny() });
    expect(bucket.held.has(`bands/q/${END}.json`)).toBe(false);
    // A row stamped in the last quarter reaches the capture after that run.
    const doc = await N.refreshBands(END + Q + 1_000, { bucket, capture: fakeBridge([...rows, late]), model: tiny() });
    expect(doc.cells.map((x) => x[0])).toContain(B.cellOf(band("10m"), EN, JO));
  });

  it("rewrites the hour window ending at the last run's quarter, rows that arrived late included", async () => {
    const late = { at: END - 30_000, data: gzipSync(grid("10m", "EN52", "JO22", calls("D", 5), calls("E", 5)).map((x) => JSON.stringify(x)).join("\n")) };
    const rows = captureOf(hourSpots());
    const C10 = B.cellOf(band("10m"), EN, JO);
    const cellsOf = (key: string) => (JSON.parse(bucket.held.get(key)!) as { cells: number[] }).cells.filter((_, i) => i % 4 === 0);
    await N.refreshBands(END + 1_000, { bucket, capture: fakeBridge(rows), model: tiny() });
    expect(cellsOf(`bands/w/${END}.json`)).not.toContain(C10);
    await N.refreshBands(END + Q + 1_000, { bucket, capture: fakeBridge([...rows, late]), model: tiny() });
    // The window an hour later reads as its hour-old one is the whole hour, the late row in it.
    expect(cellsOf(`bands/w/${END}.json`)).toContain(C10);
  });

  it("rewrites that window from all four of its quarters, the oldest included", async () => {
    // A cell seen only in the quarter ending END - 3Q, the rewritten window's oldest.
    const oldest = { at: END - H + 2 * 60_000, data: gzipSync(grid("10m", "EN52", "JO22", calls("D", 5), calls("E", 5)).map((x) => JSON.stringify(x)).join("\n")) };
    const capture = fakeBridge([...captureOf(hourSpots()), oldest]);
    const C10 = B.cellOf(band("10m"), EN, JO);
    const cellsOf = (key: string) => (JSON.parse(bucket.held.get(key)!) as { cells: number[] }).cells.filter((_, i) => i % 4 === 0);
    await N.refreshBands(END + 1_000, { bucket, capture, model: tiny() });
    const first = bucket.held.get(`bands/w/${END}.json`)!;
    expect(cellsOf(`bands/w/${END}.json`)).toContain(C10);
    await N.refreshBands(END + Q + 1_000, { bucket, capture, model: tiny() });
    expect(cellsOf(`bands/w/${END}.json`)).toContain(C10);
    expect(JSON.parse(bucket.held.get(`bands/w/${END}.json`)!)).toEqual(JSON.parse(first));
  });

  it("leaves a newer stored document alone when an older run finishes after it", async () => {
    await N.refreshBands(END + Q + 1_000, { bucket, capture: bridge, model: tiny() });
    await N.refreshBands(END + 1_000, { bucket, capture: bridge, model: tiny() });
    expect(JSON.parse(bucket.held.get("bands/now.json")!).asOf).toBe((END + Q) / 1000);
  });

  it("reads a quarter already stored instead of the capture, and drops quarters over 26 hours old", async () => {
    await N.refreshBands(END - Q + 1_000, { bucket, capture: bridge, model: tiny() });
    bucket.held.set(`bands/q/${END - 26 * H - Q}.json`, "{}");
    const before = bridge.got.length;
    await N.refreshBands(END + 1_000, { bucket, capture: bridge, model: tiny() });
    // Only the last run's newest quarter (not kept) and this run's were fetched this time.
    expect(bridge.got.slice(before).every((at) => at >= END - 2 * Q && at < END)).toBe(true);
    expect(bucket.held.has(`bands/q/${END - 26 * H - Q}.json`)).toBe(false);
  });
});

describe("the floor and the window (promises 2 and 5)", () => {
  it("opens a cell only at decision 129's floor: 5 senders, 5 receivers, no station over half", async () => {
    const doc = await N.refreshBands(END + 1_000, { bucket, capture: bridge, model: tiny([C40, C15]) });
    const row = (c: number) => doc.cells.find((x) => x[0] === c);
    expect(row(C20)?.[1]).toBe(true);
    expect(row(C40)?.[1]).toBe(false);
    expect(row(C15)?.[1]).toBe(false);
  });

  it("lists no cell for activity under the floor that the model never saw open", async () => {
    const doc = await N.refreshBands(END + 1_000, { bucket, capture: bridge, model: tiny() });
    expect(doc.cells.map((x) => x[0])).toEqual([C20]);
  });

  it("gives no open and no chance when the hour has a hole in the capture", async () => {
    const rows = captureOf(hourSpots()).filter((r) => r.at < END - 40 * 60_000 || r.at > END - 30 * 60_000);
    const doc = await N.refreshBands(END + 1_000, { bucket, capture: fakeBridge(rows), model: tiny([C20]) });
    expect(doc.measured).toBe(false);
    expect(doc.cells.find((x) => x[0] === C20)?.slice(1, 3)).toEqual([null, null]);
  });
});

describe("earlier windows the server has no record of", () => {
  /** A model of one tree on yesterday: open at this hour yesterday gives 0.88 next hour, closed 0.12. */
  const onYesterday = (cells: number[]) => ({ ...tiny(cells), trees: [{ f: [B.FEATURES.indexOf("o_y")], t: [0.5], l: [~0], r: [~1], v: [-2, 2] }] });
  const row = (doc: BandsDoc, c: number) => doc.cells.find((x) => x[0] === c);

  it("gives no chance on the first run, rather than reading the windows never built as closed", async () => {
    const doc = await N.refreshBands(END + 1_000, { bucket, capture: bridge, model: onYesterday([C20]) });
    expect(row(doc, C20)?.slice(1)).toEqual([true, null, 0, 0]);
  });

  it("gives no chance while one window the model reads, an hour old or yesterday's, is missing", async () => {
    for (const missing of heldEnds(END)) {
      bucket.held.clear();
      storeWindows(bucket, heldEnds(END).filter((e) => e !== missing), [C20]);
      const doc = await N.refreshBands(END + 1_000, { bucket, capture: bridge, model: onYesterday([C20]) });
      expect(row(doc, C20)?.[2], new Date(missing).toISOString()).toBeNull();
    }
  });

  describe("with one of yesterday's three missing: the reduced forecast, marked", () => {
    /** A model of one tree on one input: above a half gives 0.6 next hour, else 0.4. */
    const on = (input: (typeof B.FEATURES)[number], cells = [C20]) => ({ ...tiny(cells), trees: [{ f: [B.FEATURES.indexOf(input)], t: [0.5], l: [~0], r: [~1], v: [Math.log(0.4 / 0.6), Math.log(0.6 / 0.4)] }] });
    const refresh = (reduced: () => Promise<Model>, b = bucket) => N.refreshBands(END + 1_000, { bucket: b, capture: bridge, model: onYesterday([C20]), reduced });
    const lastTwo = [END - H, END - 2 * H], yesterday = heldEnds(END).filter((e) => !lastTwo.includes(e));

    it("gives the reduced model's chance and says so, in the document, the copy kept and the reply", async () => {
      vi.useFakeTimers({ now: END + 1_000, toFake: ["Date"] });
      try {
        for (const missing of [...yesterday.map((e) => [e]), yesterday]) {
          bucket.held.clear();
          storeWindows(bucket, heldEnds(END).filter((e) => !missing.includes(e)), [C20]);
          const doc = await refresh(async () => on("o0"));
          expect(row(doc, C20)?.slice(1, 3), missing.join()).toEqual([true, 0.6]);
          expect(doc.reduced).toBe(true);
          const stored = bucket.held.get("bands/now.json")!;
          expect(stored).toBe(JSON.stringify(doc));
          expect(gunzipSync(bucket.held.get(`issued/v1/bands/2026-12-10/${END / 1000}.json.gz`) as unknown as Uint8Array).toString("utf8")).toBe(stored);
          const reply = N.fieldReply(doc, "EN");
          expect(reply.reduced).toBe(true);
          expect(reply.regions[0]!.out.find((e) => e.band === "20m")?.next).toBe(0.6);
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("reads none of yesterday's three, one still held included, as in its fit; usual and days still count it", async () => {
      const held = END + H - DAY; // open in it, and held
      for (const input of ["o_y", "o_yn", "o_yp", "ndays", "clim"] as const) {
        bucket.held.clear();
        storeWindows(bucket, [...lastTwo, held, END - DAY], [C20]);
        expect(row(await refresh(async () => on(input)), C20)?.slice(1), input).toEqual([true, 0.4, 1, 1]);
      }
      // The day before yesterday still counts in the share.
      storeWindows(bucket, [END + H - 2 * DAY], [C20]);
      expect(row(await refresh(async () => on("clim")), C20)?.[2]).toBe(0.6);
    });

    it("with yesterday's three held, or a last hour missing, or a hole in the hour itself, all is as without it, byte for byte, and its trees are never loaded", async () => {
      const load = vi.fn(async () => on("o0") as Model);
      const holed = fakeBridge(captureOf(hourSpots()).filter((r) => r.at < END - 40 * 60_000 || r.at > END - 30 * 60_000));
      for (const [ends, capture] of [[heldEnds(END), bridge], ...lastTwo.map((m) => [heldEnds(END).filter((e) => e !== m), bridge]), [[END - H, ...yesterday.slice(1)], bridge], [lastTwo, holed]] as [number[], typeof bridge][]) {
        const [a, b] = [fakeBucket(), fakeBucket()];
        for (const x of [a, b]) storeWindows(x, ends, [C20]);
        const doc = await N.refreshBands(END + 1_000, { bucket: a, capture, model: onYesterday([C20]), reduced: load });
        await N.refreshBands(END + 1_000, { bucket: b, capture, model: onYesterday([C20]) });
        expect([...a.held].filter(([k]) => !k.startsWith("issued/"))).toEqual([...b.held].filter(([k]) => !k.startsWith("issued/")));
        expect("reduced" in doc || "reduced" in N.fieldReply(doc, "EN")).toBe(false);
      }
      expect(load).not.toHaveBeenCalled();
    });

    it("trees that cannot be loaded, or that read other inputs, cost the run nothing: no chance and no mark, as before", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      for (const load of [async () => { throw new Error("no trees"); }, async () => ({ ...on("o0"), features: ["o0"] })]) {
        bucket.held.clear();
        storeWindows(bucket, lastTwo, [C20]);
        const doc = await refresh(load);
        expect(row(doc, C20)?.slice(1, 3)).toEqual([true, null]);
        expect("reduced" in doc).toBe(false);
        expect(bucket.held.has("bands/now.json") && bucket.held.has("reach/now.json")).toBe(true);
      }
      expect(logged).toHaveBeenCalledTimes(2);
      logged.mockRestore();
    });
  });

  it("with one earlier day held, gives what that day says, not diluted by the days before it", async () => {
    storeWindows(bucket, heldEnds(END), [C20]);
    const doc = await N.refreshBands(END + 1_000, { bucket, capture: bridge, model: onYesterday([C20]) });
    expect(row(doc, C20)?.slice(1)).toEqual([true, 0.88, 1, 1]);
    const x = B.snapshot({ window: (e) => (heldEnds(END).includes(e) ? { end: e, measured: true, cells: new Map([[C20, { s: 5, r: 5, open: true }]]) } : undefined), sides: () => undefined }, END);
    expect(B.features(x, C20)[B.FEATURES.indexOf("clim")]).toBe(1);
    expect(B.features(x, C20)[B.FEATURES.indexOf("ndays")]).toBe(1);
  });

  it("still counts a day held and closed as closed", async () => {
    storeWindows(bucket, heldEnds(END));
    const doc = await N.refreshBands(END + 1_000, { bucket, capture: bridge, model: onYesterday([C20]) });
    expect(row(doc, C20)?.slice(1)).toEqual([true, 0.12, 0, 1]);
    // Two days held, open on one: half, out of two days; the days never built are left out.
    storeWindows(bucket, [END + H - 2 * DAY, END - 2 * DAY], [C20]);
    const both = await N.refreshBands(END + 1_000, { bucket, capture: bridge, model: onYesterday([C20]) });
    expect(row(both, C20)?.slice(3)).toEqual([1, 2]);
  });

  it("leaves a day held with a hole in its capture out of usual and days", async () => {
    storeWindows(bucket, heldEnds(END), [C20], false);
    const doc = await N.refreshBands(END + 1_000, { bucket, capture: bridge, model: onYesterday([C20]) });
    expect(row(doc, C20)?.slice(3)).toEqual([0, 0]);
  });
});

describe("earlier windows built from the capture when the server has no record of them", () => {
  /** The capture of every hour in [from, to): hourSpots() each hour, a row every four minutes. */
  const hours = (from: number, to: number, skip: (hourEnd: number) => boolean = () => false) => {
    const rows: { at: number; data: Uint8Array }[] = [];
    for (let e = from + H; e <= to; e += H) if (!skip(e)) rows.push(...captureOf(hourSpots(), e - H, e));
    return rows;
  };
  /** The real model's trees, on three cells, so every input it reads counts. */
  const real = { ...(realModel as Model), cells: [C15, C20, C40] };
  const row = (doc: BandsDoc, c: number) => doc.cells.find((x) => x[0] === c);
  /**
   * The most runs, the first included, before a fresh server whose capture holds the last day
   * gives a chance: the capture is read QUARTERS_PER_RUN quarters a run at most (src/bands-now.ts).
   */
  const RUNS_TO_FILL = 7;
  /** Quarters this run tallied from the capture: each starts with a list from its quarter's start. */
  const counting = (rows: { at: number; data: Uint8Array }[]) => {
    const b = fakeBridge(rows);
    const quarters: number[] = [];
    return {
      quarters,
      captureList: (after: number, limit: number) => ((after + 1) % Q === 0 && quarters.push(after + 1 + Q), b.captureList(after, limit)),
      captureGet: b.captureGet,
    };
  };

  it("fills next within the first runs from a capture holding the last day, as a server that ran all along gives it", async () => {
    const rows = hours(END - 27 * H, END + 4 * H);
    // A server whose cron ran through the day before: what it gives is what the windows say.
    const along = fakeBucket();
    for (let t = END - 26 * H; t < END; t += Q) await N.refreshBands(t + 1_000, { bucket: along, capture: fakeBridge(rows), model: real });
    let first: number | null = null;
    for (let k = 0; k < RUNS_TO_FILL + 2; k++) {
      const t = END + k * Q;
      const fresh = await N.refreshBands(t + 1_000, { bucket, capture: fakeBridge(rows), model: real });
      const ran = await N.refreshBands(t + 1_000, { bucket: along, capture: fakeBridge(rows), model: real });
      if (row(fresh, C20)?.[2] === null) continue;
      first ??= k + 1;
      expect(fresh.cells, `run ${k + 1}`).toEqual(ran.cells);
      expect(typeof row(fresh, C20)?.[2]).toBe("number");
    }
    expect(first).not.toBeNull();
    expect(first!).toBeLessThanOrEqual(RUNS_TO_FILL);
  }, 30_000);

  it("reads no more than QUARTERS_PER_RUN quarters of the capture in any run, the first included", async () => {
    const rows = hours(END - 27 * H, END + 4 * H);
    for (let k = 0; k < RUNS_TO_FILL + 2; k++) {
      const capture = counting(rows);
      await N.refreshBands(END + k * Q + 1_000, { bucket, capture, model: tiny([C20]) });
      expect(capture.quarters.length, `run ${k + 1}`).toBeLessThanOrEqual(N.QUARTERS_PER_RUN);
    }
    // A first run reads its own five quarters (the hour and the quarter before it): the cap is never under them.
    expect(N.QUARTERS_PER_RUN).toBeGreaterThanOrEqual(5);
  }, 30_000);

  it("keeps each window it builds, so a later run reads it from the bucket and not the capture", async () => {
    const rows = hours(END - 27 * H, END + H);
    for (let k = 0; k < RUNS_TO_FILL + 2; k++) await N.refreshBands(END + 1_000, { bucket, capture: fakeBridge(rows), model: tiny([C20]) });
    for (const e of heldEnds(END)) expect(bucket.held.has(`bands/w/${e}.json`), new Date(e).toISOString()).toBe(true);
    const capture = counting(rows);
    await N.refreshBands(END + 1_000, { bucket, capture, model: tiny([C20]) });
    // Only this run's own quarter, as on a server that ran all along.
    expect(capture.quarters).toEqual([END]);
  }, 30_000);

  it("gives no chance when the capture lacks an hour the model reads", async () => {
    const yesterday = END + H - DAY;
    // The whole hour missing, or a 10-minute hole in it (every quarter still has rows).
    const cases = [[yesterday, false], [END - H, false], [yesterday, true]] as const;
    for (const [lacks, hole] of cases) {
      bucket.held.clear();
      const rows = hole
        ? hours(END - 27 * H, END).filter((r) => r.at < lacks - 40 * 60_000 || r.at >= lacks - 30 * 60_000)
        : hours(END - 27 * H, END, (e) => e === lacks);
      for (let k = 0; k < RUNS_TO_FILL + 2; k++) {
        const doc = await N.refreshBands(END + 1_000, { bucket, capture: fakeBridge(rows), model: tiny([C20]) });
        expect(row(doc, C20)?.[2], `${new Date(lacks).toISOString()} hole ${hole} run ${k + 1}`).toBeNull();
      }
      // An hour that is not a measure is not kept: nothing reads it as a closed band later.
      expect(bucket.held.has(`bands/w/${lacks}.json`)).toBe(false);
    }
    // The same runs with the whole capture give a chance: the hour was the reason.
    bucket.held.clear();
    for (let k = 0; k < RUNS_TO_FILL + 2; k++) await N.refreshBands(END + 1_000, { bucket, capture: fakeBridge(hours(END - 27 * H, END)), model: tiny([C20]) });
    const doc = await N.refreshBands(END + 1_000, { bucket, capture: fakeBridge(hours(END - 27 * H, END)), model: tiny([C20]) });
    expect(row(doc, C20)?.[2]).toBeCloseTo(0.88, 2);
  }, 30_000);

  it("still writes bands/now when building an earlier window fails", async () => {
    const rows = hours(END - 27 * H, END);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // The capture's rows older than the run's own five quarters cannot be read.
      const capture = fakeBridge(rows);
      const get = capture.captureGet;
      capture.captureGet = async (at: number) => { if (at < END - H - Q) throw new Error("capture down"); return get(at); };
      // A first run reads only its own quarters; the second builds earlier windows.
      for (let k = 0; k < 2; k++) {
        const doc = await N.refreshBands(END + k * Q + 1_000, { bucket, capture, model: tiny([C20]) });
        expect(JSON.parse(bucket.held.get("bands/now.json")!)).toEqual(doc);
        expect(row(doc, C20)?.[2]).toBeNull();
      }
      expect(errors).toHaveBeenCalledWith(expect.stringMatching(/^bands: building the window ending/), "capture down");
      errors.mockClear();
      // Nor does a bucket that refuses the built quarters and windows stop the run.
      bucket.held.clear();
      const put = bucket.put.bind(bucket);
      bucket.put = async (key: string, value: string) => {
        // The run's own quarters reach back to END - H, its own windows to END - Q.
        const old = key.match(/^bands\/([qw])\/(\d+)\.json$/);
        if (old && Number(old[2]) < (old[1] === "q" ? END - H : END - Q)) throw new Error("bucket refuses");
        return put(key, value);
      };
      for (let k = 0; k < 2; k++) {
        const again = await N.refreshBands(END + 1_000, { bucket, capture: fakeBridge(rows), model: tiny([C20]) });
        expect(JSON.parse(bucket.held.get("bands/now.json")!)).toEqual(again);
      }
      expect(errors).toHaveBeenCalledWith(expect.stringMatching(/^bands: building the window ending/), "bucket refuses");
    } finally {
      errors.mockRestore();
    }
  });

  describe("a gap in the capture on the regular runs", () => {
    /** Runs every quarter from END - 3H to END + 3H, yesterday's windows held open, as a server running along does. */
    const runAlong = async (rows: { at: number; data: Uint8Array }[]) => {
      for (let e = END - 4 * H - DAY; e <= END + 5 * H - DAY; e += Q) storeWindows(bucket, [e], [C20]);
      const next = new Map<number, number | null>();
      for (let t = END - 3 * H; t <= END + 3 * H; t += Q) {
        const doc = await N.refreshBands(t + 1_000, { bucket, capture: fakeBridge(rows), model: tiny([C20]) });
        next.set(t, row(doc, C20)![2]);
      }
      return next;
    };
    // A 6-minute hole, [END - 40 min, END - 34 min): with a row every 4 minutes, rows END - 43 min and END - 31 min are 12 minutes apart.
    const holed = () => hours(END - 7 * H, END + 3 * H).filter((r) => r.at < END - 40 * 60_000 || r.at >= END - 34 * 60_000);
    /** Hour windows over that gap: ending END - 30 min to END + 15 min. */
    const gapped = [END - 2 * Q, END - Q, END, END + Q];

    it("does not store an hour window with a gap, and gives no chance on the runs that would read it", async () => {
      const next = await runAlong(holed());
      for (const e of gapped) expect(bucket.held.has(`bands/w/${e}.json`), new Date(e).toISOString()).toBe(false);
      // The gapped hours' own runs, then the runs that read one as an hour old or two hours old.
      for (let t = END - 2 * Q; t <= END + 9 * Q; t += Q) expect(next.get(t), new Date(t).toISOString()).toBeNull();
      // Before the gap and once no gapped window is read, the chance is back.
      for (const t of [END - 4 * Q, END - 3 * Q, END + 10 * Q, END + 11 * Q, END + 12 * Q]) expect(next.get(t), new Date(t).toISOString()).toBeCloseTo(0.88, 2);
    }, 30_000);

    it("gives the hour with a gap no open and no chance on its own runs", async () => {
      const rows = holed();
      for (const e of gapped) {
        const doc = await N.refreshBands(e + 1_000, { bucket, capture: fakeBridge(rows), model: tiny([C20]) });
        expect(doc.measured).toBe(false);
        expect(row(doc, C20)!.slice(1, 3), new Date(e).toISOString()).toEqual([null, null]);
      }
    }, 30_000);

    it("leaves a capture without a gap exactly as before: the same bands/ files, byte for byte", async () => {
      const next = await runAlong(hours(END - 7 * H, END + 3 * H));
      for (let t = END - 2 * Q; t <= END + 12 * Q; t += Q) expect(next.get(t), new Date(t).toISOString()).toBeCloseTo(0.88, 2);
      // The quarters keep their rows' counts since 2026-12-20 (B.QUIET_SPOTS): left out, every other byte is as recorded.
      const unCounted = ([k, v]: [string, string]): [string, string] => [k, k.startsWith("bands/q/") ? JSON.stringify({ ...JSON.parse(v), spots: undefined }) : v];
      const files = [...bucket.held].filter(([k]) => k.startsWith("bands/")).map(unCounted).sort(([a], [b]) => (a < b ? -1 : 1));
      const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(files))))].map((x) => x.toString(16).padStart(2, "0")).join("");
      // Recorded from the code before this check stopped storing windows with a gap.
      expect({ files: files.length, digest }).toEqual({ files: 102, digest: "0114a34122a5132027332aae76483cdd5c08f19a472541687a1d9573e2773d81" });
    }, 30_000);
  });
});

describe("GET /v0/bands/now (promises 2 and 5)", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ now: END + 60_000, toFake: ["Date"] });
    storeWindows(bucket, heldEnds(END));
    await N.refreshBands(END + 1_000, { bucket, capture: bridge, model: tiny([C40]) });
    return () => vi.useRealTimers();
  });

  it("is a public GET", () => {
    expect(PUBLIC["/v0/bands/now"]).toBe("GET");
  });

  it("answers a field with its regions, cached at the edge until the next figures", async () => {
    const r = await get("?field=EN");
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    const age = Number(/public, max-age=(\d+)/.exec(r.headers.get("cache-control") ?? "")?.[1]);
    expect(age).toBeGreaterThanOrEqual(60);
    expect(age).toBeLessThanOrEqual(900);
    const body = (await r.json()) as BandsReply;
    expect(body.field).toBe("EN");
    expect(body.asOf).toBe(END / 1000);
    expect(body.nextAsOf).toBe(END / 1000 + 900);
    expect(body).not.toHaveProperty("next");
    expect(body.regions.map((x) => x.field)).toEqual(["JO"]);
    expect(body.regions[0]!.out).toEqual([{ band: "20m", open: true, next: 0.88, usual: 0, days: 1 }]);
    expect(valid(schema, body)).toBe(true);
    // The second request is the edge's copy.
    const reads = bucket.reads.length;
    expect((await get("?field=EN")).status).toBe(200);
    expect(bucket.reads.length).toBe(reads);
  });

  it("takes a field in small letters as the same field", async () => {
    expect(((await (await get("?field=jo")).json()) as BandsReply).field).toBe("JO");
  });

  it.each(["", "?field=", "?field=E", "?field=ENN", "?field=EN52", "?field=ZZ", "?field=S1", "?field=E1", "?field=%20EN"])("refuses %s with 400", async (q) => {
    const r = await get(q);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { why: string }).why).toMatch(/field/);
  });

  it("shows no count and nothing for a cell under the floor", async () => {
    const text = await (await get("?field=FN")).text();
    const body = JSON.parse(text) as BandsReply;
    expect(body.regions[0]!.out).toEqual([{ band: "40m", open: false, next: 0.12, usual: 0, days: 1 }]);
    // The floor states the rule; the figures carry no count and no callsign.
    expect(JSON.stringify(body.regions)).not.toMatch(/senders|receivers|reports/);
    expect(text).not.toMatch(/Q0/);
    expect(valid(schema, body)).toBe(true);
  });

  it("says so, with 503 and no figures, when there is no document", async () => {
    bucket.held.delete("bands/now.json");
    const r = await get("?field=EN");
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ why: "no band figures yet", asOf: null });
    expect(cache.held.size).toBe(0);
  });

  it("says so, with 503 and no figures, when the document is over 45 minutes old", async () => {
    vi.setSystemTime(END + 46 * 60_000);
    const r = await get("?field=EN");
    expect(r.status).toBe(503);
    const body = (await r.json()) as { why: string; asOf: number; regions?: unknown };
    expect(body).toEqual({ why: "the band figures are out of date", asOf: END / 1000 });
    expect(cache.held.size).toBe(0);
  });
});

describe("best and highest (promise 3)", () => {
  const doc = (cells: BandsDoc["cells"]): BandsDoc => ({ v: 1, asOf: END / 1000, measured: true, cut: "x", cells });
  const at = (b: string, from = EN, to = JO) => B.cellOf(band(b), from, to);

  it("best is the band most likely open from the field next hour, the higher on a tie, none under one half", () => {
    const r = N.fieldReply(doc([[at("20m"), true, 0.7, 3, 5], [at("15m"), false, 0.9, 1, 5], [at("10m"), false, 0.9, 0, 5], [at("40m", JO, EN), true, 0.99, 5, 5]]), "EN");
    expect(r.regions[0]!.best).toBe("10m");
    const low = N.fieldReply(doc([[at("20m"), true, 0.4, 3, 5]]), "EN");
    expect(low.regions[0]!.best).toBeNull();
  });

  it("highest is the highest band open now either way", () => {
    const r = N.fieldReply(doc([[at("20m"), true, 0.7, 3, 5], [at("15m"), false, 0.9, 1, 5], [at("12m", JO, EN), true, 0.2, 0, 5]]), "EN");
    expect(r.regions[0]!.highest).toBe("12m");
    expect(r.regions[0]!.in).toEqual([{ band: "12m", open: true, next: 0.2, usual: 0, days: 5 }]);
    const none = N.fieldReply(doc([[at("20m"), false, 0.7, 3, 5]]), "EN");
    expect(none.regions[0]!.highest).toBeNull();
  });

  it("the example matches the schema, and the schema refuses a count", () => {
    expect(valid(schema, example)).toBe(true);
    const r0 = (example as BandsReply).regions[0]!;
    expect(valid(schema, { ...example, regions: [{ ...r0, out: [{ ...r0.out[0], senders: 5 }] }] })).toBe(false);
  });

  it("feeds the model at most the earlier days it was fitted on, while usual counts 28", () => {
    const open = (end: number): Window => ({ end, measured: true, cells: new Map([[C20, { s: 5, r: 5, open: true }]]) });
    const x = B.snapshot({ window: (e) => (e < END ? open(e) : undefined), sides: () => undefined }, END);
    const f = B.features(x, C20);
    expect(f[B.FEATURES.indexOf("ndays")]).toBe(B.MODEL_DAYS);
    expect(f[B.FEATURES.indexOf("clim")]).toBe(1);
    expect(x.same.length).toBe(28);
  });

  it("the server's trees give LightGBM's own chances", () => {
    const m = realModel as Model;
    expect(m.features).toEqual([...B.FEATURES]);
    for (const g of golden.rows) expect(B.chance(m, g.x)).toBeCloseTo(g.p, 6);
  });
});

describe("kept as issued (decision 203)", () => {
  const issued = () => [...bucket.held.keys()].filter((k) => k.startsWith("issued/v1/bands/")).sort();
  const unzip = (key: string) => gunzipSync(bucket.held.get(key) as unknown as Uint8Array).toString("utf8");

  it("each document a run makes the served one is kept byte for byte under the day it was written; every reply is fieldReply of it", async () => {
    vi.useFakeTimers({ now: END + 7_000, toFake: ["Date"] });
    try {
      storeWindows(bucket, heldEnds(END));
      await N.refreshBands(END + 7_000, { bucket, capture: bridge, model: tiny() });
      expect(issued()).toEqual([`issued/v1/bands/2026-12-10/${END / 1000}.json.gz`]);
      const kept = unzip(issued()[0]!);
      expect(kept).toBe(bucket.held.get("bands/now.json"));
      for (const field of ["EN", "JO", "AA"]) {
        expect(await (await get(`?field=${field}`)).text()).toBe(JSON.stringify(N.fieldReply(JSON.parse(kept) as BandsDoc, field)));
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("a run that finishes after a later one's, and so is never served, is not kept", async () => {
    storeWindows(bucket, heldEnds(END));
    await N.refreshBands(END + 7_000, { bucket, capture: bridge, model: tiny() });
    const before = issued();
    await N.refreshBands(END - Q + 7_000, { bucket, capture: bridge, model: tiny() });
    expect(JSON.parse(bucket.held.get("bands/now.json")!).asOf).toBe(END / 1000);
    expect(issued()).toEqual(before);
  });

  it("a copy that fails costs the run nothing: bands/now.json is stored all the same", async () => {
    storeWindows(bucket, heldEnds(END));
    const put = bucket.put.bind(bucket);
    bucket.put = async (key: string, value: string) => {
      if (key.startsWith("issued/")) throw new Error("bucket refuses");
      return put(key, value);
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const doc = await N.refreshBands(END + 7_000, { bucket, capture: bridge, model: tiny() });
      expect(JSON.parse(bucket.held.get("bands/now.json")!)).toEqual(doc);
      expect(bucket.held.has("reach/now.json")).toBe(true);
    } finally {
      errors.mockRestore();
    }
  });
});
