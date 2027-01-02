// GET /v0/bands/world: what is open and what has an even chance, every area at once, from the
// document bands/now is made from, with reach's receiver counts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOW_BANDS, QUARTER_MS, cellOf, fieldCode, fieldIndex } from "../src/bands";
import { BANDS_NOW_KEY, STALE_MS, fieldReply, type BandEntry, type BandsDoc } from "../src/bands-now";
import { bandsWorld, worldReply, type WorldReply } from "../src/bands-world";
import { ATTRIBUTION } from "../src/intake";
import { REACH_NOW_KEY, type ReachDoc } from "../src/reach";

const END = Date.UTC(2026, 11, 10, 12, 0), ASOF = END / 1000;
const EN = fieldIndex("EN"), JO = fieldIndex("JO"), FN = fieldIndex("FN"), PM = fieldIndex("PM");
const at = (band: (typeof NOW_BANDS)[number]) => NOW_BANDS.indexOf(band);

const bandsDoc = (cells: BandsDoc["cells"], more: Partial<BandsDoc> = {}): BandsDoc => ({ v: 1, asOf: ASOF, measured: true, cut: "2026-12-10T00:00:00Z", cells, ...more });
/** Receivers as stored: field, in the hour, in the newest quarter; repeated. */
const reachDoc = (receivers: Record<string, number[]>, more: Partial<ReachDoc> = {}): ReachDoc => ({
  v: 1, asOf: ASOF, measured: true, held: true,
  bands: Object.fromEntries(Object.entries(receivers).map(([band, r]) => [band, { senders: [EN, 90, 80], receivers: r, cells: [EN, JO, 70, 60, 50] }])),
  ...more,
});
/** A flat list as its groups of `n`. */
const groups = (a: number[], n: number) => Array.from({ length: a.length / n }, (_, i) => a.slice(i * n, i * n + n));

describe("worldReply", () => {
  it("only what is open or has an even chance", () => {
    const r = worldReply(bandsDoc([
      [cellOf(at("40m"), EN, JO), true, 0.2, 3, 5],
      [cellOf(at("20m"), JO, EN), false, 0.5, 1, 5],
      [cellOf(at("15m"), EN, FN), false, 0.49, 1, 5],
    ]), null);
    expect(r).toEqual({
      v: 1, asOf: ASOF, nextAsOf: ASOF + 900, measured: true,
      bands: [...NOW_BANDS],
      rows: [EN, JO, at("40m"), 1, 20, JO, EN, at("20m"), 0, 50],
      receivers: null,
      floor: 5, attribution: ATTRIBUTION,
    } satisfies WorldReply);
  });

  it("an open link with no chance given is -1, and one with a chance of 0 is 0; a percent is rounded, never cut", () => {
    const r = worldReply(bandsDoc([[cellOf(0, EN, JO), true, null, 3, 5], [cellOf(0, JO, EN), true, 0, 3, 5], [cellOf(0, EN, FN), false, null, 3, 5], [cellOf(1, EN, FN), false, 0.57, 3, 5]]), null);
    expect(0.57 * 100).toBeLessThan(57);
    expect(r.rows).toEqual([EN, JO, 0, 1, -1, JO, EN, 0, 1, 0, EN, FN, 1, 0, 57]);
  });

  it("unmeasured", () => {
    const r = worldReply(bandsDoc([[cellOf(5, EN, JO), null, null, 3, 5], [cellOf(5, JO, EN), null, null, 0, 5]], { measured: false }), null);
    expect(r.measured).toBe(false);
    expect(r.rows).toEqual([]);
  });

  it("says when the chances are the reduced model's, and only then", () => {
    expect(worldReply(bandsDoc([], { reduced: true }), null).reduced).toBe(true);
    expect("reduced" in worldReply(bandsDoc([]), null)).toBe(false);
  });

  it("agrees with bands/now", () => {
    // Every pair of four fields on every band, the mixes of open and next in turn.
    const fields = [EN, JO, FN, PM], nexts = [null, 0, 0.29, 0.49, 0.5, 0.57, 1];
    const cells: BandsDoc["cells"] = [];
    for (let band = 0; band < NOW_BANDS.length; band++) {
      for (const from of fields) for (const to of fields) cells.push([cellOf(band, from, to), cells.length % 3 === 0, nexts[cells.length % nexts.length]!, 1, 5]);
    }
    const doc = bandsDoc(cells);
    const rows = groups(worldReply(doc, null).rows, 5) as [number, number, number, number, number][];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(cells.length);
    for (const f of fields) {
      const { regions } = fieldReply(doc, fieldCode(f));
      for (const side of ["out", "in"] as const) {
        const [own, other] = side === "out" ? [0, 1] as const : [1, 0] as const;
        const listed = (keep: (e: BandEntry) => boolean) => regions.flatMap((r) => r[side].filter(keep).map((e) => `${r.field} ${e.band}`)).sort();
        const world = (keep: (r: number[]) => boolean) => rows.filter((r) => r[own] === f && keep(r)).map((r) => `${fieldCode(r[other])} ${NOW_BANDS[r[2]]}`).sort();
        expect(world((r) => r[3] === 1)).toEqual(listed((e) => e.open === true));
        expect(world((r) => r[4]! >= 50)).toEqual(listed((e) => e.next !== null && e.next >= 0.5));
      }
    }
  });

  it("no count under the floor", () => {
    // The newest quarter's counts, last of each three, are never the ones given.
    const r = worldReply(bandsDoc([]), reachDoc({ "20m": [EN, 4, 4, FN, 5, 2, JO, 60, 41], "160m": [PM, 7, 1] }, { asOf: ASOF - 900 }));
    expect(r.receivers).toEqual({ asOf: ASOF - 900, rows: [at("160m"), PM, 7, at("20m"), FN, 5, at("20m"), JO, 60] });
    expect(worldReply(bandsDoc([]), null).receivers).toBeNull();
    expect(worldReply(bandsDoc([]), reachDoc({ "20m": [EN, 9, 9] }, { measured: false })).receivers).toBeNull();
  });
});

describe("bandsWorld", () => {
  const held = new Map<string, unknown>(), cached = new Map<string, Response>();
  let reads: string[];
  const bucket = {
    async get(key: string) {
      reads.push(key);
      const v = held.get(key);
      return v === undefined ? null : { json: async <T>() => v as T };
    },
    put: async () => {}, delete: async () => {},
  };
  const cache = {
    match: async (key: Request) => cached.get(key.url)?.clone(),
    put: async (key: Request, r: Response) => void cached.set(key.url, r),
  } as unknown as Pick<Cache, "match" | "put">;
  const ask = (now: number, query = "") => bandsWorld(new URL(`https://api.openspotting.org/v0/bands/world${query}`), { bucket, cache, now });
  const doc = bandsDoc([[cellOf(5, EN, JO), true, 0.7, 3, 5]]);
  const reach = reachDoc({ "20m": [JO, 60, 41] });

  beforeEach(() => {
    held.clear();
    cached.clear();
    reads = [];
    held.set(BANDS_NOW_KEY, doc);
    held.set(REACH_NOW_KEY, reach);
  });
  afterEach(() => void vi.restoreAllMocks());

  it("is worldReply of the two stored documents", async () => {
    const r = await ask(END + 60_000);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(worldReply(doc, reach));
  });

  it("too old", async () => {
    expect((await ask(END + STALE_MS)).status).toBe(200);
    cached.clear();
    const old = await ask(END + 45 * 60_000 + 1);
    expect(old.status).toBe(503);
    expect(old.headers.get("cache-control")).toBe("no-store");
    expect(old.headers.get("retry-after")).toBe("60");
    expect(await old.json()).toEqual({ why: "the band figures are out of date", asOf: ASOF });
    held.clear();
    const none = await ask(END);
    expect(none.status).toBe(503);
    expect(none.headers.get("cache-control")).toBe("no-store");
    expect(none.headers.get("retry-after")).toBe("60");
    expect(await none.json()).toEqual({ why: "no band figures yet", asOf: null });
    expect(cached.size).toBe(0);
  });

  it("receiver counts missing or too old are left out, and the bands still given", async () => {
    held.delete(REACH_NOW_KEY);
    expect(await (await ask(END)).json()).toEqual(worldReply(doc, null));
    cached.clear();
    held.set(REACH_NOW_KEY, { ...reach, asOf: ASOF - 2 * 900 });
    expect(((await (await ask(END + QUARTER_MS)).json()) as WorldReply).receivers?.asOf).toBe(ASOF - 2 * 900);
    cached.clear();
    expect(((await (await ask(END + QUARTER_MS + 1)).json()) as WorldReply).receivers).toBeNull();
  });

  it("receiver counts that cannot be read are logged and left out, and the bands still given", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { get } = bucket;
    for (const broken of [
      async () => Promise.reject(new Error("get: internal error")),
      async () => ({ json: async () => Promise.reject(new Error("Network connection lost.")) }),
      async () => ({ json: async () => JSON.parse('{"v":1,') }),
    ]) {
      cached.clear();
      log.mockClear();
      const r = await bandsWorld(new URL("https://api.openspotting.org/v0/bands/world"), { bucket: { ...bucket, get: (key: string) => (key === REACH_NOW_KEY ? broken() : get(key)) }, cache, now: END });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual(worldReply(doc, null));
      expect(log).toHaveBeenCalledTimes(1);
    }
  });

  it("kept: one copy whatever the query, and the second call reads no bucket", async () => {
    const first = await (await ask(END + 60_000)).text();
    expect(reads.length).toBeGreaterThan(0);
    reads = [];
    const second = await ask(END + 60_000, "?x=1");
    expect(second.status).toBe(200);
    expect(await second.text()).toBe(first);
    expect(reads).toEqual([]);
  });

  it.each([[0, 900], [6 * 60_000, 600], [STALE_MS, 60]])("kept: %i ms after the figures, for %i s", async (after, age) => {
    expect((await ask(END + after)).headers.get("cache-control")).toBe(`public, max-age=${age}`);
  });
});
