// GET /v0/bands/days: the last 168 hours of band openings in one document, and the job that
// rolls it on from the windows bands-now keeps.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOUR_MS, NOW_BANDS, cellOf, windowToJson, type Figure, type Window } from "../src/bands";
import { bandsDays, packHour, refreshDays, unpackHour, type DaysReply } from "../src/bands-days";
import { wKey } from "../src/bands-now";
import { ATTRIBUTION } from "../src/intake";
import { refuseFirstPuts, throughRetries } from "./r2-flaky";

const END = Date.UTC(2026, 11, 20, 6), MINUTE = 60_000, DAYS_KEY = "bands/days.json";
const TOP = NOW_BANDS.length * 324 * 324;
/** The hour ending `k` hours before END. */
const back = (k: number) => END - k * HOUR_MS;
/** The run at minute 25 after an hour's end. */
const run = (end = END, budget?: number) => refreshDays(end + 25 * MINUTE, { bucket }, budget);

/** Numbers from 0 to under `n`, the same on every run of the tests. */
function random(seed: number) {
  return (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
}
const win = (end: number, cells: [number, Figure][], measured = true): Window => ({ end, measured, cells: new Map(cells) });

const held = new Map<string, string>();
let reads: string[], reading: number, most: number;
/** Runs when a key is read, after its value was taken. */
let onRead: (key: string) => unknown;
const bucket = {
  async get(key: string) {
    reads.push(key);
    const v = held.get(key);
    most = Math.max(most, ++reading);
    await onRead(key);
    reading--;
    return v === undefined ? null : { json: async <T>() => JSON.parse(v) as T };
  },
  put: async (key: string, value: string | Uint8Array): Promise<unknown> => held.set(key, String(value)),
  delete: async () => {},
};
/** Stores the window ending at `end`: one open cell that tells which hour it is. */
const mark = (end: number): [cell: number, stations: number][] => [[(end / HOUR_MS) % 1000, 10]];
const store = (end: number, measured = true) => held.set(wKey(end), JSON.stringify(windowToJson(win(end, [[mark(end)[0]![0], { s: 5, r: 5, open: true }]], measured))));
const storeBack = (from: number, to: number) => {
  for (let k = from; k <= to; k++) store(back(k));
};
/** The windows asked for since the last call, as their ends. */
const asked = () => reads.splice(0).filter((k) => k !== DAYS_KEY).map((k) => Number(/^bands\/w\/(\d+)\.json$/.exec(k)![1]));

const cached = new Map<string, Response>();
const cache = {
  match: async (key: Request) => cached.get(key.url)?.clone(),
  put: async (key: Request, r: Response) => void cached.set(key.url, r),
} as unknown as Pick<Cache, "match" | "put">;
const ask = (now: number, query = "") => bandsDays(new URL(`https://api.openspotting.org/v0/bands/days${query}`), { bucket, cache, now });
/** The reply made afresh, without a trace in `reads`. */
async function reply(end = END): Promise<DaysReply> {
  cached.clear();
  const n = reads.length, r = await ask(end + 26 * MINUTE);
  reads.length = n;
  expect(r.status).toBe(200);
  const body = (await r.json()) as DaysReply;
  expect(body.hours.length).toBe(168);
  return body;
}
/** Each hour of the reply unpacked, oldest first. */
const opened = async (end = END) => (await reply(end)).hours.map((h) => (h === null ? null : unpackHour(h)));
/** What the reply should hold: each hour's mark, null where `gap` says. */
const expected = (end: number, gap: (k: number) => boolean) => Array.from({ length: 168 }, (_, i) => (gap(167 - i) ? null : mark(end - (167 - i) * HOUR_MS)));

beforeEach(() => {
  held.clear();
  cached.clear();
  reads = [];
  reading = most = 0;
  onRead = () => {};
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("packHour", () => {
  it.each([0, 1, 5000])("round trip: %i open cells come back, by rising number, without the closed ones", (n) => {
    const r = random(n + 1), cells = new Map<number, Figure>();
    while (cells.size < n) cells.set(r(TOP), { s: 5 + r(200), r: 5 + r(200), open: true });
    const open = [...cells].map(([c, f]): [number, number] => [c, Math.min(255, f.s + f.r)]).sort((a, b) => a[0] - b[0]);
    for (let left = n + 3; left; ) {
      const c = r(TOP);
      if (cells.has(c)) continue;
      cells.set(c, { s: 4, r: 90, open: false });
      left--;
    }
    expect(unpackHour(packHour(win(END, [...cells])))).toEqual(open);
  });

  it("the bytes a client reads: differences in 7-bit groups, then senders and receivers together up to 255", () => {
    const s = packHour(win(END, [
      [16517, { s: 5, r: 7, open: true }],
      [5, { s: 5, r: 5, open: true }],
      [133, { s: 100, r: 200, open: true }],
      [6, { s: 4, r: 9, open: false }],
    ]));
    expect(s).toBe("BQqAAf+AgAEM"); // 05 0a, 80 01 ff, 80 80 01 0c
    expect(unpackHour(s)).toEqual([[5, 10], [133, 255], [16517, 12]]);
  });

  it("the first and the last cell there are", () => {
    const last = cellOf(NOW_BANDS.length - 1, 323, 323);
    expect(unpackHour(packHour(win(END, [[0, { s: 5, r: 5, open: true }], [last, { s: 128, r: 127, open: true }]])))).toEqual([[0, 10], [last, 255]]);
  });
});

describe("refreshDays", () => {
  it("rolls: the oldest hour goes, the newest comes, and one window is read", async () => {
    storeBack(0, 168);
    await run(back(1), 168);
    expect(await opened(back(1))).toEqual(expected(back(1), () => false));
    asked();
    await run();
    expect(asked()).toEqual([END]);
    const r = await reply();
    expect([r.start, r.asOf]).toEqual([(END - 168 * HOUR_MS) / 1000, END / 1000]);
    expect(await opened()).toEqual(expected(END, () => false));
    expect(held.get(DAYS_KEY)).not.toContain(String(back(168)));
  });

  it("gap: a missing window and one that is no measure are null at their places", async () => {
    storeBack(0, 167);
    held.delete(wKey(back(3)));
    store(back(7), false);
    store(back(100), false);
    await run(END, 168);
    expect(await opened()).toEqual(expected(END, (k) => [3, 7, 100].includes(k)));
  });

  it("gap: a measured hour with nothing open is not one", async () => {
    storeBack(1, 167);
    held.set(wKey(END), JSON.stringify(windowToJson(win(END, [[9, { s: 4, r: 4, open: false }]]))));
    await run(END, 168);
    expect((await opened()).at(-1)).toEqual([]);
    asked();
    await run();
    expect(asked()).toEqual([]);
  });

  it("gap: asked for again while it is under 24 hours old, and filled once the window is there", async () => {
    storeBack(-30, 167);
    held.delete(wKey(END));
    store(back(1), false);
    await run(END, 168);
    asked();
    for (let h = 1; h <= 25; h++) {
      await run(back(-h));
      expect(asked()).toEqual([back(-h), ...(h < 24 ? [END] : []), ...(h < 23 ? [back(1)] : [])]);
    }
    expect(await opened(back(-25))).toEqual(expected(back(-25), (k) => k === 25 || k === 26));
  });

  it("gap: the same run again fills it", async () => {
    storeBack(0, 167);
    held.delete(wKey(back(2)));
    store(back(5), false);
    await run(END, 168);
    asked();
    storeBack(2, 5);
    await run();
    expect(asked()).toEqual([back(2), back(5)]);
    expect(await opened()).toEqual(expected(END, () => false));
  });

  it("cold start: the newest 24 hours first, one window at a time", async () => {
    storeBack(0, 167);
    await run();
    expect(asked()).toEqual(Array.from({ length: 24 }, (_, k) => back(k)));
    expect(most).toBe(1);
    expect(await opened()).toEqual(expected(END, (k) => k >= 24));
  });

  it.each([["every window there", true], ["no window there", false]])("cold start: after seven hourly runs of 24 reads every hour has been asked for, %s", async (_, there) => {
    if (there) storeBack(-6, 167);
    const all = new Set<number>();
    for (let h = 0; h < 7; h++) {
      await run(back(-h));
      const ends = asked();
      expect(ends.length).toBe(24);
      expect(ends[0]).toBe(back(-h));
      for (const e of ends) all.add(e);
      await reply(back(-h));
    }
    const last = back(-6);
    expect([...all].sort((a, b) => b - a)).toEqual(Array.from({ length: 168 }, (_, k) => last - k * HOUR_MS));
    expect(await opened(last)).toEqual(expected(last, () => !there));
  });

  it("hours missed by the job itself are asked for, however old", async () => {
    storeBack(0, 207);
    await run(back(40), 168);
    asked();
    await run();
    await run(back(-1));
    expect(await opened(back(-1))).toEqual(expected(back(-1), (k) => k === 0));
  });

  it("an earlier run that ends or comes after a later one changes nothing", async () => {
    storeBack(0, 168);
    await run(back(1), 168);
    held.delete(DAYS_KEY);
    onRead = async (key) => {
      if (key !== wKey(back(3))) return;
      onRead = () => {};
      await run(END, 168); // the later run, from start to end, while the earlier one reads
    };
    await run(back(1), 168);
    expect(await opened()).toEqual(expected(END, () => false));
    const later = held.get(DAYS_KEY);
    await run(back(1));
    expect(held.get(DAYS_KEY)).toBe(later);
  });

  it("two runs for one hour: a gap the one has filled is not put back by the other", async () => {
    storeBack(0, 167);
    held.delete(wKey(back(3)));
    await run(END, 168);
    onRead = async (key) => {
      if (key !== wKey(back(3))) return; // not there, as this run sees it
      onRead = () => {};
      store(back(3));
      await run();
    };
    await run();
    expect(await opened()).toEqual(expected(END, () => false));
  });

  it("an unreadable stored document is logged and made again", async () => {
    storeBack(0, 167);
    held.set(DAYS_KEY, '{"end":17');
    await run();
    expect(console.error).toHaveBeenCalled();
    expect(await opened()).toEqual(expected(END, (k) => k >= 24));
  });

  it("any other error in reading the stored document ends the run and leaves it as it is", async () => {
    storeBack(0, 168);
    await run(back(1), 168);
    const before = held.get(DAYS_KEY);
    const get = bucket.get;
    for (const broken of [
      async () => Promise.reject(new Error("get: internal error")),
      async () => ({ json: async () => Promise.reject(new Error("Network connection lost.")) }),
    ]) {
      await expect(refreshDays(END + 25 * MINUTE, { bucket: { ...bucket, get: (key: string) => (key === DAYS_KEY ? broken() : get(key)) } })).rejects.toThrow();
      expect(held.get(DAYS_KEY)).toBe(before);
    }
  });

  it("an unreadable window is a gap and stops no other", async () => {
    storeBack(0, 167);
    held.set(wKey(back(2)), '{"end":17');
    await run(END, 168);
    expect(console.error).toHaveBeenCalled();
    expect(await opened()).toEqual(expected(END, (k) => k === 2));
  });

  it("any other error in reading a window is logged, leaves the hour as never asked for, and the other hours are stored", async () => {
    storeBack(-1, 167);
    onRead = (key) => {
      if (key === wKey(back(2)) || key === wKey(back(100))) throw new Error("get: internal error");
    };
    await run(END, 168);
    expect(console.error).toHaveBeenCalledTimes(2);
    expect(await opened()).toEqual(expected(END, (k) => k === 2 || k === 100));
    onRead = () => {};
    asked();
    await run(back(-1));
    expect(asked()).toEqual([back(-1), back(2), back(100)]); // no gap, or the one of 100 hours would not be asked for again
    expect(await opened(back(-1))).toEqual(expected(back(-1), () => false));
  });

  it("not one window could be read: the run fails and leaves the document as it is", async () => {
    storeBack(0, 168);
    await run(back(1), 168);
    const before = held.get(DAYS_KEY);
    const failing = (...ends: number[]) => (onRead = (key) => {
      if (ends.some((e) => key === wKey(e))) throw new Error("get: internal error");
    });
    asked();
    failing(END);
    await expect(run()).rejects.toThrow("not one window"); // the newest hour alone is asked for
    expect(asked()).toEqual([END]);
    expect(held.get(DAYS_KEY)).toBe(before);
    held.delete(DAYS_KEY);
    failing(...Array.from({ length: 24 }, (_, k) => back(k)));
    await expect(run()).rejects.toThrow("not one window");
    expect(asked().length).toBe(24);
    expect(held.has(DAYS_KEY)).toBe(false);
  });

  it("a missing window is no failed read: the run stores the gap, beside a failed read too", async () => {
    storeBack(1, 168);
    await run(back(1), 168);
    await run(); // the newest hour alone is asked for, and is not there
    expect(JSON.parse(held.get(DAYS_KEY)!)).toMatchObject({ end: END, hours: { [END]: null } });
    onRead = (key) => {
      if (key === wKey(back(-1))) throw new Error("get: internal error");
    };
    await run(back(-1)); // the newest fails, the gap is still not there
    const doc = JSON.parse(held.get(DAYS_KEY)!) as { end: number; hours: Record<number, string | null> };
    expect([doc.end, doc.hours[END], doc.hours[back(-1)]]).toEqual([back(-1), null, undefined]);
  });

  it("is stored through R2's passing error", async () => {
    vi.useFakeTimers();
    storeBack(0, 167);
    const flaky = { ...bucket }, { tries } = refuseFirstPuts(flaky);
    await throughRetries(refreshDays(END + 25 * MINUTE, { bucket: flaky }, 168));
    expect(tries).toEqual([DAYS_KEY, DAYS_KEY]);
    expect(await opened()).toEqual(expected(END, () => false));
  });
});

describe("bandsDays", () => {
  it("nothing stored, or nothing readable", async () => {
    for (const stored of [undefined, "{"]) {
      if (stored) held.set(DAYS_KEY, stored);
      const r = await ask(END);
      expect(r.status).toBe(503);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.headers.get("retry-after")).toBe("60");
      expect(await r.json()).toEqual({ why: "no figures of the last days yet", asOf: null });
    }
    expect(cached.size).toBe(0);
  });

  it("old: over 3 hours from the end of the last hour", async () => {
    store(END);
    await run();
    expect((await ask(END + 3 * HOUR_MS)).status).toBe(200);
    cached.clear();
    const r = await ask(END + 3 * HOUR_MS + 1);
    expect(r.status).toBe(503);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("retry-after")).toBe("60");
    expect(await r.json()).toEqual({ why: "the figures of the last days are out of date", asOf: END / 1000 });
    expect(cached.size).toBe(0);
  });

  it("the whole reply", async () => {
    store(END);
    await run();
    expect(await reply()).toEqual({
      v: 1, asOf: END / 1000, start: END / 1000 - 7 * 86_400,
      hours: [...Array<null>(167).fill(null), packHour(win(END, [[mark(END)[0]![0], { s: 5, r: 5, open: true }]]))],
      bands: [...NOW_BANDS], attribution: ATTRIBUTION,
    });
  });

  it("kept: one copy whatever the query, and the second call reads no bucket", async () => {
    store(END);
    await run();
    const first = await (await ask(END + 30 * MINUTE)).text();
    reads = [];
    const second = await ask(END + 30 * MINUTE, "?x=1");
    expect(second.status).toBe(200);
    expect(await second.text()).toBe(first);
    expect(reads).toEqual([]);
  });

  it.each([[25, 3600], [56, 1800], [84, 120], [120, 60]])("kept: %i minutes after the last hour, for %i s", async (minutes, age) => {
    store(END);
    await run();
    expect((await ask(END + minutes * MINUTE)).headers.get("cache-control")).toBe(`public, max-age=${age}`);
  });
});
