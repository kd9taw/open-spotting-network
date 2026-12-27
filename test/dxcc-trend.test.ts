// The correction of the DXCC forecast for a band that is rising or falling (src/dxcc.ts, TREND):
// its definition against fixed numbers from the study that fitted it, and every case in which a
// chance must be exactly the trees' own. Entities and areas only; no callsign.
import { gunzipSync, gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HOUR_MS as H, NOW_BANDS, fieldIndex, stationId } from "../src/bands";
import { WITHHELD_KEY } from "../src/card-shape";
import { INPUTS, TREND, TREND_HOURS, TREND_LEAST, TREND_MIN_144, TREND_MIN_24, TREND_T3, TREND_T7, bandPairs, bandTrends, hourToJson, keyOf, withTrend, type DxModel, type FieldDoc, type Hour } from "../src/dxcc";
import { COUNTED_PER_RUN, dxccReply, refreshDxcc } from "../src/dxcc-next";
import modelText from "../src/dxcc-model.json";
import schema from "../schema/v0/dxcc-next-reply.schema.json";
import golden from "./dxcc-trend-golden.json";
import { valid } from "./json-schema";

const END = Date.UTC(2026, 11, 10, 12, 0), AT = END + 7 * 60_000;
const EN = fieldIndex("EN"), JO = fieldIndex("JO"), B20 = NOW_BANDS.indexOf("20m"), B12 = NOW_BANDS.indexOf("12m");
const old = (v: number) => 1 / (1 + Math.exp(-v)), r2 = (x: number) => Math.round(x * 100) / 100;
/** The trees' chances of the model below: not heard, heard. */
const LOW = old(-1), HIGH = old(1);
const model = (o: Partial<DxModel> = {}): DxModel => ({
  features: [...INPUTS], cut: TREND.model, modes: ["FT8", "FT4"], fields: null, baseline: { coef: [0, 0, 0], intercept: 0 },
  trees: [{ f: [0], t: [0.5], l: [~0], r: [~1], v: [-1, 1] }], ...o,
});
const every = (n: number, end = END) => new Map(Array.from({ length: TREND_HOURS }, (_, k) => [end - k * H, new Array<number>(NOW_BANDS.length).fill(n)]));

describe("the definition: the study's", () => {
  const pairs = new Map(golden.pairs.map((p, i) => [golden.first + i * H, p]));

  it("both trends of every band, and the chances they give, are the study's numbers", () => {
    for (const c of golden.cases) {
      const t = bandTrends(pairs, c.end)!;
      NOW_BANDS.forEach((_, b) => {
        expect(t[b]![0]).toBeCloseTo(c.t3[b]!, 12);
        expect(t[b]![1]).toBeCloseTo(c.t7[b]!, 12);
        c.old.forEach((p, i) => expect(withTrend(p, t[b])).toBeCloseTo(c.new[b]![i]!, 12));
      });
    }
  });

  it("counts each area and entity of a band once, however many stations, over every area", () => {
    const got = bandPairs([keyOf(EN, B20, 291), keyOf(EN, B20, 230), keyOf(JO, B20, 230), keyOf(JO, B12, 1)]);
    expect(got).toEqual(NOW_BANDS.map((b) => (b === "20m" ? 3 : b === "12m" ? 1 : 0)));
  });

  it("the shipped trees are the ones it was fitted on, and its own cut is the end of the days it was fitted on", () => {
    expect((JSON.parse(modelText as unknown as string) as DxModel).cut).toBe(TREND.model);
    expect(TREND.cut).toBe("2026-12-27T00:00:00Z");
  });
});

describe("when it cannot be worked out, the chance is the trees' own", () => {
  /** An hour that does not count: missing, not a measure, cut short, unreadable. */
  const LOST = [undefined, [], [1, 2, 3], null] as const;
  const without = (backs: number[], lost: (typeof LOST)[number], p = every(100)) => {
    for (const k of backs) if (lost === undefined) p.delete(END - k * H);
    else p.set(END - k * H, lost as never);
    return p;
  };
  const from = (k: number, n: number) => Array.from({ length: n }, (_, i) => k + i);

  it("any one of the last 24 hours, or of the same 3 yesterday, lost: no band has a trend; any other one lost: they all do", () => {
    for (const lost of LOST) for (let k = 0; k < TREND_HOURS; k++) {
      const t = bandTrends(without([k], lost), END);
      if (k < 27) expect(t, `${k} back`).toBeNull();
      else expect(t, `${k} back`).toEqual(NOW_BANDS.map(() => [0, 0]));
    }
  });

  it("24 of the last 24 hours are enough and 23 are not; 140 of the 144 before are and 139 are not", () => {
    expect([TREND_MIN_24, TREND_MIN_144]).toEqual([24, 140]);
    expect(bandTrends(every(100), END)).not.toBeNull();
    for (const lost of LOST) {
      expect(bandTrends(without([10], lost), END)).toBeNull();
      expect(bandTrends(without(from(27, 4), lost), END)).not.toBeNull();
      expect(bandTrends(without(from(27, 5), lost), END)).toBeNull();
    }
  });

  it("a lost hour is left out of the averages, never counted as zero", () => {
    const p = every(100);
    for (let k = 24; k < TREND_HOURS; k++) p.get(END - k * H)![B12] = 200;
    const whole = bandTrends(p, END)!;
    expect(bandTrends(without(from(27, 4), undefined, p), END)).toEqual(whole);
    // Against the study's own averages over the measured hours, holes and all.
    for (const c of golden.holes) {
      const real = new Map(golden.pairs.map((v, i) => [golden.first + i * H, v]));
      for (const e of c.lost) real.delete(e);
      const t = bandTrends(real, c.end)!;
      NOW_BANDS.forEach((_, b) => {
        expect(t[b]![0]).toBeCloseTo(c.t3[b]!, 12);
        expect(t[b]![1]).toBeCloseTo(c.t7[b]!, 12);
      });
    }
  });

  it("a band too thin on any of the four sides, or with a count that is no number, has none; the others keep theirs", () => {
    const sides = [[0, 3], [24, 27], [0, 24], [24, TREND_HOURS]] as const;
    for (const [from, to] of sides) {
      const p = every(100);
      for (let k = from; k < to; k++) p.get(END - k * H)![B12] = TREND_LEAST - 1;
      const t = bandTrends(p, END)!;
      expect(t[B12], `${from} to ${to}`).toBeNull();
      expect(t[B20]).toEqual([0, 0]);
    }
    for (const bad of [NaN, null, "x", Infinity]) {
      const p = every(100);
      p.get(END - 100 * H)![B12] = bad as never;
      expect(bandTrends(p, END)![B12]).toBeNull();
      expect(bandTrends(p, END)![B20]).toEqual([0, 0]);
    }
    expect(bandTrends(every(0), END)).toBeNull();
  });

  it("a trend beyond any the fit saw is held at the limit, each of the two at each end; one inside is left as it is", () => {
    expect([TREND_T3, TREND_T7]).toEqual([[-1.0618, 1.6458], [-0.9688, 0.6061]]);
    // The last 3 hours at `now`, the rest of the last 24 at `day`, all before at 1,000.
    const at = (now: number, day: number) => {
      const p = every(1000);
      for (let k = 0; k < 24; k++) p.set(END - k * H, every(k < 3 ? now : day).get(END)!);
      return bandTrends(p, END)![B20]!;
    };
    expect(at(100, 1000)[0]).toBe(TREND_T3[0]);
    expect(at(9000, 1000)[0]).toBe(TREND_T3[1]);
    expect(at(1000, 100)).toEqual([0, TREND_T7[0]]);
    expect(at(1000, 3000)).toEqual([0, TREND_T7[1]]);
    expect(at(400, 1000)[0]).toBeCloseTo(Math.log(405 / 1005), 12);
    expect(at(1000, 1200)[1]).toBeCloseTo(Math.log(1180 / 1005), 12);
  });

  it("no trend, or numbers that are not finite, give the old chance to the last digit", () => {
    for (const p of [0, 1e-9, 0.1234567890123, 0.5, 1]) {
      for (const t of [null, undefined, [NaN, 0], [0, NaN], [Infinity, -Infinity]] as const) expect(withTrend(p, t as never)).toBe(p);
    }
  });

  it("stays inside 0 to 1, whatever the trend", () => {
    for (const p of [0, 0.5, 1]) for (const t of [-1e3, -7, 0, 7, 1e3]) {
      const q = withTrend(p, [t, t]);
      expect(q).toBeGreaterThanOrEqual(0);
      expect(q).toBeLessThanOrEqual(1);
    }
  });
});

// ---------------------------------------------------------------------------- the hourly run
function fakeBucket() {
  const held = new Map<string, string | Uint8Array>([[WITHHELD_KEY, JSON.stringify({ v: 1, at: 0, calls: [] })]]);
  const reads: string[] = [];
  return {
    held, reads,
    async get(key: string) {
      reads.push(key);
      const v = held.get(key) as string | undefined;
      return v === undefined ? null : { json: async () => JSON.parse(v), text: async () => v };
    },
    async put(key: string, v: string | Uint8Array) { held.set(key, v); },
    async delete(key: string | string[]) { for (const k of [key].flat()) held.delete(k); },
    async list(o: { prefix: string }) { return { objects: [...held.keys()].filter((k) => k.startsWith(o.prefix)).sort().map((key) => ({ key })), truncated: false }; },
  };
}
type Bucket = ReturnType<typeof fakeBucket>;
/** An hour with 20m open to `n20` entities in EN and 12m to `n12`, one station each. */
function hour(end: number, n20 = 40, n12 = 40, measured = true): Hour {
  const h: Hour = { end, measured, n: new Map(), r: new Map(), g: new Map(), ga: new Map(), fa: new Map() };
  if (measured) for (const [b, n] of [[B20, n20], [B12, n12]] as const) for (let e = 1; e <= n; e++) {
    h.n.set(keyOf(EN, b, e), 1);
    h.r.set(EN * 16 + b, 1);
    for (const [m, k] of [[h.g, b * 1024 + e], [h.ga, e], [h.fa, EN * 1024 + e]] as const) m.set(k, 1);
  }
  return h;
}
/** 12m falls: 40 entities until yesterday, 20 in the last 24 hours. */
const falling = (e: number) => hour(e, 40, e > END - 24 * H ? 20 : 40);
/** A server that has run for eight days, its hours counted or, `counted` false, as the version before left it. */
function server(o: { each?: (e: number) => Hour | null; counted?: boolean } = {}): Bucket {
  const b = fakeBucket(), hours: number[] = [], known = new Map<number, number>(), pairs: Record<string, number[]> = {};
  for (let k = 191; k >= 0; k--) {
    const h = (o.each ?? falling)(END - k * H);
    if (!h) continue;
    b.held.set(`dxcc/h/${h.end}.json`, JSON.stringify(hourToJson(h)));
    hours.push(h.end);
    pairs[h.end] = h.measured ? bandPairs(h.n.keys()) : [];
    for (const key of h.n.keys()) known.set(key, h.end / H);
  }
  b.held.set("dxcc/state.json", JSON.stringify({ v: 1, hours, known: [...known].flat(), ...(o.counted === false ? {} : { pairs }) }));
  return b;
}
/** The capture starts here, so that no run makes an earlier hour again. */
const FROM = END - 2 * H;
/** Reports all through since, with nothing the forecast counts: measured and empty. */
const bridge = {
  captureList: async (after: number, limit: number) => Array.from({ length: Math.min(limit, 5000) }, (_, i) => ({ at: Math.max(FROM, (Math.floor(after / 60_000) + 1) * 60_000) + i * 60_000, spots: 20_000 })).filter((r) => r.at < END + 8 * H),
  captureGet: async () => gzipSync(""),
};
const run = (b: Bucket, m = model(), at = AT, reduced?: () => Promise<DxModel>, capture = bridge) => refreshDxcc(at, { bucket: b as never, capture, model: m, ...(reduced && { reduced }) });
const read = (b: Bucket, key: string) => JSON.parse(b.held.get(key) as string);
const next = (b: Bucket) => new Map((read(b, "dxcc/next/EN.json") as FieldDoc).rows.map((r) => [`${r[0]} ${r[1]}`, r[3]]));

describe("in the hourly run", () => {
  let logged: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    logged = vi.spyOn(console, "error").mockImplementation(() => {});
    return () => void logged.mockRestore();
  });
  const t12 = [Math.log(25 / 45), Math.log(25 / 45)] as [number, number], t20 = [0, 0] as [number, number];

  it("the chances served, stored for the grade and kept as issued are the corrected ones, under the correction's own cut", async () => {
    const b = server();
    await run(b);
    const said = next(b);
    expect(said.get("12m 1")).toBe(r2(withTrend(HIGH, t12)));
    expect(said.get("12m 30")).toBe(r2(withTrend(LOW, t12)));
    expect(said.get("20m 1")).toBe(r2(withTrend(HIGH, t20)));
    expect(said.get("12m 1")).toBeLessThan(r2(HIGH));
    const last = read(b, "dxcc/last.json");
    expect(last.cut).toBe(TREND.cut);
    expect(last.p[last.keys.indexOf(keyOf(EN, B12, 1))]).toBeCloseTo(withTrend(HIGH, t12), 4);
    const index = read(b, "dxcc/next.json");
    expect(index.cut).toBe(TREND.cut);
    expect(Object.keys(index.trend).sort()).toEqual(["12m", "20m"]);
    expect(index.trend["12m"][0]).toBeCloseTo(t12[0], 4);
    const kept = gunzipSync(b.held.get([...b.held.keys()].find((k) => k.startsWith("issued/v1/dxcc-next/"))!) as Uint8Array).toString().split("\n");
    expect(kept[0]).toBe(b.held.get("dxcc/next.json"));
    expect(kept[1]).toBe(b.held.get("dxcc/next/EN.json"));
  });

  it("the reply keeps its shape, and says nothing of the trend", async () => {
    const b = server();
    await run(b);
    const reply = dxccReply(read(b, "dxcc/next/EN.json"), "EN", null);
    expect(valid(schema, JSON.parse(JSON.stringify(reply)))).toBe(true);
    expect(Object.keys(reply).sort()).toEqual([...schema.required].sort());
    expect(reply.cut).toBe(TREND.cut);
  });

  it("reads no more than a run without it, once every hour is counted", async () => {
    const a = server(), b = server();
    await run(a);
    await run(b, model({ cut: "2026-12-10T00:00:00Z" }));
    expect(a.reads).toEqual(b.reads);
  });

  /** All a run leaves but the counts: as without the correction, byte for byte. */
  const left = (b: Bucket) => {
    const { pairs: _, ...state } = read(b, "dxcc/state.json");
    return { ...Object.fromEntries([...b.held].filter(([k]) => k.startsWith("dxcc/") && k !== "dxcc/state.json")), state };
  };
  /** The same run with the hours not counted and none to count them: today's figures. */
  const without = async (b: Bucket, reduced?: () => Promise<DxModel>) => {
    const { pairs: _, ...state } = read(b, "dxcc/state.json");
    b.held.set("dxcc/state.json", JSON.stringify(state));
    await run(b, model(), AT, reduced);
    expect(read(b, "dxcc/next.json").trend).toBeUndefined();
    return left(b);
  };

  it("5 of the 144 hours missing or not a measure: every figure is as without it, under the trees' cut; with 4 it is corrected", async () => {
    const lost = (e: number, n: number) => e <= END - 100 * H && e > END - (100 + n) * H;
    const c = server({ each: (e) => (lost(e, 4) ? hour(e, 0, 0, false) : falling(e)) });
    await run(c);
    expect(next(c).get("12m 1")).toBe(r2(withTrend(HIGH, t12)));
    for (const each of [(e: number) => (lost(e, 5) ? null : falling(e)), (e: number) => (lost(e, 5) ? hour(e, 0, 0, false) : falling(e))]) {
      const b = server({ each });
      await run(b);
      expect(next(b).get("12m 1")).toBe(r2(HIGH));
      expect(read(b, "dxcc/next.json").cut).toBe(TREND.model);
      expect(left(b)).toEqual(await without(server({ each })));
    }
  });

  it("the reduced forecast is not corrected", async () => {
    const each = (e: number) => (e === END - 23 * H ? null : falling(e)), reduced = async () => model({ trees: [{ f: [0], t: [0.5], l: [~0], r: [~1], v: [-2, 2] }] });
    const b = server({ each });
    await run(b, model(), AT, reduced);
    expect(next(b).get("12m 1")).toBe(r2(old(2)));
    expect(dxccReply(read(b, "dxcc/next/EN.json"), "EN", null).reduced).toBe(true);
    expect(left(b)).toEqual(await without(server({ each }), reduced));
    // Not even with every hour counted, as after an hour's file was lost.
    const c = server();
    c.held.delete(`dxcc/h/${END - 23 * H}.json`);
    await run(c, model(), AT, reduced);
    expect(next(c).get("12m 1")).toBe(r2(old(2)));
    expect(read(c, "dxcc/next.json").cut).toBe(TREND.model);
  });

  it("each cell is corrected by its own band's trend when the trees cover some areas only", async () => {
    // An area before EN, which the trees do not cover, with 12m alone: EN's first cells are 20m.
    const b = server({ each: (e) => {
      const h = falling(e);
      for (let x = 1; x <= 40; x++) h.n.set(keyOf(0, B12, x), 1);
      return h;
    } });
    await run(b, model({ fields: ["EN"] }));
    const trend = read(b, "dxcc/next.json").trend, said = next(b);
    expect(trend["12m"][0]).toBeLessThan(-0.2);
    expect(trend["20m"]).toEqual([0, 0]);
    for (const e of [1, 20, 40]) expect(said.get(`20m ${e}`), `${e}`).toBe(r2(withTrend(HIGH, t20)));
    for (const e of [1, 20]) expect(said.get(`12m ${e}`), `${e}`).toBe(r2(withTrend(HIGH, trend["12m"])));
  });

  it("an hour that is not a measure is stored without counts, never as zeros: made by the run, or taken in from the rebuild", async () => {
    const gap = { ...bridge, captureList: async (after: number, limit: number) => (await bridge.captureList(after, limit)).filter((r) => r.at < END - 40 * 60_000 || r.at > END - 20 * 60_000) };
    const b = server({ each: (e) => (e >= END - 4 * H && e !== END - H ? null : falling(e)) });
    b.held.set(`dxcc/b/${END - 4 * H}.json`, JSON.stringify({ v: 1, rm: [], hour: hourToJson(hour(END - 4 * H, 0, 0, false)) }));
    await run(b, model(), AT, undefined, gap);
    const { pairs } = read(b, "dxcc/state.json");
    expect(read(b, `dxcc/h/${END}.json`).measured).toBe(false);
    expect([pairs[END], pairs[END - 4 * H]]).toEqual([[], []]);
  });

  it("other trees than those it was fitted on are not corrected", async () => {
    const b = server();
    await run(b, model({ cut: "2027-01-05T00:00:00Z" }));
    expect(next(b).get("12m 1")).toBe(r2(HIGH));
    expect(read(b, "dxcc/next.json").cut).toBe("2027-01-05T00:00:00Z");
  });

  it("counts that are not what this code writes cost the run nothing", async () => {
    for (const pairs of [null, 7, "x", [], { [END]: null }, { [END - H]: { a: 1 } }]) {
      const b = server();
      b.held.set("dxcc/state.json", JSON.stringify({ ...read(b, "dxcc/state.json"), pairs }));
      await run(b);
      expect(next(b).get("12m 1")).toBe(r2(HIGH));
    }
  });

  it("is graded under its own cut, and withheld by its own record, not by the trees' alone", async () => {
    const sums = (model: number) => ({ hours: [1], cells: 100, heard: 10, model, base: 5, bins: [] });
    const b = server();
    b.held.set("dxcc/last.json", JSON.stringify({ v: 1, asOf: END / 1000 - 3600, cut: TREND.cut, keys: [keyOf(EN, B12, 1)], p: [0.9], b: [0.5] }));
    b.held.set("dxcc/grade/2026-12-08.json", JSON.stringify({ v: 1, cuts: { [TREND.model]: sums(9), [TREND.cut]: sums(4) } }));
    await run(b);
    expect(Object.keys(read(b, "dxcc/grade/2026-12-10.json").cuts)).toEqual([TREND.cut]);
    expect(next(b).get("12m 1")).toBe(r2(withTrend(HIGH, t12)));
    const c = server();
    c.held.set("dxcc/grade/2026-12-08.json", JSON.stringify({ v: 1, cuts: { [TREND.model]: sums(4), [TREND.cut]: sums(9) } }));
    await run(c);
    expect(next(c).get("12m 1")).toBeNull();
  });

  describe("after a deploy, with no hour counted yet", () => {
    const quarter = 15 * 60_000;
    it("the hour's figures are the trees' own, and the hour's three other runs count the week, so the next hour's are corrected", async () => {
      const b = server({ counted: false });
      await run(b);
      expect(next(b).get("12m 1")).toBe(r2(HIGH));
      expect(read(b, "dxcc/next.json").cut).toBe(TREND.model);
      for (let i = 1; i <= 3; i++) {
        const before = b.reads.length;
        await run(b, model(), AT + i * quarter);
        expect(b.reads.slice(before).filter((k) => k.startsWith("dxcc/h/")).length).toBeLessThanOrEqual(COUNTED_PER_RUN);
      }
      expect(Object.keys(read(b, "dxcc/state.json").pairs)).toHaveLength(TREND_HOURS);
      // What they counted is what the hours' own runs would have.
      const { pairs } = read(server(), "dxcc/state.json");
      for (const [e, p] of Object.entries(read(b, "dxcc/state.json").pairs)) expect(p, e).toEqual(pairs[e]);
      await run(b, model(), AT + 4 * quarter);
      const index = read(b, "dxcc/next.json");
      expect([index.asOf, index.cut]).toEqual([(END + H) / 1000, TREND.cut]);
      // The week moves on with it: the hour that left is dropped, and nothing is counted again.
      expect(Object.keys(read(b, "dxcc/state.json").pairs)).toHaveLength(TREND_HOURS);
      const before = b.reads.length;
      await run(b, model(), AT + 5 * quarter);
      expect(b.reads.slice(before).filter((k) => k.startsWith("dxcc/h/"))).toEqual([]);
    });

    const counted = (b: Bucket) => read(b, "dxcc/state.json").pairs as Record<string, number[]>;

    it("an hour stored as not a measure is counted as that, never as zeros", async () => {
      const b = server({ counted: false, each: (e) => (e === END - 5 * H ? hour(e, 0, 0, false) : falling(e)) });
      await run(b);
      await run(b, model(), AT + quarter);
      expect(counted(b)[END - 5 * H]).toEqual([]);
      expect(counted(b)[END - 6 * H]).toEqual(bandPairs(falling(END - 6 * H).n.keys()));
    });

    it("an hour whose file cannot be read counts as not measured, and stops neither the run nor the older hours; read later, it counts", async () => {
      const b = server({ counted: false }), bad = END - 40 * H, file = b.held.get(`dxcc/h/${bad}.json`)!;
      await run(b);
      b.held.set(`dxcc/h/${bad}.json`, "{cut sh");
      for (let i = 1; i <= 3; i++) await expect(run(b, model(), AT + i * quarter)).resolves.toMatchObject({ asOf: null });
      expect(counted(b)[bad]).toBeUndefined();
      // 56 a run, the bad one tried again in each: 165 of the 167 others, the last two by the next hour's.
      expect(Object.keys(counted(b))).toHaveLength(3 * COUNTED_PER_RUN - 3);
      await run(b, model(), AT + 4 * quarter);
      expect(read(b, "dxcc/next.json").cut).toBe(TREND.cut);
      await run(b, model(), AT + 5 * quarter);
      expect(Object.keys(counted(b))).toHaveLength(TREND_HOURS - 1);
      b.held.set(`dxcc/h/${bad}.json`, file);
      await run(b, model(), AT + 6 * quarter);
      expect(counted(b)[bad]).toEqual(bandPairs(falling(bad).n.keys()));
    });

    it("a run that made an hour counts no stored ones", async () => {
      const b = server({ counted: false, each: (e) => (e === END - 30 * H ? null : falling(e)) });
      await run(b);
      b.held.set(`dxcc/b/${END - 30 * H}.json`, JSON.stringify({ v: 1, rm: [], hour: hourToJson(hour(END - 30 * H)) }));
      await run(b, model(), AT + quarter);
      expect(Object.keys(counted(b))).toEqual([String(END - 30 * H)]);
    });
  });

  it("a removal drops the counts with everything else made before it: hours not made again are not measured, never zero, and none made under the old list comes back", async () => {
    const b = server(), rm = [stationId("Q0TEST")];
    b.held.set(WITHHELD_KEY, JSON.stringify({ v: 1, at: 1, calls: ["Q0TEST"] }));
    // Of the rebuild's hours, one made before the removal and one after.
    b.held.set(`dxcc/b/${END - 5 * H}.json`, JSON.stringify({ v: 1, rm: [], hour: hourToJson(hour(END - 5 * H)) }));
    b.held.set(`dxcc/b/${END - 6 * H}.json`, JSON.stringify({ v: 1, rm, hour: hourToJson(hour(END - 6 * H, 30, 30)) }));
    await run(b);
    const { pairs } = read(b, "dxcc/state.json");
    expect(Object.keys(pairs).map(Number).sort()).toEqual([END - 6 * H, END]);
    expect(pairs[END - 6 * H][B20]).toBe(30);
    expect(read(b, "dxcc/next.json").cut).toBe(TREND.model);
    // The hours made again since, one short of the 140 and then enough: from their own counts alone.
    const made = (n: number) => {
      const s = server({ each: (e) => (e > END - (24 + n) * H ? hour(e, 30, 30) : null) });
      s.held.set("dxcc/state.json", JSON.stringify({ ...read(s, "dxcc/state.json"), rm }));
      s.held.set(WITHHELD_KEY, b.held.get(WITHHELD_KEY)!);
      return s;
    };
    const short = made(139), enough = made(140);
    await run(short);
    expect(read(short, "dxcc/next.json").cut).toBe(TREND.model);
    await run(enough);
    expect(read(enough, "dxcc/next.json").trend["12m"]).toEqual([0, 0]);
  });

  it("the version before reads what this one leaves: its state, and the last chances", async () => {
    const b = server();
    await run(b);
    // It knows hours, known and rm, writes only those back, and takes any cut as a name.
    const { v, hours, known } = read(b, "dxcc/state.json");
    expect([v, hours.length, known.length > 0]).toEqual([1, 192, true]);
    expect(Object.keys(read(b, "dxcc/last.json")).sort()).toEqual(["asOf", "b", "cut", "keys", "p", "v"]);
  });
});
