// GET /v0/space: NOAA's flux, K index, blackout, absorption and aurora, each with its own time.
// test/space/ holds NOAA's files of 2027-01-02, 06:52 UTC: flux, scales and absorption whole, the
// K index's last four rows, and of the aurora's 65,160 points the 32 of four boxes (aurora() below
// puts the others back as 0).
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { refreshSpace, spaceNow, spaceReply, type SpaceDoc, type SpaceReply } from "../src/space";
import { refuseFirstPuts, throughRetries } from "./r2-flaky";

const HOST = "https://services.swpc.noaa.gov/";
const FLUX = "products/summary/10cm-flux.json", K = "products/noaa-planetary-k-index.json", SCALES = "products/noaa-scales.json";
const DRAP = "text/drap_global_frequencies.txt", AURORA = "json/ovation_aurora_latest.json";
const FILES = [FLUX, K, SCALES, DRAP, AURORA];
const saved = (path: string) => readFileSync(`test/space/${path.slice(path.lastIndexOf("/") + 1)}`, "utf8");

type Point = [lon: number, lat: number, value: number];
/** NOAA's aurora file with every point in NOAA's order: longitude 0 to 359, in each latitude -90 to 90. */
function aurora(value: (lon: number, lat: number) => number): string {
  const coordinates: Point[] = [];
  for (let lon = 0; lon < 360; lon++) for (let lat = -90; lat <= 90; lat++) coordinates.push([lon, lat, value(lon, lat)]);
  return JSON.stringify({ ...JSON.parse(saved(AURORA)), coordinates });
}
const points = new Map((JSON.parse(saved(AURORA)) as { coordinates: Point[] }).coordinates.map(([lon, lat, v]) => [`${lon} ${lat}`, v]));
const real = (): Record<string, string> => ({
  ...Object.fromEntries(FILES.map((f) => [f, saved(f)])),
  [AURORA]: aurora((lon, lat) => points.get(`${lon} ${lat}`) ?? 0),
});

const sec = (iso: string) => Date.parse(iso) / 1000;
const NOW = Date.parse("2027-01-02T06:55:00Z");
const PARTS = ["flux", "k", "blackout", "absorption", "aurora"] as const;
/** A grid's place: column from 180 W by 4 degrees, row from the south pole by 2. */
const cell = (west: number, south: number) => ((south + 90) / 2) * 90 + (west + 180) / 4;

const held = new Map<string, string>();
const bucket = {
  async get(key: string) {
    const v = held.get(key);
    return v === undefined ? null : { json: async <T>() => JSON.parse(v) as T };
  },
  put: async (key: string, value: string | Uint8Array): Promise<unknown> => held.set(key, String(value)),
  delete: async () => {},
};
const stored = () => JSON.parse(held.get("space/now.json")!) as SpaceDoc;

type Answer = string | (() => Response | Promise<Response>) | ((init: RequestInit) => Promise<Response>);
let asked: { url: string; init: RequestInit }[];
/** As the Worker's own fetch, which refuses to be called as another object's method. */
const serve = (files: Record<string, Answer>) =>
  (async function (this: unknown, url: string, init: RequestInit) {
    if (this !== undefined) throw new TypeError("Illegal invocation");
    asked.push({ url, init });
    const a = files[url.slice(HOST.length)]!;
    return typeof a === "string" ? new Response(a) : a(init);
  }) as unknown as typeof fetch;
const refresh = (files: Record<string, Answer>, at = NOW) => refreshSpace(at, { bucket, fetch: serve(files) });

beforeEach(() => {
  held.clear();
  asked = [];
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("refreshSpace", () => {
  it("reads each file", async () => {
    await refresh(real());
    const d = stored();
    expect(d.asOf).toBe(NOW / 1000);
    expect(d.flux).toEqual({ value: 112, at: sec("2027-01-01T20:00:00Z") });
    expect(d.k).toEqual({ value: 2, from: sec("2027-01-02T03:00:00Z") });
    expect(d.blackout).toEqual({ r: 0, text: "none", at: sec("2027-01-02T06:51:00Z") });
    expect(d.absorption).toMatchObject({ at: sec("2027-01-02T06:48:00Z"), w: 90, h: 90 });
    expect(d.aurora).toMatchObject({ at: sec("2027-01-02T06:48:00Z"), until: sec("2027-01-02T07:38:00Z"), w: 90, h: 90 });
  });

  it("asks for each file once, by name, with 10 seconds for it", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await refresh(real());
    expect(asked.map((a) => a.url).sort()).toEqual(FILES.map((f) => HOST + f).sort());
    for (const { init } of asked) expect(new Headers(init.headers).get("user-agent")).toBe("open-spotting-network (+https://openspotting.org)");
    expect(timeout.mock.calls).toEqual(FILES.map(() => [10_000]));
  });

  it("grid: absorption in tenths of MHz from the south-west corner", async () => {
    await refresh(real());
    const { v } = stored().absorption!;
    expect(v.length).toBe(8100);
    expect([v[0], v[89]]).toEqual([32, 33]); // the file's last row, -89: 3.2 first, 3.3 last
    expect([v[cell(76, -28)], v[cell(80, -28)], v[cell(84, -28)]]).toEqual([66, 66, 65]); // row -27, columns 78, 82, 86
    expect(v[cell(80, 26)]).toBe(48); // row 27, its mirror in the north
    expect(Math.max(...v)).toBe(66);
  });

  it("grid: aurora as the mean of each box, in whole percent", async () => {
    await refresh(real());
    const { v } = stored().aurora!;
    expect(v.length).toBe(8100);
    expect(v[cell(-112, 60)]).toBe(27); // 248 to 251 east: 27 six times, 26 twice
    expect(v[cell(0, -90)]).toBe(1); // 2 and 0, four times
    expect(v[cell(-180, 64)]).toBe(3); // 180 to 183 east: 22 in eight points
    expect(v[cell(176, 64)]).toBe(2); // 176 to 179 east: 19 in eight points
    expect(v.filter((x) => x > 0).length).toBe(4);
  });

  it("grid: every aurora point is in its own box, the pole's in the last row", async () => {
    await refresh({ ...real(), [AURORA]: aurora((lon) => Math.floor(((lon + 180) % 360) / 4)) });
    expect(stored().aurora!.v).toEqual(Array.from({ length: 8100 }, (_, i) => i % 90));
    await refresh({ ...real(), [AURORA]: aurora((_, lat) => Math.min(89, Math.floor((lat + 90) / 2))) });
    expect(stored().aurora!.v).toEqual(Array.from({ length: 8100 }, (_, i) => Math.floor(i / 90)));
    await refresh({ ...real(), [AURORA]: aurora((_, lat) => (lat === 90 ? 90 : 0)) });
    expect(stored().aurora!.v).toEqual(Array.from({ length: 8100 }, (_, i) => (i < 8010 ? 0 : 30))); // one row of three
  });

  // What was stored before, every part unlike the files'.
  const before: SpaceDoc = {
    v: 1, asOf: NOW / 1000 - 900,
    flux: { value: 99, at: 1 }, k: { value: 9, from: 2 }, blackout: { r: 3, text: "strong", at: 3 },
    absorption: { at: 4, w: 90, h: 90, v: [7] }, aurora: { at: 5, until: 6, w: 90, h: 90, v: [8] },
  };
  const edit = (file: string, from: string | RegExp, to: string) => {
    const text = real()[file]!, out = text.replace(from, to);
    expect(out).not.toBe(text);
    return out;
  };
  const broken: [string, string, (typeof PARTS)[number], () => Answer][] = [
    ["status 500", FLUX, "flux", () => () => new Response(saved(FLUX), { status: 500 })],
    ["broken JSON", K, "k", () => saved(K).slice(0, -2)],
    ["a refused connection", SCALES, "blackout", () => () => Promise.reject(new TypeError("fetch failed"))],
    ["a table of 89 rows", DRAP, "absorption", () => edit(DRAP, /^ 27 \|.*\n/m, "")],
    ["a table without its last row", DRAP, "absorption", () => edit(DRAP, /^-89 \|.*\n/m, "")],
    ["a table cut inside its last number", DRAP, "absorption", () => edit(DRAP, /\d\n*$/, "")],
    ["a row of 89 values", DRAP, "absorption", () => edit(DRAP, /^( 27 \|) +0\.0/m, "$1")],
    ["rows from the south", DRAP, "absorption", () => {
      const lines = saved(DRAP).split("\n"), rows = lines.filter((l) => l.includes("|"));
      return lines.map((l) => (l.includes("|") ? rows.pop()! : l)).join("\n");
    }],
    ["columns from Greenwich", DRAP, "absorption", () => edit(DRAP, "-178 -174", "   2    6")],
    ["no time", DRAP, "absorption", () => edit(DRAP, "Valid At", "Made")],
    ["a point missing", AURORA, "aurora", () => edit(AURORA, "[7,-20,0],", "")],
    ["the last point missing", AURORA, "aurora", () => edit(AURORA, ",[359,90,0]", "")],
    ["a point twice and another missing", AURORA, "aurora", () => edit(AURORA, "[7,-20,0]", "[7,-21,0]")],
    ["K rows as arrays", K, "k", () => '[["time_tag","Kp"],["2027-01-02T03:00:00","2.00"]]'],
    ["no K rows", K, "k", () => "[]"],
    ["an R scale of null", SCALES, "blackout", () => edit(SCALES, '"Scale": "0"', '"Scale": null')],
    ["an R scale of nothing", SCALES, "blackout", () => edit(SCALES, '"Scale": "0"', '"Scale": ""')],
    ["an R text of null", SCALES, "blackout", () => edit(SCALES, '"Text": "none"', '"Text": null')],
    ["a time of 2099", FLUX, "flux", () => edit(FLUX, "2027-01-01", "2099-01-01")],
    ["a time in another zone", FLUX, "flux", () => edit(FLUX, "20:00:00", "20:00:00-06:00")],
    ["flux 401", FLUX, "flux", () => edit(FLUX, "112", "401")],
    ["flux -1", FLUX, "flux", () => edit(FLUX, "112", "-1")],
    ["flux null", FLUX, "flux", () => edit(FLUX, "112", "null")],
    ["K 9.33", K, "k", () => edit(K, '"Kp":2.00', '"Kp":9.33')],
    ["R 6", SCALES, "blackout", () => edit(SCALES, '"Scale": "0"', '"Scale": "6"')],
    ["absorption 35.1", DRAP, "absorption", () => edit(DRAP, "6.6", "35.1")],
    ["absorption -0.1", DRAP, "absorption", () => edit(DRAP, "6.6", "-0.1")],
    ["absorption not a number", DRAP, "absorption", () => edit(DRAP, "6.6", "n/a")],
    ["aurora 101", AURORA, "aurora", () => edit(AURORA, "[248,60,27]", "[248,60,101]")],
    ["aurora null", AURORA, "aurora", () => edit(AURORA, "[248,60,27]", "[248,60,null]")],
  ];
  it.each(broken)("one file fails: %s", async (_, file, part, answer) => {
    await refresh(real());
    const good = stored();
    held.set("space/now.json", JSON.stringify(before));
    await refresh({ ...real(), [file]: answer() });
    expect(stored()).toEqual({ ...good, [part]: before[part] });
  });

  it("one file fails: no answer in time, in the middle of the file too", async () => {
    await refresh(real());
    const good = stored();
    for (const begun of [false, true]) {
      held.set("space/now.json", JSON.stringify(before));
      vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort(new DOMException("timed out", "TimeoutError")));
      // Only this file listens to the signal, as if only it were slow.
      const slow = (init: RequestInit) => {
        const cut = <T>() => new Promise<T>((_, no) => (init.signal!.aborted ? no(init.signal!.reason) : init.signal!.addEventListener("abort", () => no(init.signal!.reason))));
        return begun ? Promise.resolve(new Response(new ReadableStream({ pull: () => cut<void>() }))) : cut<Response>();
      };
      await refresh({ ...real(), [DRAP]: slow });
      expect(stored()).toEqual({ ...good, absorption: before.absorption });
    }
  });

  it("one file fails: a body without end is read to the cap and no further", async () => {
    await refresh(real());
    const good = stored();
    held.set("space/now.json", JSON.stringify(before));
    const CAP = 4_000_000, CHUNK = 64 * 1024;
    let read = 0, cancelled = false;
    const endless = () => new Response(new ReadableStream({
      pull(c) {
        if (read > 2 * CAP) return c.close(); // so that a reader without a cap ends too
        read += CHUNK;
        c.enqueue(new Uint8Array(CHUNK).fill(32));
      },
      cancel: () => void (cancelled = true),
    }, { highWaterMark: 0 }));
    await refresh({ ...real(), [FLUX]: endless });
    expect(stored()).toEqual({ ...good, flux: before.flux });
    expect(read).toBeGreaterThan(CAP);
    expect(read).toBeLessThanOrEqual(CAP + CHUNK);
    expect(cancelled).toBe(true);
  });

  it("a file's time may be 10 minutes ahead of the clock, and no more; the aurora's forecast is exempt", async () => {
    const last = sec("2027-01-02T06:51:00Z") * 1000; // the blackout's, the newest of the five
    await refresh(real(), last - 600_000);
    expect(PARTS.filter((p) => stored()[p] === null)).toEqual([]);
    held.clear();
    await refresh(real(), last - 601_000);
    expect(PARTS.filter((p) => stored()[p] === null)).toEqual(["blackout"]);
  });

  it("an older file does not replace a newer value, and one of the same time does", async () => {
    const at = sec("2027-01-01T20:00:00Z"), from = sec("2027-01-02T03:00:00Z");
    const put = (by: number) => held.set("space/now.json", JSON.stringify({ ...before, flux: { value: 99, at: at + by }, k: { value: 9, from: from + by } }));
    put(1);
    await refresh(real());
    expect(stored()).toMatchObject({ asOf: NOW / 1000, flux: { value: 99, at: at + 1 }, k: { value: 9, from: from + 1 } });
    put(0);
    await refresh(real());
    expect(stored()).toMatchObject({ flux: { value: 112, at }, k: { value: 2, from } });
  });

  it("a stored time more than 10 minutes ahead is replaced by the next good file", async () => {
    const put = (at: number) => held.set("space/now.json", JSON.stringify({ ...before, flux: { value: 99, at } }));
    put(sec("2099-01-01T20:00:00Z"));
    await refresh(real());
    expect(stored().flux).toEqual({ value: 112, at: sec("2027-01-01T20:00:00Z") });
    put(NOW / 1000 + 600);
    await refresh(real());
    expect(stored().flux!.value).toBe(99);
    put(NOW / 1000 + 601);
    await refresh(real());
    expect(stored().flux!.value).toBe(112);
  });

  it("an unreadable stored document is logged and made again", async () => {
    held.set("space/now.json", '{"v":1,"asOf":');
    await refresh({ ...real(), [K]: "" });
    expect(PARTS.filter((p) => stored()[p] === null)).toEqual(["k"]);
    expect(console.error).toHaveBeenCalledTimes(2); // the document and the K index
  });

  it("any other error in reading the stored document ends the run and leaves it as it is", async () => {
    for (const get of [
      async () => Promise.reject(new Error("get: internal error")),
      async () => ({ json: async () => Promise.reject(new Error("Network connection lost.")) }),
    ]) {
      held.set("space/now.json", "kept");
      await expect(refreshSpace(NOW, { bucket: { ...bucket, get }, fetch: serve(real()) })).rejects.toThrow();
      expect(held.get("space/now.json")).toBe("kept");
    }
  });

  it.each(["112", '"2027-01-01T20:00:00"'])("a log line holds at most 80 characters of a bad value: %s", async (good) => {
    await refresh({ ...real(), [FLUX]: edit(FLUX, good, `"${"x".repeat(5000)}"`) });
    const [[, message]] = vi.mocked(console.error).mock.calls as [[string, string]];
    expect(message).toMatch(/^"x{79} is not /);
    expect(message.length).toBeLessThan(120);
  });

  it("the limits themselves are good values", async () => {
    await refresh({
      ...real(),
      [FLUX]: edit(FLUX, "112", "400"), [K]: edit(K, '"Kp":2.00', '"Kp":9.00'), [SCALES]: edit(SCALES, '"Scale": "0"', '"Scale": "5"'),
      [DRAP]: edit(DRAP, "6.6", "35.0"), [AURORA]: aurora(() => 100),
    });
    const d = stored();
    expect([d.flux!.value, d.k!.value, d.blackout!.r, Math.max(...d.absorption!.v), d.aurora!.v[0]]).toEqual([400, 9, 5, 350, 100]);
  });

  it("a file that fails with nothing stored is null", async () => {
    await refresh({ ...real(), [K]: "" });
    expect(stored().k).toBeNull();
    expect(stored().flux).not.toBeNull();
  });

  it("never throws: every fetch rejecting leaves the stored document as it was", async () => {
    const none = Object.fromEntries(FILES.map((f) => [f, () => Promise.reject(new TypeError("fetch failed"))]));
    await refresh(none);
    expect(held.size).toBe(0);
    const text = JSON.stringify(before);
    held.set("space/now.json", text);
    await refresh(none);
    expect(held.get("space/now.json")).toBe(text);
    expect(console.error).toHaveBeenCalledTimes(10);
  });

  it("is stored through R2's passing error", async () => {
    vi.useFakeTimers();
    const flaky = { ...bucket };
    refuseFirstPuts(flaky);
    await throughRetries(refreshSpace(NOW, { bucket: flaky, fetch: serve(real()) }));
    expect(stored().flux?.value).toBe(112);
  });
});

/** Every part with the time `at`, Unix seconds. */
const doc = (at: number): SpaceDoc => ({
  v: 1, asOf: NOW / 1000,
  flux: { value: 112, at }, k: { value: 2, from: at }, blackout: { r: 0, text: "none", at },
  absorption: { at, w: 90, h: 90, v: [32] }, aurora: { at, until: at + 3000, w: 90, h: 90, v: [1] },
});

describe("spaceReply", () => {
  it("gives the stored parts and the credit", () => {
    const d = doc(NOW / 1000);
    expect(spaceReply(d, NOW)).toEqual({ ...d, credit: "NOAA Space Weather Prediction Center" } satisfies SpaceReply);
  });

  it.each([["flux", 48], ["k", 9], ["blackout", 1], ["absorption", 1], ["aurora", 2]] as const)("too old: %s after %i hours", (part, hours) => {
    const fresh = doc(NOW / 1000), limit = NOW / 1000 - hours * 3600;
    const one = (at: number) => spaceReply({ ...fresh, [part]: doc(at)[part] }, NOW);
    expect(one(limit)[part]).toEqual(doc(limit)[part]);
    expect(one(limit - 1)).toEqual({ ...spaceReply(fresh, NOW), [part]: null });
  });
});

describe("spaceReply, times ahead of the clock", () => {
  it.each(PARTS)("%s is given up to 10 minutes ahead, and no further", (part) => {
    const fresh = doc(NOW / 1000), one = (ahead: number) => spaceReply({ ...fresh, [part]: doc(NOW / 1000 + ahead)[part] }, NOW);
    expect(one(600)[part]).not.toBeNull();
    expect(one(601)).toEqual({ ...spaceReply(fresh, NOW), [part]: null });
  });
});

describe("spaceReply, the K index between two periods", () => {
  it("is still given when the next three hours have just ended and their value is not out", () => {
    const from = sec("2027-01-02T03:00:00Z"), k = { value: 2, from };
    const at = (iso: string) => spaceReply({ ...doc(from), k }, Date.parse(iso)).k;
    expect(at("2027-01-02T09:10:00Z")).toEqual(k);
    expect(at("2027-01-02T12:00:00Z")).toEqual(k);
    expect(at("2027-01-02T12:00:01Z")).toBeNull();
  });
});

describe("spaceNow", () => {
  const cached = new Map<string, Response>();
  let reads = 0;
  const counted = { ...bucket, get: (key: string) => (reads++, bucket.get(key)) };
  const cache = {
    match: async (key: Request) => cached.get(key.url)?.clone(),
    put: async (key: Request, r: Response) => void cached.set(key.url, r),
  } as unknown as Pick<Cache, "match" | "put">;
  const ask = (now: number, query = "") => spaceNow(new URL(`https://api.openspotting.org/v0/space${query}`), { bucket: counted, cache, now });

  beforeEach(() => {
    cached.clear();
    reads = 0;
  });

  it("nothing stored", async () => {
    const r = await ask(NOW);
    expect(r.status).toBe(503);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("retry-after")).toBe("60");
    expect(await r.json()).toEqual({ why: "no space weather yet", asOf: null });
    expect(cached.size).toBe(0);
  });

  it("is spaceReply of the stored document, 200 with nulls when every part is too old", async () => {
    held.set("space/now.json", JSON.stringify(doc(NOW / 1000)));
    const r = await ask(NOW);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(spaceReply(doc(NOW / 1000), NOW));
    cached.clear();
    const old = await ask(NOW + 49 * 3600_000);
    expect(old.status).toBe(200);
    expect(await old.json()).toEqual({ v: 1, asOf: NOW / 1000, flux: null, k: null, blackout: null, absorption: null, aurora: null, credit: "NOAA Space Weather Prediction Center" });
  });

  it("kept: one copy whatever the query, and the second call reads no bucket", async () => {
    held.set("space/now.json", JSON.stringify(doc(NOW / 1000)));
    const first = await (await ask(NOW)).text();
    expect(reads).toBe(1);
    expect(await (await ask(NOW, "?x=1")).text()).toBe(first);
    expect(reads).toBe(1);
  });

  it.each([[0, 900], [6 * 60_000, 600], [3 * 3600_000, 60]])("kept: %i ms after the refresh, for %i s", async (after, age) => {
    held.set("space/now.json", JSON.stringify(doc(NOW / 1000)));
    expect((await ask(NOW + after)).headers.get("cache-control")).toBe(`public, max-age=${age}`);
  });
});
