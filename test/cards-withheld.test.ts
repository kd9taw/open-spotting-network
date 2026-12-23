// How the daily run learns which cards are withheld (decision 170 (6)) without the owner's
// token: the Worker keeps the list in the bucket, which the run reads with its own key
// (train 3). Written at every removal and undo, and again each day in the cron's first quarter
// after 00:00Z, before the run. A callsign stays on it after its records are deleted (30 days
// on): the card stays withheld until the removal is undone. Every callsign here is made up.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));
// The bands cron is not what is tested here.
vi.mock("../src/bands-now", () => ({ bandsNow: async () => new Response(null, { status: 404 }), refreshBands: async () => ({}) }));

const { Outcomes } = await import("../src/outcomes");
const { default: worker } = await import("../src/index");
const { WITHHELD_KEY, keepCardsWithheld } = await import("../src/cards");
const { refuseFirstPuts, throughRetries } = await import("./r2-flaky");

const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const DAY = 86_400_000;
const T0 = 1_800_000_000_000 - (1_800_000_000_000 % DAY) + 3 * 3600_000; // 03:00Z on a day
const TOKEN = "owner-token";
let db: DatabaseSync, outcomes: InstanceType<typeof Outcomes>, env: Env, held: Map<string, string>;
/** When set, each put to the capture bucket waits on it first. */
let slowPut: ((key: string) => Promise<void>) | null = null;

function open() {
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const ctx = {
    storage: { sql, transactionSync: <T>(f: () => T) => f(), sync: async () => {}, getAlarm: async () => null, setAlarm: async () => {} },
    blockConcurrencyWhile: (f: () => Promise<void>) => f(),
  };
  return new Outcomes(ctx as never, env);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  db = new DatabaseSync(":memory:");
  held = new Map();
  slowPut = null;
  env = {
    OUTCOMES: { getByName: () => outcomes },
    ARCHIVE: {
      put: async (k: string, v: string) => {
        if (slowPut) await slowPut(k);
        held.set(k, v);
      },
      get: async () => null,
    },
    BRIDGE: { getByName: () => ({}) },
    // The cards' bucket: no frozen offsets, so the cron's provisional figures do nothing.
    CARDS: { get: async () => null, put: async () => {} },
    QUERY_TOKEN: TOKEN,
  } as unknown as Env;
  outcomes = open();
});
afterEach(() => vi.useRealTimers());

const removal = (method: string, call: string) =>
  worker.fetch(new Request("https://api.example/v0/removal", { method, headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ call }) }), env);
const list = () => {
  const v = held.get(WITHHELD_KEY);
  return v === undefined ? undefined : (JSON.parse(v) as { v: number; at: number; calls: string[] });
};
const removals = async () => (await worker.fetch(new Request("https://api.example/v0/removals", { headers: { authorization: `Bearer ${TOKEN}` } }), env)).json();
const cron = (at: number) => worker.scheduled({ scheduledTime: at, cron: "*/15 * * * *", noRetry() {} } as ScheduledController, env);

describe("train 3, promise 4 (the Worker's part): the withheld list reaches the bucket, not the owner's token", () => {
  it("a removal writes the list with the callsign as stored; an undo writes it without", async () => {
    expect((await removal("POST", " q1aa ")).status).toBe(200);
    expect(list()).toEqual({ v: 1, at: T0 / 1000, calls: ["Q1AA"] });
    await removal("POST", "Q2BB/P");
    expect(list()!.calls).toEqual(["Q1AA", "Q2BB/P"]);
    await removal("DELETE", "Q1AA");
    expect(list()!.calls).toEqual(["Q2BB/P"]);
  });

  it("a callsign stays on the list after its set-aside records are deleted, 30 days on", async () => {
    await removal("POST", "Q1AA");
    vi.setSystemTime(T0 + 31 * DAY);
    await outcomes.alarm();
    // The set-aside requests are gone; the callsign stays withheld, and listed as such.
    expect(outcomes.listSetAside()).toEqual([{ call: "Q1AA", at: [], withheld: T0, outcomes: 0, stations: 0, scores: 0 }]);
    expect(outcomes.cardsWithheld()).toEqual(["Q1AA"]);
    await removal("DELETE", "Q1AA");
    expect(outcomes.cardsWithheld()).toEqual([]);
  });

  it("removals made before this list existed are on it, withheld from their first request", async () => {
    db = new DatabaseSync(":memory:");
    db.prepare("CREATE TABLE set_aside (call TEXT, at INTEGER, PRIMARY KEY (call, at))").all();
    db.prepare("INSERT INTO set_aside VALUES ('Q3CC', ?), ('Q3CC', ?)").all(T0 - DAY, T0 - 2 * DAY);
    outcomes = open();
    expect(outcomes.cardsWithheld()).toEqual(["Q3CC"]);
    expect(await removals()).toEqual([{ call: "Q3CC", at: [T0 - 2 * DAY, T0 - DAY], withheld: T0 - 2 * DAY, outcomes: 0, stations: 0, scores: 0 }]);
  });

  it("the owner's call (2026-12-13): GET /v0/removals shows every withheld callsign with when it was withheld, those past 30 days included, until undone", async () => {
    await removal("POST", "Q1AA");
    vi.setSystemTime(T0 + 10 * DAY);
    await removal("POST", "Q1AA");
    await removal("POST", "Q2BB");
    expect(await removals()).toEqual([
      { call: "Q1AA", at: [T0, T0 + 10 * DAY], withheld: T0, outcomes: 0, stations: 0, scores: 0 },
      { call: "Q2BB", at: [T0 + 10 * DAY], withheld: T0 + 10 * DAY, outcomes: 0, stations: 0, scores: 0 },
    ]);
    // Past 30 days the set-aside records and their requests are deleted; the card stays withheld, and listed.
    vi.setSystemTime(T0 + 41 * DAY);
    await outcomes.alarm();
    expect(await removals()).toEqual([
      { call: "Q1AA", at: [], withheld: T0, outcomes: 0, stations: 0, scores: 0 },
      { call: "Q2BB", at: [], withheld: T0 + 10 * DAY, outcomes: 0, stations: 0, scores: 0 },
    ]);
    await removal("DELETE", "Q1AA");
    expect(await removals()).toEqual([{ call: "Q2BB", at: [], withheld: T0 + 10 * DAY, outcomes: 0, stations: 0, scores: 0 }]);
  });

  it("two removals at once land in order: the list written last holds both", async () => {
    // The first write is held up until the second has been written.
    let release!: () => void;
    const first = new Promise<void>((r) => (release = r));
    let n = 0;
    slowPut = async () => {
      if (++n === 1) await first;
    };
    const a = removal("POST", "Q1AA");
    await new Promise((r) => setTimeout(r, 0));
    const b = removal("POST", "Q2BB");
    await new Promise((r) => setTimeout(r, 10));
    release();
    expect((await a).status).toBe(200);
    expect((await b).status).toBe(200);
    expect(list()!.calls).toEqual(["Q1AA", "Q2BB"]);
  });

  it("the cron's first quarter after 00:00Z writes the list, before the daily run reads it; the other quarters do not", async () => {
    outcomes.setAside("Q1AA");
    const midnight = T0 - (T0 % DAY) + DAY;
    await cron(midnight - 15 * 60_000);
    expect(list()).toBeUndefined();
    await cron(midnight + 1000);
    expect(list()).toEqual({ v: 1, at: (midnight + 1000) / 1000, calls: ["Q1AA"] });
    held.clear();
    await cron(midnight + 15 * 60_000);
    expect(list()).toBeUndefined();
  });

  it("the list is not served: no route reads it back", async () => {
    await removal("POST", "Q1AA");
    for (const path of ["/v0/removals/v1/cards-withheld.json", `/${WITHHELD_KEY}`, "/v0/cards/withheld"]) {
      const r = await worker.fetch(new Request(`https://api.example${path}`), env);
      expect(await r.text(), path).not.toContain("Q1AA");
    }
  });
});

describe("R2's internal error (10001)", () => {
  it("once: the list is put again a second later and kept", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    const lists = new Map<string, string>();
    const bucket = { put: async (key: string, value: string) => void lists.set(key, value) };
    const { tries } = refuseFirstPuts(bucket);
    await throughRetries(keepCardsWithheld(bucket, ["Q1AA"], T0));
    expect(tries).toEqual([WITHHELD_KEY, WITHHELD_KEY]);
    expect(JSON.parse(lists.get(WITHHELD_KEY)!)).toEqual({ v: 1, at: T0 / 1000, calls: ["Q1AA"] });
  });
});
