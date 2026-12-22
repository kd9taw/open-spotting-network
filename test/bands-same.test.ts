// What the bands runs store, and what /v0/bands/now and /v0/reach reply from it, byte for byte,
// against a record made by the code of 2026-12-15 that held every quarter and earlier window
// whole (test/bands-same-golden.json: one hash over each scenario's writes in order, and one
// over the replies after each run). A change that means to alter what is stored puts the figures
// the failing test prints in the record.
// The capture is made up (Q0 prefix), and the models are small fixed trees that read every
// input, so refitting the real models does not touch the record.
import { gzipSync } from "node:zlib";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Model, Quarter, QuarterJson, Window } from "../src/bands";
import type { ReachModel } from "../src/reach";
import { faultyPuts, throughRetries } from "./r2-flaky";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));
const B = await import("../src/bands");
const N = await import("../src/bands-now");
const R = await import("../src/reach");
const { default: golden } = await import("./bands-same-golden.json");

const Q = B.QUARTER_MS, H = B.HOUR_MS, DAY = B.DAY_MS;
const END = Date.UTC(2026, 11, 10, 12, 0);

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FIELDS = ["EN", "FN", "JO", "IO", "PM"], BANDS = ["20m", "17m", "15m", "40m"];
interface Row { at: number; data: Uint8Array; /** When the capture first lists it. */ from: number }
/** One quarter's rows, one every three minutes: each path and band with 0 to 11 stations a side, some held by one sender. */
function quarterRows(end: number, without?: string): Row[] {
  const g = rng(end / Q), lines: string[][] = [[], [], [], [], []];
  for (const band of BANDS) for (const a of FIELDS) for (const b of FIELDS) {
    const path = `${band.slice(0, 2)}${a}${b}`, n = Math.floor(g() * 12), m = Math.floor(g() * 12), one = g() < 0.2;
    for (let i = 0; i < n * 3; i++) {
      const senderCall = `Q0${path}S${one && g() < 0.7 ? 0 : Math.floor(g() * n)}`, receiverCall = `Q0${path}R${Math.floor(g() * m)}`;
      const line = JSON.stringify({ band, mode: i % 9 ? "FT8" : "FT4", senderCall, receiverCall, senderGrid: `${a}12`, receiverGrid: `${b}34` });
      const row = lines[Math.floor(g() * 5)]!;
      if (senderCall !== without && receiverCall !== without) row.push(line);
    }
  }
  return lines.map((l, i) => ({ at: end - Q + 60_000 + i * 180_000, from: 0, data: gzipSync(l.join("\n")) }));
}
const quarters = (from: number, to: number, without?: string) => {
  const out: Row[] = [];
  for (let e = from + Q; e <= to; e += Q) out.push(...quarterRows(e, without));
  return out;
};
const capture = (rows: Row[], clock: number) => ({
  captureList: async (after: number, limit: number) => rows.filter((r) => r.at > after && r.from <= clock).slice(0, limit).map((r) => ({ at: r.at })),
  captureGet: async (at: number) => rows.find((r) => r.at === at)!.data,
});

/**
 * A bucket that logs every write and deletion in order; `failAt` makes that one operation throw.
 * The copies kept as issued (issued/, decision 203) are left out of the record and never fail
 * here, so the record still says the run stores and serves what it did before they were added;
 * they are tested in test/bands.test.ts and test/reach.test.ts.
 */
function loggedBucket(failAt = -1) {
  const held = new Map<string, string>(), log: string[] = [];
  let ops = 0;
  const step = () => { if (ops++ === failAt) throw new Error("bucket down"); };
  return {
    held, log, ops: () => ops,
    async get(key: string) {
      step();
      const v = held.get(key);
      return v === undefined ? null : { json: async <T>() => JSON.parse(v) as T };
    },
    async put(key: string, v: string) {
      if (key.startsWith("issued/")) return;
      step(); held.set(key, v); log.push(`put ${key} ${v}`);
    },
    async delete(key: string) { step(); held.delete(key); log.push(`delete ${key}`); },
  };
}
type Logged = ReturnType<typeof loggedBucket>;

/** One small tree an input, so each input moves the chance. */
const trees = (n: number) => Array.from({ length: n }, (_, i) => ({ f: [i, i], t: [i % 3 ? 0.5 : 3.5, 7.5], l: [~0, ~1], r: [1, ~2], v: [-0.3 - i / 100, 0.1, 0.2 + i / 90] }));
const cellOf = (band: string, a: string, b: string) => B.cellOf(B.NOW_BANDS.indexOf(band as never), B.fieldIndex(a), B.fieldIndex(b));
const model: Model = { features: [...B.FEATURES], cut: "2026-12-10T00:00:00Z", trees: trees(B.FEATURES.length), cells: BANDS.slice(0, 3).flatMap((b) => FIELDS.flatMap((x) => FIELDS.map((y) => cellOf(b, x, y)))).sort((a, b) => a - b) };
const reachModel = (features: readonly string[]): ReachModel => ({ features: [...features], cut: "2026-12-12T00:00:00Z", trees: trees(features.length) });
const models = R.reachModels(reachModel(R.FIELD_FEATURES), reachModel(R.OFFSET_FEATURES));

const cache = { match: async () => undefined, put: async () => {} };
async function replies(bucket: Logged, now: number): Promise<string> {
  const out: string[] = [];
  const add = async (r: Response) => out.push(`${r.status} ${r.headers.get("cache-control")} ${await r.text()}`);
  for (const f of FIELDS) await add(await N.bandsNow(new URL(`https://x/v0/bands/now?field=${f}`), { bucket, cache, now }));
  for (const f of FIELDS) for (const b of BANDS) for (const o of ["", "&offset=4"]) await add(await R.reachRoute(new Request(`https://x/v0/reach?square=${f}12&band=${b}${o}`), { bucket, cache, now, models: async () => models }));
  return out.join("\n");
}
const run = (bucket: Logged, rows: Row[], end: number) => N.refreshBands(end + 1_000, { bucket, capture: capture(rows, end + 1_000), model });
const sha = async (s: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** A run at each quarter from `from` to `to`, on one bucket, and what it stored and the routes then said. */
async function series(rows: Row[], from: number, to: number, skip: number[] = []) {
  const bucket = loggedBucket(), said: string[] = [];
  let nexts = 0;
  for (let e = from; e <= to; e += Q) {
    if (skip.includes(e)) continue;
    const doc = await run(bucket, rows, e);
    if (doc.cells.some((c) => c[2] !== null)) nexts++;
    said.push(await replies(bucket, e + 60_000));
  }
  return { bucket, nexts, record: { writes: bucket.log.length, stored: await sha(bucket.log.join("\n")), replies: await sha(said.join("\n")) } };
}

const same = (name: keyof typeof golden, made: unknown) => expect(made).toEqual(golden[name]);

describe("what a run stores and the routes reply is byte for byte what it was", () => {
  const all = quarters(END - 30 * H, END + 3 * H);

  it("from a fresh bucket, earlier windows built from the capture", async () => {
    const s = await series(all, END, END + 3 * H);
    expect(s.nexts).toBeGreaterThan(4);
    same("fresh bucket", s.record);
  }, 30_000);

  it("from the capture's first hour on, through more than two days, so earlier days are read", async () => {
    const from = END - 3 * DAY, s = await series(quarters(from, from + 51 * H), from + Q, from + 51 * H);
    expect(s.nexts).toBeGreaterThan(90);
    same("over two days", s.record);
  }, 60_000);

  it("with a hole in the capture", async () => {
    const hole = all.filter((r) => r.at < END - 20 * 60_000 || r.at >= END - 11 * 60_000);
    same("a hole", (await series(hole, END - H, END + 3 * H)).record);
  }, 30_000);

  it("with a quarter missing, and a run missed", async () => {
    const missing = all.filter((r) => r.at < END || r.at >= END + Q);
    same("a missing quarter", (await series(missing, END - H, END + 3 * H, [END + 2 * H])).record);
  }, 30_000);

  it("with a quarter, then a single row, reaching the capture only after its run", async () => {
    const late = all.map((r) => (r.at >= END && r.at < END + Q ? { ...r, from: END + Q + 60_000 } : r.at === END + H + 60_000 + 4 * 180_000 ? { ...r, from: END + H + Q + 60_000 } : r));
    same("late rows", (await series(late, END - H, END + 3 * H)).record);
  }, 30_000);

  it("with a station's spots gone from the capture part-way", async () => {
    const gone = "Q020ENFNS0";
    const rows = [...all.filter((r) => r.at < END), ...quarters(END, END + 3 * H, gone)];
    same("a station removed", (await series(rows, END - H, END + 3 * H)).record);
  }, 30_000);

  it.each([
    // Yesterday's windows still to build, whose failures a run logs and outlives; then none to build.
    ["while windows are built", END - 2 * H, END + H],
    ["in steady state", END - 26 * H, END],
  ])("when any one bucket operation fails %s: the same writes, and no document but the last whole one or the new", async (name: string, from, to) => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const rows = quarters(from - 28 * H, to + Q), now = to + Q;
    const before = loggedBucket();
    for (let e = from; e <= to; e += Q) await run(before, rows, e);
    const copy = (failAt?: number) => {
      const b = loggedBucket(failAt);
      for (const [k, v] of before.held) b.held.set(k, v);
      return b;
    };
    const whole = copy();
    await run(whole, rows, now);
    const logs: string[] = [];
    let failed = 0;
    for (let k = 0; k < whole.ops(); k++) {
      const bucket = copy(k);
      const ran = await run(bucket, rows, now).then(() => true, (e: Error) => (expect(e.message).toBe("bucket down"), false));
      if (!ran) {
        failed++;
        for (const key of ["bands/now.json", "reach/now.json"]) expect([before.held.get(key), whole.held.get(key)]).toContain(bucket.held.get(key));
      } else {
        // Only what a later run makes again can fail and leave the run standing: its figures are the
        // whole run's, but for the chances and yesterday's counts of an earlier window it could not build.
        for (const key of ["bands/now.json", "reach/now.json"]) {
          if (name === "in steady state") expect(bucket.held.get(key)).toBe(whole.held.get(key));
          else expect((JSON.parse(bucket.held.get(key)!) as { asOf: number }).asOf).toBe(now / 1000);
        }
      }
      logs.push(`${ran} ${bucket.log.join("\n")}`);
    }
    quiet.mockRestore();
    same(`an operation failing ${name}` as keyof typeof golden, { operations: logs.length, failed, stored: await sha(logs.join("\n\n")) });
  }, 60_000);
});

describe("the hour merged a cell at a time", () => {
  /** The merge it replaced: every quarter's reports by station added up cell by cell in Maps. */
  function reference(end: number, qs: (Quarter | undefined)[]): string {
    const merged = new Map<number, [Map<number, number>, Map<number, number>]>();
    for (const q of qs) {
      if (!q || q.end <= end - H || q.end > end) continue;
      for (const [cell, t] of q.cells) {
        if (!merged.has(cell)) merged.set(cell, [new Map(), new Map()]);
        [t.s, t.r].forEach((m, i) => { for (const [k, n] of m) merged.get(cell)![i]!.set(k, (merged.get(cell)![i]!.get(k) ?? 0) + n); });
      }
    }
    return JSON.stringify([...merged].flatMap(([cell, sides]) => {
      const reports = [...sides[0].values()].reduce((a, n) => a + n, 0);
      return [cell, sides[0].size, sides[1].size, sides.every((m) => m.size >= 5 && Math.max(...m.values()) <= 0.5 * reports) ? 1 : 0];
    }));
  }

  it("gives the same cells, figures and order as merging whole quarters", () => {
    let open = 0, closed = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const g = rng(seed);
      const qs = [0, 1, 2, 3, 4].map((k): Quarter | undefined => {
        if (g() < 0.1) return undefined;
        const q = B.newQuarter(END - k * Q);
        q.rows.push(q.end - 60_000);
        for (let i = 0; i < 150; i++) {
          const cell = Math.floor(g() * 12), top = g() < (cell % 3 ? 0.1 : 0.6);
          if (!q.cells.has(cell)) q.cells.set(cell, { s: new Map(), r: new Map() });
          const t = q.cells.get(cell)!;
          for (const m of [t.s, t.r]) {
            const id = top ? 1 : Math.floor(g() * 9) * 500_000_000;
            m.set(id, (m.get(id) ?? 0) + 1);
          }
        }
        return q;
      });
      if (seed % 2) qs.reverse();
      const w = B.windowOf(END, qs.map((q) => q && (JSON.parse(JSON.stringify(B.quarterToJson(q))) as QuarterJson)));
      expect(JSON.stringify(B.windowToJson(w).cells)).toBe(reference(END, qs));
      for (const f of w.cells.values()) if (f.open) open++; else closed++;
    }
    expect(Math.min(open, closed)).toBeGreaterThan(100);
  }, 30_000);
});

describe("the windows read only for whether a cell was open", () => {
  it("held as their open cells give the document whole windows give", () => {
    const g = rng(9), ends = N.windowEnds(END);
    const whole = new Map(ends.map((end): [number, Window] => [end, { end, measured: g() < 0.9, cells: new Map(model.cells.filter(() => g() < 0.8).map((c) => [c, { s: Math.floor(g() * 12), r: Math.floor(g() * 12), open: g() < 0.4 }])) }]));
    const figures = new Set([END, ...N.heldEnds(END)]);
    const light = new Map([...whole].map(([end, w]) => [end, figures.has(end) ? w : B.openCellsFromJson(B.windowToJson(w))]));
    expect([...light.values()].reduce((n, w) => n + w.cells.size, 0)).toBeLessThan(0.6 * [...whole.values()].reduce((n, w) => n + w.cells.size, 0));
    const doc = (m: Map<number, Window>) => N.buildDoc(model, { window: (e) => m.get(e), sides: () => undefined }, END);
    expect(doc(light)).toEqual(doc(whole));
    expect(doc(whole).cells.some((c) => c[3] > 0 && c[2] !== null)).toBe(true);
  });
});

describe("a storage fault: R2 refuses puts with its internal error (10001)", () => {
  const FROM = END - 27 * H, HOUR4 = [END, END + Q, END + 2 * Q, END + 3 * Q];
  const rows = quarters(FROM - H, END + 27 * H);
  const doc = (b: Logged, key: string) => JSON.parse(b.held.get(key)!) as { asOf: number; measured: boolean; cells: number[][] };
  /** The clean server's documents by the quarter, and its bucket just before END. */
  const clean = async (to: number) => {
    const b = loggedBucket(), at = new Map<number, Map<string, string>>();
    let start = new Map<string, string>();
    for (let e = FROM; e <= to; e += Q) {
      if (e === END) start = new Map(b.held);
      await run(b, rows, e);
      at.set(e, new Map(b.held));
    }
    return { at, start };
  };
  const from = (held: Map<string, string>) => {
    const b = loggedBucket();
    for (const [k, v] of held) b.held.set(k, v);
    return b;
  };
  const quiet = async (work: () => Promise<void>) => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await work();
    } finally {
      logged.mockRestore();
      vi.useRealTimers();
    }
  };
  let twin: Awaited<ReturnType<typeof clean>>;
  beforeAll(async () => { twin = await clean(END + 26 * H); }, 60_000);

  it.each([
    ["the kept quarters", (k: string) => k.startsWith("bands/q/")],
    ["the kept windows", (k: string) => k.startsWith("bands/w/")],
    ["every kept helper", (k: string) => /^(bands\/[qw]|reach\/in)\//.test(k)],
  ])("for an hour on %s: every run publishes both figures, and after it all fills in", (_, fails) => quiet(async () => {
    const b = from(twin.start), f = faultyPuts(b, fails);
    for (const e of HOUR4) {
      await throughRetries(run(b, rows, e));
      const want = twin.at.get(e)!;
      // The same open cells and the same reach counts as with no fault; a chance may be missing, never another.
      const got = doc(b, "bands/now.json"), whole = JSON.parse(want.get("bands/now.json")!) as typeof got;
      expect(got.asOf).toBe(e / 1000);
      expect(got.cells.map((c) => c.slice(0, 2))).toEqual(whole.cells.map((c) => c.slice(0, 2)));
      expect(b.held.get("reach/now.json")).toBe(want.get("reach/now.json"));
    }
    f.on = false;
    for (let e = END + H; e <= END + 26 * H; e += Q) {
      await run(b, rows, e);
      if (e < END + 3 * H) continue;
      for (const k of ["bands/now.json", "reach/now.json"]) expect(b.held.get(k), `${k} ${(e - END) / H} hours on`).toBe(twin.at.get(e)!.get(k));
    }
  }), 120_000);

  it("for an hour by chance, each document served is a whole run's, dated by its inputs", () => quiet(async () => {
    const g = rng(7), b = from(twin.start);
    faultyPuts(b, () => g() < 0.5);
    let kept = 0;
    for (const e of HOUR4) {
      await throughRetries(run(b, rows, e).then(() => kept++, () => {}));
      for (const k of ["bands/now.json", "reach/now.json"]) {
        const got = doc(b, k), whole = JSON.parse((twin.at.get(got.asOf * 1000)!).get(k)!) as typeof got;
        expect(got.asOf).toBeLessThanOrEqual(e / 1000);
        if (k.startsWith("reach")) expect(got).toEqual(whole);
        else expect(got.cells.map((c) => c.slice(0, 2))).toEqual(whole.cells.map((c) => c.slice(0, 2)));
      }
    }
    expect(kept).toBeGreaterThan(0);
  }), 60_000);

  it("on large objects only: both figures come out as with no fault", () => quiet(async () => {
    const b = from(twin.start), big = Math.max(...["bands/now.json", "reach/now.json"].map((k) => twin.at.get(END)!.get(k)!.length));
    const f = faultyPuts(b, (_, v) => v.length > big);
    await throughRetries(run(b, rows, END));
    expect(new Set(f.tries).size).toBeLessThan(f.tries.length);
    for (const k of ["bands/now.json", "reach/now.json"]) expect(b.held.get(k)).toBe(twin.at.get(END)!.get(k));
  }));

  it("on bands/now.json: reach is stored all the same, the last whole bands document stays, and the run says it failed", () => quiet(async () => {
    const b = from(twin.start);
    faultyPuts(b, (k) => k === "bands/now.json");
    await expect(throughRetries(run(b, rows, END))).rejects.toThrow("(10001)");
    expect(b.held.get("bands/now.json")).toBe(twin.start.get("bands/now.json"));
    expect(b.held.get("reach/now.json")).toBe(twin.at.get(END)!.get("reach/now.json"));
  }));

  it("on every put: a run makes few tries, and leaves what was served as it was", () => quiet(async () => {
    const b = from(twin.start), f = faultyPuts(b, () => true);
    await expect(throughRetries(run(b, rows, END))).rejects.toThrow("(10001)");
    expect(f.tries.length).toBeLessThan(25);
    for (const k of ["bands/now.json", "reach/now.json"]) expect(b.held.get(k)).toBe(twin.start.get(k));
  }));
});
