// Early figures on the report card: a sending figure with its own measured range for a station
// heard by 15 or more receivers in 3 or more areas (Maidenhead fields), FT8 only, from the daily
// run (a band under 50 pair-hours) and from the 15-minute cron (a station the last daily run never
// saw). Each is judged against the same station-band's full figure 7 daily runs later. The
// promises' numbers are the design's. Every callsign here is made up (Q prefix), and so is every world.
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { buildCards, earlyCheck, judgeEarly, judgeProvisional, provisionalCheck, type CardChecks, type EarlyTallies, type EarlyTally, type ModeInput } from "../src/card-build";
import { EARLY, EARLY_PM, EARLY_SEED, META_KEY, TEXT, cardRoute, frozenKey, shardKey, type EarlyFigure, type Shard, type StoredStation } from "../src/cards";
import { PROVISIONAL_KEY, STATE_KEY, frozenText, openProvisional, type FrozenJson, type ProvisionalDoc, type ProvisionalEntry } from "../src/provisional";
import { BANDS, HourBuilder, type HourTable } from "../src/station-model";
import { valid } from "./json-schema";
import atSchema from "../schema/v0/card-at-reply.schema.json";
import cardSchema from "../schema/v0/card-reply.schema.json";
import checkSchema from "../schema/v0/cards-check-reply.schema.json";
import cardExample from "../examples/v0/card-reply.json";
import checkExample from "../examples/v0/cards-check-reply.json";

const H0 = 1_796_342_400, ASOF = H0 + 86400, WEEK = 7 * 86400; // UTC midnights
const PM4 = { "50+": 2.5, "100+": 2.1, "200+": 1.6, "500+": 1.1 };
const ok = { figure: 0.9, n: 400, pass: true };
const CHECKS: CardChecks = {
  nextDay: { figure: 0.16, n: 2000, pass: true },
  coverage: { sending: { ...ok, plusMinus: PM4 }, hearing: { ...ok, plusMinus: PM4 }, balance: { ...ok, plusMinus: PM4 } },
  direction: ok, dayNight: ok, balance: ok,
};

// ---- the daily run's world: an area's stations heard by 24 receivers, and one sparse station, Q9EAR ----
type World = { mode?: string; band?: string; receivers?: number; fields?: number; area?: number; pairHours?: number; near?: boolean; many?: number };
/** Receivers by field: far ones in JO, FN and EM, near ones in the fields around the senders' own (EN52). */
const FAR = ["JO31", "FN42", "EM12"], NEAR = ["EN53", "EM59", "FN02"];
function world(w: World = {}): HourTable[] {
  const mode = w.mode ?? "FT8", band = w.band ?? "20m", grids = w.near ? NEAR : FAR, perField = w.many ?? 8;
  const fields = w.fields ?? 3, want = w.receivers ?? 15, total = w.pairHours ?? 49;
  const rx = Array.from({ length: 3 * perField }, (_, i) => ({ call: `Q2R${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`, field: i % 3, grid: grids[i % 3]! }));
  // The sparse station's receivers, taken a field at a time from its first `fields` fields.
  const heard = rx.filter((r) => r.field < fields).slice(0, want);
  if (heard.length !== want) throw new Error("the world has too few receivers");
  const tables: HourTable[] = [];
  let left = total;
  for (let h = 0; h < 24; h++) {
    const b = new HourBuilder(H0 + h * 3600, mode);
    const add = (s: string, r: (typeof rx)[number], snrDb: number) =>
      b.add({ band, mode, senderCall: s, receiverCall: r.call, senderGrid: "EN52", receiverGrid: r.grid, snrDb, rxTime: H0 + h * 3600 + 7 });
    for (let a = 0; a < (w.area ?? 5); a++) for (const r of rx) add(`Q1A${String.fromCharCode(65 + a)}`, r, -10 + a);
    // Three more sparse stations keep each path at 10+ pair-hours where the area has no station at all.
    if (h < 1) for (const c of ["Q3FA", "Q3FB", "Q3FC"]) for (const r of rx) add(c, r, -12);
    for (const r of heard) if (left > 0) add("Q9EAR", r, -14), left--;
    tables.push(b.table());
  }
  if (left) throw new Error("the world has too few hours");
  return tables;
}
const KM_NEAR = 1000;
type Over = Partial<ModeInput> & { withheld?: string[] };
function run(w: World = {}, { withheld = [], ...o }: Over = {}) {
  const t = world(w);
  return buildCards([{ mode: w.mode ?? "FT8", hours: (visit) => t.forEach(visit), checks: CHECKS, atOtherEnd: null, history: [], ...o }], { asOf: ASOF, withheld });
}
type Built = ReturnType<typeof run>;
const stored = (b: Built, call = "Q9EAR") => [...b.shards.values()].map((s) => s.stations[call]).find((x) => x)!;
const early = (b: Built, band = "20m") => stored(b).early?.[band];
const tally = (sum: number, inside: number, n: number, own = false): EarlyTally => ({ sum, inside, n, ...(own && { own: true as const }) });
/** A run whose every class had 100 cases of its own: all passing, or all failing on the mean. */
const ran = (pass: boolean): EarlyTallies => {
  const t = () => tally(pass ? 200 : 400, 90, 100, true);
  return { firstDay: [t(), t()], daily: [t(), t()] };
};

// ---- the cron's world ----
const RX = Array.from({ length: 36 }, (_, i) => ({ call: `Q2R${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`, field: i % 3 }));
const EN = 4 * 18 + 13, B = (band: string) => (BANDS as readonly string[]).indexOf(band);
type Header = Partial<FrozenJson>;
const SHOWN = { held: [null, null] as [string | null, string | null], few: [] as number[] };
/** The frozen offsets of the run before: nine known senders and the receivers at 0 dB, the area's middle station at -1 dB. */
function frozen(o: Header = {}): FrozenJson {
  const calls = [...Array.from({ length: 12 }, (_, i) => `Q1K${String.fromCharCode(65 + i)}`), ...RX.map((r) => r.call)].sort();
  return { v: 1, mode: "FT8", asOf: ASOF - 86400, held: null, provisionalHeld: [TEXT.tooFew, null], early: SHOWN, calls, offsets: [], middle: BANDS.flatMap((_, b) => [b * 324 + EN, -1]), withheld: [], ...o };
}
type Heard = { call?: string; receivers: number; fields?: number; band?: string; mode?: string; near?: boolean };
function spots(list: Heard[], rxTime = H0 + 600) {
  return list.flatMap(({ call = "Q9NEW", receivers, fields = 3, band = "20m", mode = "FT8", near = false }) => {
    const grid = (f: number) => (near ? NEAR : FAR)[f]!;
    const spot = (s: string, r: (typeof RX)[number], snrDb: number) => ({ band, mode, senderCall: s, receiverCall: r.call, senderGrid: "EN52", receiverGrid: grid(r.field), snrDb, rxTime });
    return [
      ...Array.from({ length: 12 }, (_, i) => RX.map((r) => spot(`Q1K${String.fromCharCode(65 + i)}`, r, -10))).flat(),
      ...RX.filter((r) => r.field < fields).slice(0, receivers).map((r) => spot(call, r, -4)),
    ];
  });
}
function bucketOf(files: Record<string, string | Uint8Array> = {}) {
  const held = new Map<string, string | Uint8Array>(Object.entries(files));
  return {
    held,
    async get(key: string) {
      const v = held.get(key);
      if (v === undefined) return null;
      const bytes = typeof v === "string" ? new TextEncoder().encode(v) : v;
      return { arrayBuffer: async () => Uint8Array.from(bytes).buffer, json: async <T>() => JSON.parse(new TextDecoder().decode(bytes)) as T };
    },
    async put(key: string, value: string) {
      held.set(key, value);
    },
  };
}
const NOW = (H0 + 900) * 1000;
/** One cron run over the quarter from midnight: the figures it stores. */
async function cron(list: Heard[], header: Header = {}, bucket = bucketOf()) {
  for (const mode of ["FT8", "FT4"]) bucket.held.set(frozenKey(mode), frozenText(frozen({ mode, ...header, ...(mode === "FT4" && { early: undefined }) })));
  const p = (await openProvisional(bucket, NOW))!;
  const sink = p.quarter(NOW)!;
  sink.add(spots(list));
  sink.done();
  await p.save();
  return { bucket, doc: JSON.parse(bucket.held.get(PROVISIONAL_KEY) as string) as ProvisionalDoc };
}
const entry = (doc: ProvisionalDoc, band = "20m", mode = "FT8", call = "Q9NEW") => (doc.stations[call] as Record<string, Record<string, ProvisionalEntry>>)[mode]![band]!;

/** Puts a run's shards and meta file in the bucket and asks the card's routes. */
async function gz(x: unknown) {
  return new Uint8Array(await new Response(new Blob([JSON.stringify(x)]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
}
async function serve(bucket: ReturnType<typeof bucketOf>, stations: Record<string, StoredStation>, path: string, meta: Record<string, unknown> = {}) {
  bucket.held.set(META_KEY, JSON.stringify({ v: 1, asOf: ASOF, set: "s", modes: {}, ...meta }));
  for (const [call, st] of Object.entries({ Q0NONE: { status: "thin", modes: {} } as StoredStation, ...stations })) {
    const { shardOf } = await import("../src/cards");
    const key = shardKey("s", shardOf(call)), now = bucket.held.get(key);
    const doc: Shard = now ? JSON.parse(gunzipSync(now as Uint8Array).toString()) : { v: 1, asOf: ASOF, shard: shardOf(call), models: { FT8: { atOtherEnd: LINE } }, stations: {} };
    doc.stations[call] = st;
    bucket.held.set(key, await gz(doc));
  }
  const url = new URL(path, "https://api.openspotting.org");
  const r = await cardRoute(new Request(url), url, { bucket, cache: { match: async () => undefined, put: async () => {} }, now: (ASOF + 3600) * 1000 });
  return (await r.json()) as Record<string, any>;
}
const LINE = { full: { c: -1, snr: 0.5, sending: 0.8, hearing: 0.7, error: 5.8 }, plain: { c: -2, snr: 0.55, sending: 0.8, error: 6.6 } };
/** Every shard a card request can meet: a station not in any run needs its own shard to be there. */
async function serveNewcomer(bucket: ReturnType<typeof bucketOf>, path: string, call = "Q9NEW") {
  const { shardOf } = await import("../src/cards");
  bucket.held.set(shardKey("s", shardOf(call)), await gz({ v: 1, asOf: ASOF, shard: shardOf(call), models: {}, stations: {} }));
  return serve(bucket, {}, path);
}

describe("promise 1: a daily band under 50 pair-hours gets an early figure at 15 receivers in 3 areas", () => {
  const b = run();
  it("49 pair-hours, 15 receivers in 3 fields, an area of 5: early, with the table's range; sending as today", () => {
    expect(early(b)).toEqual({ db: expect.any(Number), pm: 3.4, pairHours: 49, receivers: 15 });
    expect(early(b)!.db).toBeLessThan(0);
    const c = stored(b).modes!.FT8!["20m"]!;
    expect([c.sending, c.why.sending]).toEqual([null, TEXT.notEnough]);
    expect(stored(b).status).toBe("thin");
  });
  it("at the least a band can rest on, 15 receivers with one pair-hour each, it has one", () => {
    expect(early(run({ pairHours: 15 }))).toMatchObject({ pairHours: 15, receivers: 15 });
  });
  it("an FT4 entry on the same band gets none", async () => {
    const st = stored(b), two = { ...st, modes: { ...st.modes, FT4: st.modes!.FT8! } };
    for (const q of ["", "?band=20m"]) {
      const { bands } = await serve(bucketOf(), { Q9EAR: two }, `/v0/stations/Q9EAR/card${q}`);
      expect(bands.map((x: { mode: string; early?: unknown }) => [x.mode, x.early])).toEqual([["FT8", early(b)], ["FT4", undefined]]);
    }
  });
  it("its dB is the full figure's own formula: what one more pair-hour's full figure says, within 0.2 dB", () => {
    const full = stored(run({ pairHours: 50 })).modes!.FT8!["20m"]!.sending!;
    expect(Math.abs(full.db - early(b)!.db)).toBeLessThanOrEqual(0.2);
  });
  it("is served beside sending, in both forms", async () => {
    for (const q of ["", "?band=20m"]) {
      const body = await serve(bucketOf(), { Q9EAR: stored(b) }, `/v0/stations/Q9EAR/card${q}`);
      expect(body.status).toBe("thin");
      expect(body.bands[0]).toMatchObject({ mode: "FT8", band: "20m", sending: null, early: early(b) });
      expect(valid(cardSchema, body)).toBe(true);
    }
  });
});

describe("promise 2: one condition less and there is no early figure, and the reply is today's", () => {
  it.each<[string, World, Over]>([
    ["14 receivers", { receivers: 14 }, {}],
    ["2 areas", { fields: 2 }, {}],
    ["an area of 4 measured stations", { area: 4 }, {}],
    ["no measured station in the area", { area: 0 }, {}],
    ["50 pair-hours", { pairHours: 50 }, {}],
    ["FT4", { mode: "FT4" }, {}],
    ["withheld", {}, { withheld: ["Q9EAR"] }],
    ["the next-day check failed, which holds back every full figure", {}, { checks: { ...CHECKS, nextDay: { figure: 0.05, n: 2000, pass: false } } }],
  ])("%s", async (_, w, o) => {
    // 14 receivers and 2 fields still make the 49 pair-hours: more hours.
    const b = run(w, o), st = stored(b);
    expect(st).not.toHaveProperty("early");
    const body = await serve(bucketOf(), { Q9EAR: st }, "/v0/stations/Q9EAR/card?band=20m");
    expect(body.bands).toEqual(st.modes ? [{ mode: w.mode ?? "FT8", band: "20m", ...st.modes[w.mode ?? "FT8"]!["20m"] }] : []);
  });
});

describe("promise 3: the range by receivers and by how hard the case is", () => {
  it.each<[string, World, number]>([
    ["20m, far", {}, 3.4], ["40m, far", { band: "40m" }, 3.4],
    ["160m", { band: "160m" }, 4.0], ["80m", { band: "80m" }, 4.0], ["60m", { band: "60m" }, 4.0],
    ["a mean distance under 1,000 km", { near: true }, 4.0],
    ["29 receivers", { receivers: 29, many: 10 }, 3.4],
    ["30 receivers", { receivers: 30, many: 10 }, 3.1], ["30 receivers, near", { receivers: 30, many: 10, near: true }, 3.7],
  ])("%s", (_, w, pm) => {
    expect(early(run(w), w.band)!.pm).toBe(pm);
  });
  it("the table, dB: first day 3.9 and 2.5, daily 3.4 and 3.1, each wider when harder", () => {
    expect(EARLY_PM).toEqual({ firstDay: [[3.9, 4.6], [2.5, 3.1]], daily: [[3.4, 4.0], [3.1, 3.7]] });
    expect(EARLY).toMatchObject({ mode: "FT8", receivers: 15, many: 30, fields: 3, areaStations: 5, nearKm: KM_NEAR });
  });
});

describe("promise 4: a newcomer gets one from the cron", () => {
  it("15 receivers in 3 areas: early, with the first day's range; its sending and status as today", async () => {
    const { bucket, doc } = await cron([{ receivers: 15 }]);
    expect(entry(doc).early).toEqual({ pm: 3.9, show: true });
    for (const q of ["", "?band=20m"]) {
      const body = await serveNewcomer(bucket, `/v0/stations/Q9NEW/card${q}`);
      expect(body.status).toBe("provisional");
      expect(body.bands[0]).toMatchObject({ receivers: 15, sending: null, why: { sending: TEXT.tooFew }, early: { db: entry(doc).db, pm: 3.9, pairHours: 15, receivers: 15 } });
      expect(valid(cardSchema, body)).toBe(true);
    }
  });
  it.each<[string, Heard, Header]>([
    ["14 receivers", { receivers: 14 }, {}],
    ["15 receivers in 2 areas", { receivers: 15, fields: 2 }, {}],
    ["an area of 1 to 4 measured stations", { receivers: 15 }, { early: { held: [null, null], few: [B("20m") * 324 + EN] } }],
    ["no measured station in the area", { receivers: 15 }, { middle: [] }],
    ["FT4", { receivers: 15, mode: "FT4" }, {}],
  ])("%s: none", async (_, h, header) => {
    const { bucket, doc } = await cron([h], header);
    expect(entry(doc, "20m", h.mode)).not.toHaveProperty("early");
    const body = await serveNewcomer(bucket, "/v0/stations/Q9NEW/card");
    expect(body.status).toBe("provisional");
    expect(body.bands[0]).not.toHaveProperty("early");
  });
  it("the run lists an area of 4 measured stations as too few for the cron, and not one of 5", () => {
    const few = (area: number) => run({ area }).frozen.FT8!.early!.few;
    expect(few(4)).toContain(B("20m") * 324 + EN);
    expect(few(5)).not.toContain(B("20m") * 324 + EN);
  });
  it("a station withheld: none, kept or served", async () => {
    const { bucket, doc } = await cron([{ receivers: 15 }], { withheld: ["Q9NEW"] });
    expect(doc.stations.Q9NEW).toBe("withheld");
    expect((await serveNewcomer(bucket, "/v0/stations/Q9NEW/card")).bands).toEqual([]);
  });
  it.each([["160m", false, 4.6], ["80m", false, 4.6], ["60m", false, 4.6], ["20m", true, 4.6], ["40m", false, 3.9]] as const)("%s, near %s: ± %s", async (band, near, pm) => {
    expect(entry((await cron([{ receivers: 15, band, near }])).doc, band).early!.pm).toBe(pm);
  });
  it("the areas count over closed and open hours together, as the receivers do", async () => {
    const bucket = bucketOf({ [frozenKey("FT8")]: frozenText(frozen()) });
    let p = (await openProvisional(bucket, NOW))!;
    let sink = p.quarter(NOW)!;
    sink.add(spots([{ receivers: 12, fields: 1 }]));
    sink.done();
    await p.save();
    // The next hour, read by a later run: 12 receivers in the first field are closed; 15 in all three are open.
    const later = NOW + 3600_000;
    p = (await openProvisional(bucket, later))!;
    sink = p.quarter(later)!;
    sink.add(spots([{ receivers: 15 }], H0 + 3600 + 600));
    sink.done();
    await p.save();
    const e = entry(JSON.parse(bucket.held.get(PROVISIONAL_KEY) as string) as ProvisionalDoc);
    expect(e).toMatchObject({ pairHours: 27, receivers: 22, early: { pm: 3.9, show: true } });
    // And closed: the state keeps the areas and the distance.
    const last = later + 3600_000;
    p = (await openProvisional(bucket, last))!;
    p.quarter(last)!.done();
    await p.save();
    expect(entry(JSON.parse(bucket.held.get(PROVISIONAL_KEY) as string) as ProvisionalDoc)).toEqual(e);
  });
});

describe("promise 5: today's provisional figure at 30+ receivers stays, with the early one beside it", () => {
  it("sending with pm null, unchanged, and early with the same dB", async () => {
    const { bucket } = await cron([{ receivers: 30 }]);
    const [b] = (await serveNewcomer(bucket, "/v0/stations/Q9NEW/card")).bands;
    const { early: e, ...rest } = b;
    expect(e).toEqual({ db: b.sending.db, pm: 2.5, pairHours: 30, receivers: 30 });
    const old = await cron([{ receivers: 30 }], { early: undefined });
    expect(rest).toEqual((await serveNewcomer(old.bucket, "/v0/stations/Q9NEW/card")).bands[0]);
    expect(rest.sending).toEqual({ db: e.db, pm: null, pairHours: 30, receivers: 30 });
  });
});

describe("promise 6: files from before", () => {
  it("a frozen header without early: no early figure, and the rest as today", async () => {
    const { doc } = await cron([{ receivers: 30 }], { early: undefined });
    expect(entry(doc)).toEqual({ db: expect.any(Number), pairHours: 30, receivers: 30 });
  });
  it("a state without the new keys is read; its bands use the harder range until a report brings a distance", async () => {
    const hour = H0 - 3600;
    const b = { sum: 30, n: 15, r: Array.from({ length: 15 }, (_, i) => i) };
    const state = { v: 1, through: (H0 - 900) * 1000, closedBefore: hour, modes: { FT8: { calls: { Q9OLD: { f: { [EN]: 3 }, b: { "20m": b }, last: hour } }, open: {} } } };
    const { doc } = await cron([{ receivers: 15 }], {}, bucketOf({ [STATE_KEY]: JSON.stringify(state) }));
    // Its areas are not known either: none yet, never a guess.
    expect(entry(doc, "20m", "FT8", "Q9OLD")).toMatchObject({ receivers: 15, db: expect.any(Number) });
    expect(entry(doc, "20m", "FT8", "Q9OLD")).not.toHaveProperty("early");
    expect(entry(doc).early).toBeDefined();
  });
});

describe("promise 7: judged against the full figure of exactly 7 daily runs later", () => {
  const kept = {
    Q1AA: { "20m": { f: [1, 3.9, 15] as [number, number, number], d: [2, 3.4, 20] as [number, number, number] } },
    Q1AB: { "20m": { d: [0, 3.1, 30] as [number, number, number] }, "40m": { f: [-5, 2.5, 31] as [number, number, number] } },
    Q1GONE: { "20m": { d: [0, 3.4, 15] as [number, number, number] } },
  };
  const figures = { Q1AA: { "20m": [4.9, null] }, Q1AB: { "20m": [3.2, null], "40m": [null, 1] }, Q1GONE: { "20m": [9, null] } } as Record<string, Record<string, [number | null, number | null]>>;
  it("each class its own: the summed difference, how many inside the printed range (its edge counts), how many", () => {
    expect(judgeEarly(kept, figures, new Set(["Q1GONE"]))).toEqual({
      firstDay: [{ sum: 3.9, inside: 1, n: 1 }, { sum: 0, inside: 0, n: 0 }],
      daily: [{ sum: 2.9, inside: 1, n: 1 }, { sum: 3.2, inside: 0, n: 1 }],
    });
  });
  it("the run uses the file 7 days older, no other, and judges figures it held back", () => {
    const at = (asOf: number) => ({ asOf, figures: {}, shown: {}, early: { Q1AA: { "20m": { d: [0, 3.4, 15] as [number, number, number] } } } });
    const n = (b: Built) => b.early.FT8!.tallies.daily[0].n;
    expect(n(run({}, { history: [at(ASOF - WEEK)] }))).toBe(1);
    expect(n(run({}, { history: [at(ASOF - 2 * WEEK)] }))).toBe(0);
    expect(n(run({}, { history: [at(ASOF - WEEK)], earlyRuns: [ran(false)] }))).toBe(1);
    expect(n(run({}, { history: [at(ASOF - WEEK)], withheld: ["Q1AA"] }))).toBe(0);
  });
  it("the run keeps its own daily figures and the cron's first-day ones, shown or held, none of a withheld station", async () => {
    const { doc } = await cron([{ receivers: 15 }, { call: "Q9GONE", receivers: 15 }], { early: { held: [TEXT.failed, null], few: [] } });
    expect(entry(doc).early).toEqual({ pm: 3.9, show: false });
    for (const pass of [true, false]) {
      const b = run({}, { firstDay: doc, earlyRuns: [ran(pass)], withheld: ["Q9GONE"] });
      const { Q9EAR, Q9NEW, Q9GONE } = b.figures.FT8!.early!;
      expect([Q9EAR, Q9NEW, Q9GONE]).toEqual([{ "20m": { d: [expect.any(Number), 3.4, 15] } }, { "20m": { f: [entry(doc).db, 3.9, 15] } }, undefined]);
    }
    expect(run({}, { withheld: ["Q9EAR"] }).figures.FT8!.early).not.toHaveProperty("Q9EAR");
  });
  it("first-day figures from offsets of this very run (a day built again) or from long after the day are not kept: they rest on days they would be judged by", async () => {
    const { doc } = await cron([{ receivers: 15 }]);
    expect(doc.run).toBe(ASOF - 86400);
    const f = (d: ProvisionalDoc) => run({}, { firstDay: d }).figures.FT8!.early!.Q9NEW;
    expect(f({ ...doc, asOf: ASOF + 3600 })).toBeDefined();
    expect(f({ ...doc, asOf: ASOF + 3600, run: ASOF })).toBeUndefined();
    expect(f({ ...doc, asOf: ASOF + 7 * 3600 })).toBeUndefined();
    expect(f({ ...doc, asOf: ASOF - 86400 })).toBeUndefined();
  });
});

describe("promise 8: a class shows only while its check passes", () => {
  const seed = { sum: 220, inside: 80, n: 100 }, none = tally(0, 0, 0);
  it("100 cases, a mean of at most 2.5 dB and 75% inside", () => {
    expect(earlyCheck(tally(250, 75, 100), [], seed)).toEqual({ figure: 2.5, inside: 0.75, n: 100, pass: true, runs: 1 });
    expect(earlyCheck(tally(250.1, 75, 100), [], seed)).toMatchObject({ pass: false, why: TEXT.failed });
    expect(earlyCheck(tally(250, 74, 100), [], seed)).toMatchObject({ pass: false, why: TEXT.failed });
  });
  it("short of 100 it adds the 6 runs before, no more", () => {
    expect(earlyCheck(tally(20, 9, 10), [tally(180, 72, 90)], seed)).toMatchObject({ n: 100, runs: 2, pass: true });
    expect(earlyCheck(tally(0, 0, 10), Array.from({ length: 9 }, () => tally(0, 10, 10)), seed)).toMatchObject({ n: 70, runs: 7 });
  });
  it("a failed class is absent everywhere, its figures still kept, the text on the check", async () => {
    const b = run({}, { earlyRuns: [ran(false)] });
    expect([...b.shards.values()].some((s) => Object.values(s.stations).some((x) => x.early))).toBe(false);
    expect(b.figures.FT8!.early!.Q9EAR).toBeDefined();
    expect(b.early.FT8!.checks.daily["15-29"]).toMatchObject({ pass: false, why: TEXT.failed });
    expect(b.frozen.FT8!.early!.held).toEqual([TEXT.failed, TEXT.failed]);
    const { bucket } = await cron([{ receivers: 15 }], { early: b.frozen.FT8!.early });
    expect((await serveNewcomer(bucket, "/v0/stations/Q9NEW/card")).bands[0]).not.toHaveProperty("early");
  });
  it("the next-day check failing holds the first-day kind back too", () => {
    const b = run({}, { checks: { ...CHECKS, nextDay: { figure: 0.05, n: 2000, pass: false } }, earlyRuns: [ran(true)] });
    expect(b.frozen.FT8!.early!.held).toEqual([TEXT.failed, TEXT.failed]);
  });
  it("each class alone: the daily 15-29 failing leaves the first day's shown", () => {
    const r = ran(true);
    r.daily[0] = tally(400, 90, 100, true);
    const b = run({}, { earlyRuns: [r] });
    expect(early(b)).toBeUndefined();
    expect(b.frozen.FT8!.early!.held).toEqual([null, null]);
  });

  describe("the seed: the study's cases, until a class has 100 of its own", () => {
    it("decides alone and is labelled while the live cases are fewer; the live ones are given apart, never added in", () => {
      const c = earlyCheck(tally(500, 1, 99), [], seed);
      expect(c).toEqual({ figure: 5.05, inside: 0.01, n: 99, pass: true, runs: 1, seed: { figure: 2.2, inside: 0.8, n: 100, days: ["2026-12-16", "2026-12-19"] } });
      expect(earlyCheck(none, [], seed)).toMatchObject({ figure: null, inside: null, n: 0, pass: true });
    });
    it("stops at the 100th live case, whichever way they fall", () => {
      expect(earlyCheck(tally(500, 1, 100), [], seed)).toEqual({ figure: 5, inside: 0.01, n: 100, pass: false, runs: 1, why: TEXT.failed });
      expect(earlyCheck(tally(200, 90, 100), [], { sum: 900, inside: 0, n: 100 })).toMatchObject({ pass: true });
    });
    it("never comes back: once a class has had 100 of its own, fewer again is too few to judge", () => {
      const c = earlyCheck(tally(5, 5, 5), [none, tally(0, 0, 0, true)], seed);
      expect(c).toMatchObject({ n: 5, pass: false, why: TEXT.tooFew });
      expect(c).not.toHaveProperty("seed");
    });
    it("the run hands that on to the next runs, from its own cases or an earlier run's word", () => {
      const tallies = (o: Over) => run({}, o).early.FT8!.tallies;
      expect(tallies({}).daily[0]).toEqual({ sum: 0, inside: 0, n: 0 });
      const once: EarlyTallies = { firstDay: [none, none], daily: [tally(200, 90, 100, true), none] };
      expect(tallies({ earlyRuns: [once] }).daily).toEqual([{ sum: 0, inside: 0, n: 0, own: true }, none]);
      const passedOn: EarlyTallies = { firstDay: [none, none], daily: [tally(0, 0, 0, true), none] };
      expect(tallies({ earlyRuns: [passedOn] }).daily[0].own).toBe(true);
      // Pooled past 100 by today's and the runs before.
      const two: EarlyTallies = { firstDay: [none, none], daily: [tally(100, 50, 50), none] };
      expect(tallies({ earlyRuns: [two, two] }).daily[0].own).toBe(true);
    });
    it("a seed that does not itself pass shows nothing", () => {
      expect(earlyCheck(none, [], { sum: 251, inside: 90, n: 100 })).toMatchObject({ pass: false, why: TEXT.failed });
      expect(earlyCheck(none, [], { sum: 200, inside: 74, n: 100 })).toMatchObject({ pass: false, why: TEXT.failed });
      expect(earlyCheck(none, [], { sum: 100, inside: 90, n: 99 })).toMatchObject({ pass: false, why: TEXT.tooFew });
    });
    it("what is in the repository: a sum and two counts a class, nothing else, and the days they are from", () => {
      expect(Object.keys(EARLY_SEED).sort()).toEqual(["daily", "days", "firstDay"]);
      expect(EARLY_SEED.days).toEqual(["2026-12-16", "2026-12-19"]);
      for (const c of [...EARLY_SEED.firstDay, ...EARLY_SEED.daily]) {
        expect(Object.keys(c).sort()).toEqual(["inside", "n", "sum"]);
        expect(c.inside).toBeLessThanOrEqual(c.n);
        expect(c.n).toBeGreaterThanOrEqual(100);
      }
      // As it stands, every class's seed passes.
      for (const c of [...EARLY_SEED.firstDay, ...EARLY_SEED.daily]) expect(earlyCheck(none, [], c).pass).toBe(true);
    });
  });
});

describe("promise 9: nothing else in a run changes", () => {
  it("shown or not: the same areas, figures, shown, frozen offsets and middles, and the same cards but for early", () => {
    const a = run({}, { earlyRuns: [ran(true)] }), b = run({}, { earlyRuns: [ran(false)] });
    expect(early(a)).toBeDefined();
    expect(a.areas).toEqual(b.areas);
    for (const k of ["figures", "shown"] as const) expect(a.figures.FT8![k]).toEqual(b.figures.FT8![k]);
    expect(a.figures.FT8!.figures).not.toHaveProperty("Q9EAR");
    expect(a.frozen.FT8!.middle).toEqual(b.frozen.FT8!.middle);
    expect(a.frozen.FT8!.offsets).toEqual(b.frozen.FT8!.offsets);
    expect(a.counts).toEqual(b.counts);
    for (const [k, s] of a.shards) expect(Object.fromEntries(Object.entries(s.stations).map(([c, { early: _, ...st }]) => [c, st]))).toEqual(b.shards.get(k)!.stations);
    // The area's own numbers count its five measured stations, not the sparse ones.
    expect(a.areas.find((x) => x.field === "EN")!.sending.stations).toBe(5);
  });
  it("an early figure is stored beside a station's bands, never inside one: a server from before cannot serve it", () => {
    expect(JSON.stringify(stored(run()).modes)).not.toContain("early");
  });
});

describe("promise 10: the expected report at the other station does not use one", () => {
  it("two stations with only early figures: not enough data", async () => {
    const st = stored(run());
    const body = await serve(bucketOf(), { Q9EAR: st, Q8EAR: st }, "/v0/stations/Q9EAR/at/Q8EAR?band=20m&snr=-10");
    expect(body).toMatchObject({ expected: null, line: null, why: TEXT.notEnough });
    expect(valid(atSchema, body)).toBe(true);
  });
});

describe("promise 11: no dB under 15 receivers, and none without a range under 30", () => {
  it("the check of figures without a range counts no case under 30 receivers, so that class is never shown", () => {
    const e = (receivers: number) => ({ db: 0, pairHours: 40, receivers });
    const doc = { v: 1 as const, asOf: ASOF, stations: Object.fromEntries([10, 14, 15, 29, 30].map((r) => [`Q1R${r}`, { FT8: { "20m": e(r) } }])) };
    const figures = Object.fromEntries([10, 14, 15, 29, 30].map((r) => [`Q1R${r}`, { "20m": [1, null] as [number, null] }]));
    const [low, high] = judgeProvisional(doc, "FT8", figures, H0);
    expect([low, high]).toEqual([{ sum: 0, n: 0 }, { sum: 1, n: 1 }]);
    expect(provisionalCheck(low, [low], 2.5)).toMatchObject({ pass: false, why: TEXT.tooFew });
  });
  it.each([9, 10, 14])("%i receivers: no dB in the reply", async (receivers) => {
    const { bucket } = await cron([{ receivers }]);
    expect(JSON.stringify((await serveNewcomer(bucket, "/v0/stations/Q9NEW/card?band=20m")).bands)).not.toContain('"db"');
  });
});

describe("promise 12: the schemas and the examples", () => {
  const figure: EarlyFigure = { db: -1.8, pm: 3.4, pairHours: 31, receivers: 22 };
  const withEarly = (e: unknown) => ({ ...cardExample, bands: [{ mode: "FT8", band: "20m", sending: null, hearing: null, why: { sending: "not enough data", hearing: "not enough data" }, early: e }] });
  it("the card's schema takes an early figure, never null, never without its range or under 15 receivers", () => {
    expect(valid(cardSchema, withEarly(figure))).toBe(true);
    for (const bad of [null, { ...figure, pm: null }, { ...figure, receivers: 14 }, { ...figure, pairHours: 0 }, { ...figure, x: 1 }]) expect(valid(cardSchema, withEarly(bad)), JSON.stringify(bad)).toBe(false);
  });
  it("the card's example shows one", () => {
    expect(cardExample.bands.filter((b) => "early" in b)).toHaveLength(1);
    expect(valid(cardSchema, cardExample)).toBe(true);
  });
  it("the check: each class, its floors and its seed, served beside the others, FT8 only", async () => {
    const { modes } = checkExample, { early: _, ...checks } = modes.FT8.checks, { early: __, ...floors } = modes.FT8.floors;
    const FT8 = { ...modes.FT8, checks, floors };
    const b = run();
    const early = { FT8: { checks: b.early.FT8!.checks, floors: { mean: 2.5, inside: 0.75 } } };
    const body = await serve(bucketOf(), {}, "/v0/cards/check", { modes: { FT8, FT4: FT8 }, early });
    expect(body.modes.FT8).toEqual({ ...FT8, checks: { ...checks, early: early.FT8.checks }, floors: { ...floors, early: early.FT8.floors } });
    expect(body.modes.FT4).toEqual(FT8);
    for (const kind of ["firstDay", "daily"]) for (const cl of ["15-29", "30+"]) expect(body.modes.FT8.checks.early[kind][cl]).toMatchObject({ figure: null, inside: null, n: 0, pass: true, seed: { days: EARLY_SEED.days } });
    expect(valid(checkSchema, body)).toBe(true);
    expect(valid(checkSchema, checkExample)).toBe(true);
    expect(checkExample.modes.FT8.checks).toHaveProperty("early");
  });
  it("a run from before early figures: the check as it was", async () => {
    const { early: _, ...checks } = checkExample.modes.FT8.checks, { early: __, ...floors } = checkExample.modes.FT8.floors;
    const modes = { FT8: { ...checkExample.modes.FT8, checks, floors } };
    expect((await serve(bucketOf(), {}, "/v0/cards/check", { modes })).modes).toEqual(modes);
  });
});
