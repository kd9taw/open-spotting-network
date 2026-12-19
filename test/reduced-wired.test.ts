// The Worker gives the reduced forecasts by itself, on all three routes, when yesterday's windows
// are missing, and loads their trees then only: never at load, nor when nothing is missing.
import { gzipSync } from "node:zlib";
import { beforeAll, expect, it, vi } from "vitest";
import { DAY_MS, HOUR_MS, cellOf, fieldIndex, windowToJson } from "../src/bands";
import { WITHHELD_KEY } from "../src/card-shape";
import { keyOf } from "../src/dxcc";
import { DXCC_CRON } from "../src/dxcc-next";

const loaded = vi.hoisted(() => [] as string[]);
vi.mock("../src/bands-reduced-model.json.gz", async (original) => (loaded.push("bands"), original()));
vi.mock("../src/dxcc-reduced-model.json.gz", async (original) => (loaded.push("dxcc"), original()));
vi.mock("../src/reach-reduced-model.json.gz", async (original) => (loaded.push("reach"), original()));
vi.mock("../src/reach-offset-reduced-model.json.gz", async (original) => (loaded.push("reach offset"), original()));
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const END = Date.UTC(2026, 11, 10, 12, 0), EN = fieldIndex("EN"), JO = fieldIndex("JO");
const yesterday = [END - 22 * HOUR_MS, END - 23 * HOUR_MS, END - DAY_MS];
/** The hour's rows, one every 4 minutes: 6 stations of entity 230 in JO heard on 20m by 6 receivers in EN. */
const rows = Array.from({ length: 15 }, (_, i) => ({
  at: END - HOUR_MS + 60_000 + i * 240_000,
  data: gzipSync(Array.from({ length: 36 }, (_, j) => JSON.stringify({ band: "20m", mode: "FT8", senderCall: `Q0S${j % 6}`, receiverCall: `Q0R${Math.floor(j / 6)}`, senderGrid: "JO22", receiverGrid: "EN52", senderDxcc: 230, snrDb: -10 })).join("\n")),
}));
const capture = {
  captureList: async (after: number, limit: number) => rows.filter((r) => r.at > after).slice(0, limit).map((r) => ({ at: r.at })),
  captureGet: async (at: number) => rows.find((r) => r.at === at)?.data ?? null,
};
/** A server that has run all along but for the hours in `missing`. */
function server(missing: number[]) {
  const held = new Map<string, unknown>([[WITHHELD_KEY, JSON.stringify({ v: 1, at: 0, calls: [] })]]);
  const hours = Array.from({ length: 24 }, (_, i) => END - (i + 1) * HOUR_MS).filter((e) => !missing.includes(e));
  const cell = cellOf(4, JO, EN), key = keyOf(EN, 4, 230);
  for (const end of hours) {
    held.set(`bands/w/${end}.json`, JSON.stringify(windowToJson({ end, measured: true, cells: new Map([[cell, { s: 6, r: 6, open: true }]]) })));
    held.set(`dxcc/h/${end}.json`, JSON.stringify({ v: 1, end, measured: true, n: [key, 6], r: [EN * 16 + 4, 6], g: [4 * 1024 + 230, 6], ga: [230, 6], fa: [EN * 1024 + 230, 6] }));
  }
  held.set("dxcc/state.json", JSON.stringify({ v: 1, hours, known: [key, END / HOUR_MS - 1] }));
  const bucket = {
    async get(k: string) {
      const v = held.get(k) as string | undefined;
      return v === undefined ? null : { json: async () => JSON.parse(v), text: async () => v };
    },
    async put(k: string, v: unknown) { held.set(k, v); },
    async delete(k: string | string[]) { for (const x of [k].flat()) held.delete(x); },
    async list(o: { prefix: string }) { return { objects: [...held.keys()].filter((k) => k.startsWith(o.prefix)).sort().map((k) => ({ key: k })), truncated: false }; },
  };
  return { ARCHIVE: bucket, CARDS: bucket, OUTCOMES: { getByName: () => ({ writeCardsWithheld: async () => {} }) }, BRIDGE: { getByName: () => capture } } as unknown as Env;
}

let worker: typeof import("../src/index").default;
beforeAll(async () => {
  (globalThis as { caches?: unknown }).caches = { default: { match: async () => undefined, put: async () => {} } };
  worker = (await import("../src/index")).default;
});
async function replies(env: Env) {
  await worker.scheduled({ scheduledTime: END + 1_000, cron: "*/15 * * * *" } as ScheduledController, env);
  await worker.scheduled({ scheduledTime: END + 7 * 60_000, cron: DXCC_CRON } as ScheduledController, env);
  vi.useFakeTimers({ now: END + 8 * 60_000, toFake: ["Date"] });
  try {
    const ask = async (path: string) => (await (await worker.fetch(new Request(`https://api.openspotting.org${path}`), env)).json()) as Record<string, any>;
    const bands = await ask("/v0/bands/now?field=JO"), reach = await ask("/v0/reach?square=JO22&band=20m"), offset = await ask("/v0/reach?square=JO22&band=20m&offset=3"), dxcc = await ask("/v0/dxcc/next?field=EN&band=20m");
    return {
      chances: [bands.regions.find((r: any) => r.field === "EN").out.find((e: any) => e.band === "20m").next, reach.fields[0].chance, offset.fields[0].chance, dxcc.entities[0].bands[0].next],
      reduced: [bands, reach, offset, dxcc].map((r) => r.reduced),
    };
  } finally {
    vi.useRealTimers();
  }
}

it("loads none of the reduced trees, and marks nothing, when yesterday's windows are held", async () => {
  const r = await replies(server([]));
  for (const c of r.chances) expect(c).toBeGreaterThan(0);
  expect(r.reduced).toEqual([undefined, undefined, undefined, undefined]);
  expect(loaded).toEqual([]);
});

it("gives and marks a chance on every route when they are missing", async () => {
  const r = await replies(server(yesterday));
  for (const c of r.chances) expect(c).toBeGreaterThan(0);
  expect(r.reduced).toEqual([true, true, true, true]);
  expect(loaded.sort()).toEqual(["bands", "dxcc", "reach", "reach offset"]);
});
