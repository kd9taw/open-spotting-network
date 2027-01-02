// The front page's three calls, GET /v0/bands/world, /v0/space and /v0/bands/days, as the Worker
// answers them, their schemas and examples; and the trigger that fills two of them, apart from
// every other job.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOUR_MS, cellOf, windowToJson } from "../src/bands";
import { BANDS_NOW_KEY, wKey, type BandsDoc } from "../src/bands-now";
import { unpackHour } from "../src/bands-days";
import { DXCC_CRON, REBUILD_CRON } from "../src/dxcc-next";
import { FRONT_CRON } from "../src/front-page";
import { PUBLIC } from "../src/intake";
import { DAILY_CRON } from "../src/issued";
import { REACH_NOW_KEY, type ReachDoc } from "../src/reach";
import { valid, type Schema } from "./json-schema";
import worldExample from "../examples/v0/bands-world-reply.json";
import spaceExample from "../examples/v0/space-reply.json";
import daysExample from "../examples/v0/bands-days-reply.json";
import worldSchema from "../schema/v0/bands-world-reply.schema.json";
import spaceSchema from "../schema/v0/space-reply.schema.json";
import daysSchema from "../schema/v0/bands-days-reply.schema.json";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

/** The jobs a run started. The older ones only leave their name here; the two new ones do their work too. */
const ran = vi.hoisted(() => [] as string[]);
const named = vi.hoisted(() => (name: string) => async () => void ran.push(name));
vi.mock("../src/bands-now", async (original) => ({ ...(await original<object>()), refreshBands: named("bands") }));
vi.mock("../src/dxcc-next", async (original) => ({ ...(await original<object>()), refreshDxcc: named("dxcc"), rebuildDxcc: named("dxcc rebuild") }));
vi.mock("../src/issued", async (original) => ({ ...(await original<object>()), fingerprintIssued: named("fingerprint") }));
vi.mock("../src/provisional", async (original) => ({ ...(await original<object>()), runProvisional: named("provisional") }));
vi.mock("../src/jobs", async (original) => ({ ...(await original<object>()), startJobs: named("workflows") }));
vi.mock("../src/space", async (original) => {
  const m = await original<typeof import("../src/space")>();
  return { ...m, refreshSpace: vi.fn((...a: Parameters<typeof m.refreshSpace>) => (ran.push("space"), m.refreshSpace(...a))) };
});
vi.mock("../src/bands-days", async (original) => {
  const m = await original<typeof import("../src/bands-days")>();
  return { ...m, refreshDays: vi.fn((...a: Parameters<typeof m.refreshDays>) => (ran.push("days"), m.refreshDays(...a))) };
});
const { refreshSpace } = await import("../src/space");
const { refreshDays } = await import("../src/bands-days");
const { default: worker } = await import("../src/index");

const at = (time: string) => Date.parse(`2027-01-02T${time}:00Z`);
const SPACE_KEY = "space/now.json", DAYS_KEY = "bands/days.json";

const held = new Map<string, string>(), cached = new Map<string, Response>();
const bucket = {
  async get(key: string) {
    const v = held.get(key);
    return v === undefined ? null : { json: async () => JSON.parse(v) };
  },
  put: async (key: string, value: string) => void held.set(key, value),
  delete: async () => {},
};
/** An object no job or call here may touch. */
const untouched = (name: string) => ({ getByName: () => new Proxy({}, { get: (_, p) => { throw new Error(`${name}.${String(p)}`); } }) });
const env = { ARCHIVE: bucket, CARDS: bucket, BRIDGE: untouched("bridge"), OUTCOMES: untouched("outcomes"), HEARD: untouched("heard") } as unknown as Env;
const tick = (time: string, cron = FRONT_CRON) => worker.scheduled({ scheduledTime: at(time), cron, noRetry() {} } as ScheduledController, env);
const ask = (path: string, init?: RequestInit) => worker.fetch(new Request(`https://api.openspotting.org${path}`, init), env);

/** NOAA's saved files (test/space.test.ts), the points the aurora's lacks as 0. */
async function noaa(url: string): Promise<Response> {
  const text = readFileSync(`test/space/${url.slice(url.lastIndexOf("/") + 1)}`, "utf8");
  if (!url.includes("aurora")) return new Response(text);
  const file = JSON.parse(text) as { coordinates: [number, number, number][] };
  const points = new Map(file.coordinates.map(([lon, lat, v]) => [`${lon} ${lat}`, v]));
  const coordinates = Array.from({ length: 360 * 181 }, (_, i) => [Math.floor(i / 181), (i % 181) - 90]).map(([lon, lat]) => [lon, lat, points.get(`${lon} ${lat}`) ?? 0]);
  return new Response(JSON.stringify({ ...file, coordinates }));
}
/** A flat list as its groups of `n`. */
const groups = (a: number[], n: number) => Array.from({ length: a.length / n }, (_, i) => a.slice(i * n, i * n + n));

beforeEach(() => {
  held.clear();
  cached.clear();
  ran.length = 0;
  (globalThis as { caches?: unknown }).caches = {
    default: { match: async (key: Request) => cached.get(key.url)?.clone(), put: async (key: Request, r: Response) => void cached.set(key.url, r) },
  };
  vi.stubGlobal("fetch", vi.fn(noaa));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.useFakeTimers({ now: at("06:56"), toFake: ["Date"] });
});
afterEach(() => {
  vi.mocked(refreshSpace).mockClear();
  vi.mocked(refreshDays).mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the trigger", () => {
  /** Every trigger the handler knows, and the jobs a run of it starts. */
  const JOBS: [cron: string, time: string, jobs: string[]][] = [
    ["*/15 * * * *", "12:00", ["bands", "provisional", "workflows"]],
    [DXCC_CRON, "12:07", ["dxcc"]],
    [REBUILD_CRON, "12:12", ["dxcc rebuild"]],
    [DAILY_CRON, "00:40", ["fingerprint"]],
    [FRONT_CRON, "12:10", ["space"]],
  ];

  it("the published configuration lists the triggers the handler knows, and no other", () => {
    const config = JSON.parse(readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "")) as { triggers: { crons: string[] } };
    expect(config.triggers.crons).toEqual(JOBS.map(([cron]) => cron));
    expect(FRONT_CRON).toBe("10,25,40,55 * * * *");
  });

  it.each(JOBS)("%s runs its own jobs, and none of another's", async (cron, time, jobs) => {
    await tick(time, cron);
    expect(ran.sort()).toEqual(jobs);
  });

  it("the last seven days once an hour: in the run at minute 25, when the full hour's window has its late rows", async () => {
    for (const [time, jobs] of [["12:10", ["space"]], ["12:25", ["days", "space"]], ["12:40", ["space"]], ["12:55", ["space"]]] as const) {
      ran.length = 0;
      await tick(time);
      expect(ran.sort(), time).toEqual(jobs);
    }
  });

  it.each([["space", refreshSpace, DAYS_KEY], ["days", refreshDays, SPACE_KEY]] as const)("%s failing stops nothing of the other, and fails the run", async (_, job, other) => {
    vi.mocked(job).mockRejectedValueOnce(new Error("bucket down"));
    await expect(tick("07:25")).rejects.toThrow("bucket down");
    expect(held.has(other)).toBe(true);
  });

  it("both failing: each is logged with its job's name, and the run fails with the first", async () => {
    vi.mocked(refreshSpace).mockRejectedValueOnce(new Error("no space"));
    vi.mocked(refreshDays).mockRejectedValueOnce(new Error("no days"));
    await expect(tick("07:25")).rejects.toThrow("no space");
    expect(vi.mocked(console.error).mock.calls).toEqual([["front page: refreshSpace failed:", "no space"], ["front page: refreshDays failed:", "no days"]]);
  });

  it.each([["space", refreshSpace, DAYS_KEY], ["days", refreshDays, SPACE_KEY]] as const)("%s waiting keeps nothing of the other waiting", async (_, job, other) => {
    let go = () => {};
    vi.mocked(job).mockReturnValueOnce(new Promise<void>((done) => (go = done)));
    const run = tick("07:25");
    await vi.waitFor(() => expect(held.has(other)).toBe(true));
    go();
    await run;
  });
});

/** Stores what the server holds when it gives the three examples. */
async function fill(): Promise<void> {
  const cells = groups(worldExample.rows, 5).map(([from, to, band, open, chance]): BandsDoc["cells"][number] => [cellOf(band!, from!, to!), open === 1, chance! / 100, 1, 5]);
  held.set(BANDS_NOW_KEY, JSON.stringify({ v: 1, asOf: worldExample.asOf, measured: true, cut: "", cells } satisfies BandsDoc));
  const bands: ReachDoc["bands"] = {};
  for (const [band, field, n] of groups(worldExample.receivers.rows, 3)) (bands[worldExample.bands[band!]!] ??= { senders: [], receivers: [], cells: [] }).receivers.push(field!, n!, 0);
  held.set(REACH_NOW_KEY, JSON.stringify({ v: 1, asOf: worldExample.receivers.asOf, measured: true, held: true, bands } satisfies ReachDoc));
  daysExample.hours.forEach((hour, i) => {
    if (hour === null) return;
    const end = daysExample.start * 1000 + (i + 1) * HOUR_MS;
    held.set(wKey(end), JSON.stringify(windowToJson({ end, measured: true, cells: new Map(unpackHour(hour).map(([cell, n]) => [cell, { s: 5, r: n - 5, open: true }])) })));
  });
  for (let run = 0; run < 7; run++) await tick("06:25"); // 24 hours each
  await tick("06:55");
}

const ROUTES: [path: string, schema: Schema, example: Record<string, unknown>, none: string][] = [
  ["/v0/bands/world", worldSchema, worldExample, "no band figures yet"],
  ["/v0/space", spaceSchema, spaceExample, "no space weather yet"],
  ["/v0/bands/days", daysSchema, daysExample, "no figures of the last days yet"],
];

describe.each(ROUTES)("GET %s", (path, schema, example, none) => {
  it("answers anyone, a web page too, with exactly the example, valid against the schema", async () => {
    await fill();
    const r = await ask(path);
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    const body = await r.json();
    expect(valid(schema, body)).toBe(true);
    expect(body).toEqual(example);
    expect([...cached.keys()]).toEqual([`https://api.openspotting.org${path}`]);
  });

  it("is a public GET: 405 with allow: GET to POST", async () => {
    expect(PUBLIC[path]).toBe("GET");
    const r = await ask(path, { method: "POST" });
    expect(r.status).toBe(405);
    expect(r.headers.get("allow")).toBe("GET");
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("503 with nothing stored, and the same when what is stored cannot be read", async () => {
    for (const stored of [undefined, '{"v":1,']) {
      if (stored) for (const key of [BANDS_NOW_KEY, SPACE_KEY, DAYS_KEY]) held.set(key, stored);
      const r = await ask(path);
      expect(r.status).toBe(503);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.headers.get("retry-after")).toBe("60");
      expect(await r.json()).toEqual({ why: none, asOf: null });
    }
    expect(cached.size).toBe(0);
  });

  it("the schema is at its $id, says the reply may change without notice, and takes nothing that could name someone", () => {
    expect(schema.$id).toBe(`https://raw.githubusercontent.com/kd9taw/open-spotting-network/main/schema/v0/${path.slice(4).replace("/", "-")}-reply.schema.json`);
    expect(schema.description).toContain("it may change without notice; build on /v0/bands/now instead.");
    expect(valid(schema, example)).toBe(true);
    expect(valid(schema, { ...example, call: "Q1DX" })).toBe(false);
  });
});

describe("the schemas", () => {
  it("bands/world: receivers and reduced as the server can give them", () => {
    const ok = (over: Record<string, unknown>) => valid(worldSchema, { ...worldExample, ...over });
    expect(ok({ receivers: null, rows: [], measured: false, reduced: true })).toBe(true);
    expect(ok({ rows: [85, 49, 5, 1, -1] })).toBe(true);
    expect(ok({ rows: ["EN", 49, 5, 1, 50] })).toBe(false);
    expect(ok({ receivers: [] })).toBe(false);
  });

  it("space: every part can be null, and a grid has all its boxes", () => {
    const ok = (over: Record<string, unknown>) => valid(spaceSchema, { ...spaceExample, ...over });
    expect(ok({ flux: null, k: null, blackout: null, absorption: null, aurora: null })).toBe(true);
    for (const part of ["absorption", "aurora"] as const) expect(ok({ [part]: { ...spaceExample[part], v: spaceExample[part].v.slice(1) } }), part).toBe(false);
  });

  it("bands/days: 168 hours, each packed or null", () => {
    const ok = (hours: unknown[]) => valid(daysSchema, { ...daysExample, hours });
    expect(ok(daysExample.hours.slice(1))).toBe(false);
    expect(ok([0, ...daysExample.hours.slice(1)])).toBe(false);
    expect(ok(["Q1DX!", ...daysExample.hours.slice(1)])).toBe(false);
  });
});
