// A nearly silent hour is not a measure (the feed outage of 17 December 2026): bands, reach and
// DXCC treat an hour any 5 minutes of which held under QUIET_SPOTS spots as they treat a hole in
// the capture, so a silent "yesterday" takes the reduced forecast instead of reading as closed.
// The capture rows' spot counts are the bridge's own (captureList), all bands and modes.
import { gzipSync } from "node:zlib";
import { beforeAll, expect, it, vi } from "vitest";
import * as B from "../src/bands";
import { DAY_MS, HOUR_MS, QUARTER_MS, cellOf, fieldIndex, windowToJson } from "../src/bands";
import { WITHHELD_KEY } from "../src/card-shape";
import * as D from "../src/dxcc";
import { DXCC_CRON } from "../src/dxcc-next";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));
const { default: golden } = await import("./silent-hours-golden.json");

const QUIET = (B as { QUIET_SPOTS?: number }).QUIET_SPOTS as number;
const END = Date.UTC(2026, 11, 10, 12, 0), EN = fieldIndex("EN"), JO = fieldIndex("JO");
const YESTERDAY = [END - 24 * HOUR_MS, END - 23 * HOUR_MS, END - 22 * HOUR_MS];
/** One row's spots: 6 stations of entity 230 in JO heard on 20m by 6 receivers in EN. */
const DATA = gzipSync(Array.from({ length: 36 }, (_, j) => JSON.stringify({ band: "20m", mode: "FT8", senderCall: `Q0S${j % 6}`, receiverCall: `Q0R${Math.floor(j / 6)}`, senderGrid: "JO22", receiverGrid: "EN52", senderDxcc: 230, snrDb: -10 })).join("\n"));
/** Spots a row: 5 rows make every 5 minutes, so these are 5 minutes under, at and well over QUIET_SPOTS. */
const UNDER = () => Math.floor((QUIET - 1) / 5), AT = () => QUIET / 5, BUSY = 20_000;

/** Capture rows a minute apart, at 30 s past each minute, in [from, to), each with `spots(at)` as the bridge counts it. */
function rowsOf(from: number, to: number, spots: (at: number) => number) {
  const out: { at: number; spots: number }[] = [];
  for (let at = from + 30_000; at < to; at += 60_000) out.push({ at, spots: spots(at) });
  return out;
}
function captureOf(rows: { at: number; spots: number }[]) {
  return {
    captureList: async (after: number, limit: number) => rows.filter((r) => r.at > after).slice(0, limit).map((r) => ({ at: r.at, spots: r.spots, bytes: DATA.length })),
    captureGet: async (at: number) => (rows.some((r) => r.at === at) ? DATA : null),
  };
}
/** A server that has run all along but for the hours in `missing`, its capture `rows`. */
function server(missing: number[], rows: { at: number; spots: number }[]) {
  const held = new Map<string, unknown>([[WITHHELD_KEY, JSON.stringify({ v: 1, at: 0, calls: [] })]]);
  const hours = Array.from({ length: 24 }, (_, i) => END - (i + 1) * HOUR_MS).filter((e) => !missing.includes(e));
  const cell = cellOf(4, JO, EN), key = D.keyOf(EN, 4, 230);
  for (const end of hours) {
    held.set(`bands/w/${end}.json`, JSON.stringify(windowToJson({ end, measured: true, cells: new Map([[cell, { s: 6, r: 6, open: true }]]) })));
    held.set(`dxcc/h/${end}.json`, JSON.stringify({ v: 1, end, measured: true, n: [key, 6], r: [EN * 16 + 4, 6], g: [4 * 1024 + 230, 6], ga: [230, 6], fa: [EN * 1024 + 230, 6] }));
  }
  held.set("dxcc/state.json", JSON.stringify({ v: 1, hours, known: [key, END / HOUR_MS - 1] }));
  const bucket = {
    held,
    async get(k: string) {
      const v = held.get(k) as string | undefined;
      return v === undefined ? null : { json: async () => JSON.parse(v), text: async () => v };
    },
    async put(k: string, v: unknown) { held.set(k, v); },
    async delete(k: string | string[]) { for (const x of [k].flat()) held.delete(x); },
    async list(o: { prefix: string }) { return { objects: [...held.keys()].filter((k) => k.startsWith(o.prefix)).sort().map((k) => ({ key: k })), truncated: false }; },
  };
  const capture = captureOf(rows);
  const env = { ARCHIVE: bucket, CARDS: bucket, OUTCOMES: { getByName: () => ({ writeCardsWithheld: async () => {} }) }, BRIDGE: { getByName: () => capture } } as unknown as Env;
  return { env, held };
}

let worker: typeof import("../src/index").default;
beforeAll(async () => {
  (globalThis as { caches?: unknown }).caches = { default: { match: async () => undefined, put: async () => {} } };
  worker = (await import("../src/index")).default;
});
/** Both crons for the hour ending at `end`, as the server runs them. */
async function runAt(env: Env, end: number) {
  await worker.scheduled({ scheduledTime: end + 1_000, cron: "*/15 * * * *" } as ScheduledController, env);
  await worker.scheduled({ scheduledTime: end + 7 * 60_000, cron: DXCC_CRON } as ScheduledController, env);
}
type Any = Record<string, any>;
async function replies(env: Env) {
  await runAt(env, END);
  vi.useFakeTimers({ now: END + 8 * 60_000, toFake: ["Date"] });
  try {
    const ask = async (path: string) => (await worker.fetch(new Request(`https://api.openspotting.org${path}`), env)).text();
    const text = {
      bands: await ask("/v0/bands/now?field=JO"), reach: await ask("/v0/reach?square=JO22&band=20m"),
      offset: await ask("/v0/reach?square=JO22&band=20m&offset=3"), dxcc: await ask("/v0/dxcc/next?field=EN&band=20m"),
    };
    const json = Object.fromEntries(Object.entries(text).map(([k, v]) => [k, JSON.parse(v) as Any])) as Record<keyof typeof text, Any>;
    return { text, json };
  } finally {
    vi.useRealTimers();
  }
}
const bandEntries = (r: Any) => (r.regions as Any[]).flatMap((g) => [...g.out, ...g.in]) as Any[];
/** JO to EN on 20m, the fixture's one cell. */
const en20 = (r: Any) => (r.regions as Any[]).find((g) => g.field === "EN")?.out.find((e: Any) => e.band === "20m") as Any | undefined;
const doc = (held: Map<string, unknown>, key: string) => JSON.parse(held.get(key) as string) as Any;

/** The current hour's rows, each with `spots`, and a busy capture before it. */
const thisHour = (spots: number) => rowsOf(END - HOUR_MS - QUARTER_MS, END, (at) => (at >= END - HOUR_MS ? spots : BUSY));

it("the threshold is one named number, and 5 rows a minute apart can sit just under and at it", () => {
  expect(Number.isInteger(QUIET) && QUIET > 0 && QUIET % 5 === 0).toBe(true);
});

it("promise 1, bands: an hour under the threshold gives no open and no chance, as a hole does", async () => {
  const { env, held } = server([], thisHour(UNDER()));
  const r = await replies(env);
  expect(doc(held, "bands/now.json").measured).toBe(false);
  expect(held.has(`bands/w/${END}.json`)).toBe(false);
  for (const e of bandEntries(r.json.bands)) expect([e.open, e.next]).toEqual([null, null]);
});

it("promise 1, reach: an hour under the threshold is not measured: no chance and no receivers", async () => {
  const { env, held } = server([], thisHour(UNDER()));
  const r = await replies(env);
  expect(doc(held, "reach/now.json").measured).toBe(false);
  for (const f of [...r.json.reach.fields, ...r.json.offset.fields]) expect([f.chance, f.receivers]).toEqual([null, null]);
});

it("promise 1, DXCC: an hour under the threshold is stored and served as not measured", async () => {
  const { env, held } = server([], thisHour(UNDER()));
  const r = await replies(env);
  expect(doc(held, `dxcc/h/${END}.json`).measured).toBe(false);
  expect(r.json.dxcc.measured).toBe(false);
  for (const e of r.json.dxcc.entities) for (const b of e.bands) expect([b.heard, b.next]).toEqual([null, null]);
});

it("promise 2: an hour whose quietest 5 minutes hold exactly the threshold is a measure on all three", async () => {
  const { env, held } = server([], thisHour(AT()));
  const r = await replies(env);
  expect(doc(held, "bands/now.json").measured).toBe(true);
  expect(held.has(`bands/w/${END}.json`)).toBe(true);
  expect(doc(held, "reach/now.json").measured).toBe(true);
  expect(doc(held, `dxcc/h/${END}.json`).measured).toBe(true);
  expect(en20(r.json.bands)?.open).toBe(true);
  expect(r.json.reach.fields[0].chance).toBeGreaterThan(0);
  expect(r.json.dxcc.measured).toBe(true);
  expect(r.json.dxcc.entities[0].bands[0].heard).toBe(true);
});

/** A server that missed yesterday's three hours' figures, then made them from a capture with `spots` a row in them. */
async function afterYesterday(spots: number) {
  const rows = [
    ...rowsOf(YESTERDAY[0]! - HOUR_MS - QUARTER_MS, YESTERDAY[2]!, (at) => (at >= YESTERDAY[0]! - HOUR_MS ? spots : BUSY)),
    ...thisHour(BUSY),
  ];
  const s = server(YESTERDAY, rows);
  for (const e of YESTERDAY) await runAt(s.env, e);
  return { ...s, r: await replies(s.env) };
}

it("promise 3: when yesterday's hours were nearly silent, every route gives the reduced forecast and says \"reduced\": true", async () => {
  const { r, held } = await afterYesterday(UNDER());
  for (const e of YESTERDAY) {
    expect(held.has(`bands/w/${e}.json`), new Date(e).toISOString()).toBe(false);
    expect(doc(held, `dxcc/h/${e}.json`).measured, new Date(e).toISOString()).toBe(false);
  }
  expect([r.json.bands, r.json.reach, r.json.offset, r.json.dxcc].map((x) => x.reduced)).toEqual([true, true, true, true]);
  const chances = [en20(r.json.bands)?.next, r.json.reach.fields[0].chance, r.json.offset.fields[0].chance, r.json.dxcc.entities[0].bands[0].next];
  for (const c of chances) expect(c).toBeGreaterThan(0);
});

it("promise 3, the other side: yesterday's hours at the threshold are held, and nothing is reduced", async () => {
  const { r, held } = await afterYesterday(AT());
  for (const e of YESTERDAY) {
    expect(held.has(`bands/w/${e}.json`), new Date(e).toISOString()).toBe(true);
    expect(doc(held, `dxcc/h/${e}.json`).measured, new Date(e).toISOString()).toBe(true);
  }
  expect([r.json.bands, r.json.reach, r.json.offset, r.json.dxcc].map((x) => x.reduced)).toEqual([undefined, undefined, undefined, undefined]);
});

/**
 * Everything a reply is made from or kept as, as SHA-256 of its bytes: but the quarters, which gain
 * the rows' counts. An issued copy is filed under the day it was written, so that part of its name is left out.
 */
async function hash(v: unknown): Promise<string> {
  const bytes = typeof v === "string" ? new TextEncoder().encode(v) : new Uint8Array(v as ArrayBuffer);
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((x) => x.toString(16).padStart(2, "0")).join("");
}
const hashes = async (entries: [string, unknown][]) => Object.fromEntries(await Promise.all(entries.map(async ([k, v]) => [k, await hash(v)] as const)));
const kept = (held: Map<string, unknown>) =>
  hashes([...held].filter(([k]) => !k.startsWith("bands/q/") && !k.startsWith("dxcc/q/")).map(([k, v]): [string, unknown] => [k.replace(/\/\d{4}-\d{2}-\d{2}\//, "/<day>/"), v]).sort(([a], [b]) => a.localeCompare(b)));

it("promise 4: on a normal day the replies and every stored figure are byte for byte what they were before", async () => {
  const { env, held } = server([], thisHour(BUSY));
  const r = await replies(env);
  // The counts by band the trends read came later (test/dxcc-trend.test.ts); all else in the state is as it was.
  const { pairs, ...state } = JSON.parse(held.get("dxcc/state.json") as string);
  expect(Object.keys(pairs)).toHaveLength(1);
  held.set("dxcc/state.json", JSON.stringify(state));
  const now = { replies: await hashes(Object.entries(r.text)), kept: await kept(held) };
  expect(now).toEqual(golden);
});

it("a nearly silent 5 minutes between busy rows, as 17 Dec 18:45 to 18:51Z, makes the hour no measure; the same minutes busy do not", () => {
  const end = END, start = end - HOUR_MS;
  // Rows every 30 s; 6 minutes with 2 rows of 50 spots, then a row of 12,588, as the feed came back.
  const rows = (quietFrom: number) => {
    const out: { at: number; n: number }[] = [];
    for (let at = start + 15_000; at < end; at += 30_000) {
      const quiet = at >= quietFrom && at < quietFrom + 6 * 60_000;
      if (!quiet || (at - quietFrom) % 120_000 < 30_000) out.push({ at, n: quiet ? 50 : 12_588 });
    }
    return out;
  };
  const quarters = (rs: { at: number; n: number }[]) => [0, 1, 2, 3].map((k) => {
    const qEnd = end - k * QUARTER_MS, these = rs.filter((r) => r.at >= qEnd - QUARTER_MS && r.at < qEnd);
    return { end: qEnd, rows: these.map((r) => r.at), spots: these.map((r) => r.n), cells: [] } as B.QuarterJson;
  });
  // Rows of the hole's edges stay within 5 minutes of each other: the hole rule alone passes it.
  const quiet = quarters(rows(start + 20 * 60_000));
  expect(B.windowOf(end, quiet).measured).toBe(false);
  const busy = quarters(rows(Infinity));
  expect(B.windowOf(end, busy).measured).toBe(true);
  const make = (qs: B.QuarterJson[]) => {
    const m = D.hourMaker(end, new Set());
    for (const q of qs) m.add({ end: q.end, rows: q.rows, spots: q.spots, s: [], r: [] } as D.DxQuarterJson);
    return m.done().measured;
  };
  expect(make(quiet)).toBe(false);
  expect(make(busy)).toBe(true);
});

it("a nearly silent last 5 minutes, after the last row is stored, makes the hour no measure", () => {
  const end = END, start = end - HOUR_MS;
  // Busy rows every 30 s, then rows of 50 spots at 5:45, 3:45 and 1:45 before the end: no gap over
  // 5 minutes, and every 5 minutes before a row is stored holds a busy row. Only the end is quiet.
  const ats = [...Array.from({ length: 107 }, (_, i) => start + 15_000 + i * 30_000), end - 345_000, end - 225_000, end - 105_000];
  const n = (at: number) => (at < end - 360_000 ? 12_588 : 50);
  const qs = [0, 1, 2, 3].map((k) => {
    const qEnd = end - k * QUARTER_MS, these = ats.filter((at) => at >= qEnd - QUARTER_MS && at < qEnd);
    return { end: qEnd, rows: these, spots: these.map(n), cells: [] } as B.QuarterJson;
  });
  expect(ats.filter((at) => at >= end - 360_000)).toEqual([end - 345_000, end - 225_000, end - 105_000]);
  expect(B.windowOf(end, qs).measured).toBe(false);
  const m = D.hourMaker(end, new Set());
  for (const q of qs) m.add({ end: q.end, rows: q.rows, spots: q.spots, s: [], r: [] } as D.DxQuarterJson);
  expect(m.done().measured).toBe(false);
  // The same rows busy are a measure.
  expect(B.windowOf(end, qs.map((q) => ({ ...q, spots: q.rows.map(() => 12_588) }))).measured).toBe(true);
});

it("a quarter stored before the counts were kept has none, and its hour is judged by holes alone, as before", () => {
  const qs = [0, 1, 2, 3].map((k) => ({ end: END - k * QUARTER_MS, rows: Array.from({ length: 30 }, (_, i) => END - (k + 1) * QUARTER_MS + 15_000 + i * 30_000), cells: [] }));
  expect(B.windowOf(END, qs).measured).toBe(true);
  // One quarter with counts, all zero, among three without: still judged by holes alone.
  expect(B.windowOf(END, [{ ...qs[0]!, spots: qs[0]!.rows.map(() => 0) } as B.QuarterJson, ...qs.slice(1)]).measured).toBe(true);
  const m = D.hourMaker(END, new Set());
  for (const q of qs) m.add({ end: q.end, rows: q.rows, s: [], r: [] });
  expect(m.done().measured).toBe(true);
});
