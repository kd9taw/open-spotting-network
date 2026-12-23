// The count at each midnight a score version may be read, in the hash chain (amends decisions 118
// and 151): the server writes what it counted at every midnight from the 14th after the start, the
// read is at the first that meets the size, and no removal (decision 75) or undo since moves it.
// Made end to end: score requests and call records through the intake, the hourly alarm, removals
// and undos through the owner's routes, the public chain, the owner's export, tools/verify-read.mjs
// and tools/grade-version.mjs. A size of 12 calls from 6 operators; made-up callsigns only.

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import outcomeReplySchema from "../schema/v0/outcome-reply.schema.json";
import { valid } from "./json-schema";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Outcomes } = await import("../src/outcomes");
const { default: worker } = await import("../src/index");
const { canonicalJson, hourName, sha256 } = await import("../src/fingerprints");
const { countCalls } = await import("../src/gate0");
const { CURVES } = await import("../src/score-curves");
// @ts-expect-error: a plain Node script, without types.
const { verifyRead, publishable } = await import("../tools/verify-read.mjs");
// @ts-expect-error: a plain Node script, without types.
const { changesSaid, countsSaid } = await import("../tools/midnight-lines.mjs");
// @ts-expect-error: a plain Node script, without types.
const { gradeVersion } = await import("../tools/grade-version.mjs");

const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const S1 = Date.UTC(2027, 0, 23); // version 1's start
const M14 = S1 + 14 * DAY, M15 = M14 + DAY, M16 = M15 + DAY;
const SIZE = { calls: 12, operators: 6, days: 14 };
const TOKEN = "owner-token";
const PARAMS = {
  cut: "2027-01-14T00:00:00Z",
  contact: { own: [0.2, 0.9], area: [-0.1, 0.8], snr: { own: [0.3, 0.9, 0.5], area: [0, 0.8, 0.4] } },
  hearsYou: { own: { weights: [0.6, 0.7, 0.2, 0.5], table: CURVES.own.table }, area: { weights: [0.1, 0.9, 0.3], table: CURVES.area.table } },
  baseline: { rate: 0.5, snr: { a: 0, b: 0, none: 0.5 } },
};
let db: DatabaseSync;
let outcomes: InstanceType<typeof Outcomes>;
let env: Env;

const at = (ms: number) => vi.setSystemTime(ms);
const call = (path: string, init: { method?: string; body?: unknown } = {}, ip = "203.0.113.7") =>
  worker.fetch(
    new Request(`https://api.example${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "cf-connecting-ip": ip },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }),
    env,
  );
const announce = async (version: number, start: number, params: object = PARAMS) =>
  (await call("/v0/versions", { body: { version, start: hourName(start), hash: await sha256(canonicalJson(params)), params } })).status;

/** A fresh object, version 1 announced at S1 - 8 days unless not wanted, the chain begun two hours before the start. */
async function fresh(announced = true) {
  db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const transactionSync = <R>(f: () => R): R => {
    db.prepare("BEGIN").all();
    try {
      const r = f();
      db.prepare("COMMIT").all();
      return r;
    } catch (e) {
      db.prepare("ROLLBACK").all();
      throw e;
    }
  };
  let alarmAt = Infinity;
  const ctx = {
    storage: { sql, transactionSync, sync: async () => {}, getAlarm: async () => null, setAlarm: async (t: number) => void (alarmAt = t) },
    blockConcurrencyWhile: <R>(f: () => Promise<R>) => f(),
  };
  outcomes = new Outcomes(ctx as never, { CONTACT_CURVE: "", ARCHIVE: { put: async () => {} } } as never);
  // An hourly alarm with the steps after it, of a midnight's count and of the figures, all at its time.
  const alarm = outcomes.alarm.bind(outcomes);
  outcomes.alarm = async () => {
    do {
      alarmAt = Infinity;
      await alarm();
    } while (alarmAt <= Date.now() + 1000 && !spread);
    if (alarmAt <= Date.now() + 1000) queue.push({ at: alarmAt, run: () => outcomes.alarm() });
  };
  (outcomes as unknown as { readSize: object }).readSize = { calls: SIZE.calls, operators: SIZE.operators };
  env = {
    OUTCOMES: { getByName: () => outcomes },
    BRIDGE: { getByName: () => ({ hearsYou: async (q: { targets: string[] }) => q.targets.map((_, i) => ({ h: 0.3 + 0.1 * i, basis: "own", x: [0, 0, 0] })), stats: async () => ({ asOf: 0 }) }) },
    HEARD: { getByName: () => ({ setHistoryAside: async () => 0, undoHistoryAside: async () => 0, setLiveAside: async () => 0, undoLiveAside: async () => 0 }) },
    QUERY_TOKEN: TOKEN,
    CONTACT_CURVE: "",
  } as unknown as Env;
  (globalThis as { caches?: unknown }).caches = { default: { match: async () => undefined, put: async () => {} } };
  at(S1 - 8 * DAY + HOUR);
  if (announced) expect(await announce(1, S1)).toBe(201);
  at(S1 - HOUR + MIN);
  await outcomes.alarm();
}
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await fresh();
});
afterEach(() => vi.useRealTimers());

/** Each operator sends from an address of its own, so no hourly limit is met. */
const ipOf = (op: string) => `198.51.100.${[...op].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 251, 7)}`;
const record = (op: string, dx = "Q1DX", x: object = {}) => ({
  v: 1, kind: "call", call: op, app: "osn-companion/0.2.3", t: Math.floor(Date.now() / 1000), band: "20m", mode: "FT8",
  me: "EN52", dx, snr: -14, snrAge: 30, ntx: 4, init: "me", p: null, shown: false, ok: true, logged: true, ...x,
});
type Rec = ReturnType<typeof record>;
async function score(op: string, dx = "Q1DX") {
  expect((await call("/v0/score", { body: { v: 1, call: op, grid: "EN52", band: "20m", mode: "FT8", targets: [dx], keep: true } }, ipOf(op))).status).toBe(200);
}
const send = async (r: Rec) => expect((await outcomes.addOutcomes([r], ipOf(r.call))).refused.map((x) => x.why).join()).toBe("");
/** The same through the real route, as a client sends it. */
const post = (records: Rec[], ip = ipOf(records[0]!.call)) => call("/v0/outcome", { body: { records } }, ip);
const remove = async (op: string) => expect((await call("/v0/removal", { body: { call: op } })).status).toBe(200);
const undo = async (op: string) => (await call("/v0/removal", { method: "DELETE", body: { call: op } })).status;

async function all<X extends { id: number }>(path: string): Promise<X[]> {
  const list: X[] = [];
  for (;;) {
    const page = (await (await call(`${path}?after=${list.at(-1)?.id ?? 0}`)).json()) as X[];
    if (page.length === 0) return list;
    list.push(...page);
  }
}
async function publicChain() {
  const hours: { hour: string; commitment: string; hash: string }[] = [];
  for (let after = ""; ; after = hours.at(-1)!.hour) {
    const page = (await (await call(`/v0/fingerprints${after ? `?after=${after}` : ""}`)).json()) as { hours: typeof hours; more: boolean };
    hours.push(...page.hours);
    if (!page.more) return hours;
  }
}
type Line = { calls: number | null; midnight: string; operators: number | null; version: number };
/** Every count line, in the order written, with the hour it is committed in (null: not yet). */
const countLines = () =>
  (db.prepare("SELECT hour, line FROM chain_lines WHERE line LIKE '%midnight%' ORDER BY id").all() as { hour: number | null; line: string }[])
    .map((l) => ({ ...(JSON.parse(l.line) as Line), hour: l.hour === null ? null : hourName(l.hour) }));
const listed = async () => (await (await call("/v0/versions")).json()) as { versions: { read: string | null; undecided: string | null; withdrawn: string | null }[] };
const readAt = async (v = 1) => (await listed()).versions[v - 1]!.read;
const readRoute = (version = 1) => call("/v0/versions/read", { body: { version } });

type Event = { at: number; run: () => unknown; /** After the alarm of the same time, not before it. */ after?: boolean };
/** Events in time order, with an alarm a minute past every hour but those `skip` misses; and one a day, which catches its 24 hours up, before day 13. */
let queue: Event[] = [];
let skip: (t: number) => boolean = () => false;
/** While on, each step has its own time, a second after the one before, with the events due between them. */
let spread = false;
beforeEach(() => {
  queue = [];
  skip = () => false;
  spread = false;
});
async function until(end: number) {
  const run = async (due: (e: Event) => boolean) => {
    for (let e; (e = queue.filter(due).sort((a, b) => a.at - b.at)[0]); ) {
      queue.splice(queue.indexOf(e), 1);
      at(Math.max(e.at, Date.now()));
      await e.run();
    }
  };
  queue.sort((a, b) => a.at - b.at);
  for (let t = Math.floor((Date.now() - MIN) / HOUR) * HOUR + HOUR + MIN; t <= end; t += HOUR) {
    await run((e) => e.at < t || (e.at === t && !e.after));
    at(t);
    if (!skip(t) && ((t >= S1 + 13 * DAY && t < S1 + 20 * DAY) || t % DAY === 23 * HOUR + MIN)) await outcomes.alarm();
    await run((e) => e.at === t);
  }
  await run((e) => e.at <= end);
  at(end);
}
const calls = (op: string, n: number, from: number, step = 7 * MIN): Event[] =>
  Array.from({ length: n }, (_, i) => ({ at: from + i * step, run: async () => { await score(op); await send(record(op)); } }));
const removed = (op: string, ms: number, after = false): Event => ({ at: ms, after, run: () => remove(op) });
const undone = (op: string, ms: number, after = false): Event => ({ at: ms, after, run: async () => expect(await undo(op)).toBe(200) });

/** 12 calls from 6 operators by the 14th midnight, Q0FF's two on the day before it: the size, and not without any one of them. */
const BASE = () => [
  ...["Q0AA", "Q0BB", "Q0CC", "Q0DD", "Q0EE"].flatMap((op, i) => calls(op, 2, S1 + (5 + 24 * i) * HOUR)),
  ...calls("Q0FF", 2, M14 - 14 * HOUR),
];
/** Two more operators, after the 14th midnight and after the 15th. */
const MORE = () => [...calls("Q1DD", 2, M14 + 5 * HOUR), ...calls("Q1EE", 2, M15 + 5 * HOUR)];

/** Pulls the read and the export, once the hour's alarm has run, checks the read as published and grades it. Throws where either refuses. */
async function graded(change: (read: { graded: { lines: string[] }[] }) => void = () => {}) {
  if (Date.now() % HOUR <= MIN) await until(Date.now() + 2 * MIN);
  const r = await readRoute();
  if (r.status !== 200) throw new Error(((await r.json()) as { why: string }).why);
  const read = (await r.json()) as { graded: { lines: string[] }[]; after: { lines: string[] }[] };
  change(read);
  const checked = await verifyRead(publishable(read), await publicChain(), SIZE);
  const g = await gradeVersion(read, {
    doc: PARAMS, versions: await listed(), outcomes: await all("/v0/outcomes"), notes: await all("/v0/scores"), resamples: 5, workers: 0, size: SIZE,
  });
  return { read, checked, g };
}
/** Plays the events and pulls at `pullAt`: the midnight read, and what the check and the grader say. */
async function play(events: Event[], pullAt: number) {
  queue.push(...events);
  await until(pullAt);
  const said = await graded().then(() => "ok", (e: Error) => `refused: ${e.message}`);
  return [await readAt(), said];
}
const T = 60_000;

describe("the design's sequences on an honest server: the read's midnight, and its verdict stands", { timeout: T }, () => {
  const cases: [name: string, events: () => Event[], pullAt: number, read: number, skip?: (t: number) => boolean][] = [
    ["0 no removal", () => BASE(), M14 + 3 * HOUR, M14],
    ["1 (a) removed before the midnight, undone after: read a day late", () => [...BASE(), ...MORE(), removed("Q0FF", M14 - 90 * MIN), undone("Q0FF", M14 + 7 * HOUR)], M15 + 3 * HOUR, M15],
    ["2 (b) met exactly, removed an hour later, pulled after", () => [...BASE(), removed("Q0FF", M14 + HOUR)], M14 + 4 * HOUR, M14],
    ["3 removed after the midnight and undone before the pull", () => [...BASE(), removed("Q0FF", M14 + 20 * MIN), undone("Q0FF", M14 + 150 * MIN)], M14 + 6 * HOUR, M14],
    ["3b the same within the hour, so the lines cancel", () => [...BASE(), removed("Q0FF", M14 + 20 * MIN), undone("Q0FF", M14 + 40 * MIN)], M14 + 6 * HOUR, M14],
    ["4 two operators: one removed before and undone after, one removed after the read", () => [...BASE(), ...MORE(), removed("Q0FF", M14 - 90 * MIN), undone("Q0FF", M14 + 7 * HOUR), removed("Q1DD", M15 + 30 * MIN)], M15 + 5 * HOUR, M15],
    ["4b two operators removed after the read, one undone before the pull", () => [...BASE(), removed("Q0FF", M14 + 30 * MIN), removed("Q0BB", M14 + 50 * MIN), undone("Q0BB", M14 + 8 * HOUR)], M14 + 11 * HOUR, M14],
    ["5 removed in the minute before the midnight, undone later", () => [...BASE(), ...MORE(), removed("Q0FF", M14 - MIN), undone("Q0FF", M14 + 7 * HOUR)], M15 + 3 * HOUR, M15],
    // The design's server left this one out, and read a day later; counted as at the midnight, it was in.
    ["5b removed at 00:00, before the 00:01 alarm, never undone", () => [...BASE(), ...MORE(), removed("Q0FF", M14)], M14 + 3 * HOUR, M14],
    ["5c removed at 00:01 just after the alarm, never undone", () => [...BASE(), removed("Q0FF", M14 + MIN, true)], M14 + 4 * HOUR, M14],
    ["6 a new operator, first calls 23:10, removed 23:40, undone 00:20: no line is left", () => [...BASE().slice(0, 10), ...calls("Q0FF", 2, M14 - 50 * MIN, 3 * MIN), ...MORE(), removed("Q0FF", M14 - 20 * MIN), undone("Q0FF", M14 + 20 * MIN)], M15 + 3 * HOUR, M15],
    ["7 removed after the read, pulled 40 days later, the records deleted", () => [...BASE(), removed("Q0FF", M14 + HOUR)], M14 + 40 * DAY + 23 * HOUR + 2 * MIN, M14],
    ["8 no alarm for 30 hours over the midnight, a removal before it, its undo after", () => [...BASE(), ...MORE(), removed("Q0FF", M14 - 5 * HOUR), undone("Q0FF", M14 + 21 * HOUR)], M15 + 3 * HOUR, M15, (t) => t > M14 - 10 * HOUR && t < M14 + 20 * HOUR],
    ["8b no alarm for 30 hours, a removal after the midnight, never undone", () => [...BASE(), ...MORE(), removed("Q0FF", M14 + 200 * MIN)], M15 + 3 * HOUR, M14, (t) => t > M14 - 10 * HOUR && t < M14 + 20 * HOUR],
    ["9 removed twice and undone, around the midnight", () => [...BASE(), ...MORE(), removed("Q0FF", M14 - 500 * MIN), undone("Q0FF", M14 - 400 * MIN), removed("Q0FF", M14 - 30 * MIN), undone("Q0FF", M14 + 90 * MIN)], M15 + 3 * HOUR, M15],
  ];
  for (const [name, events, pullAt, read, missed] of cases) {
    it(name, async () => {
      skip = missed ?? skip;
      expect(await play(events(), pullAt)).toEqual([hourName(read), "ok"]);
      // One line a midnight, from the 14th to the read.
      expect(countLines().map((l) => l.midnight)).toEqual(Array.from({ length: (read - M14) / DAY + 1 }, (_, i) => hourName(M14 + i * DAY)));
    });
  }

  it("5d removed between the chain's step and the look of one alarm, and undone within the hour", async () => {
    queue.push(...BASE(), ...MORE(), undone("Q0FF", M14 + 20 * MIN));
    await until(M14 - 2 * MIN);
    const o = outcomes as unknown as { chainHours: () => Promise<void> }, step = o.chainHours.bind(outcomes);
    o.chainHours = async () => {
      await step();
      if (Date.now() === M14 + MIN) await remove("Q0FF");
    };
    expect(await play([], M14 + 3 * HOUR)).toEqual([hourName(M14), "ok"]);
  });

  it("6, the same line with calls three hours older, is refused: a removal of those would have left its lines", async () => {
    queue.push(...BASE().slice(0, 10), ...calls("Q0FF", 2, M14 - 4 * HOUR, 3 * MIN), ...MORE());
    await until(M14 + 30 * MIN);
    falsify(M14, { calls: 10, operators: 5 });
    expect((await play([], M15 + 3 * HOUR))[1]).toMatch(/cannot be right/);
  });
});

/** The count line of midnight `m`, not yet committed, rewritten, and the version's read as a server believing it would have it. */
function falsify(m: number, x: Partial<Line>) {
  const l = db.prepare("SELECT id, line FROM chain_lines WHERE hour IS NULL AND line LIKE ?").get(`%${hourName(m)}%`) as { id: number; line: string };
  const line = { ...(JSON.parse(l.line) as Line), ...x };
  db.prepare("UPDATE chain_lines SET line = ? WHERE id = ?").all(canonicalJson(line), l.id);
  const met = line.calls !== null && line.operators !== null && line.calls >= SIZE.calls && line.operators >= SIZE.operators;
  db.prepare("UPDATE score_versions SET read = ?").all(met ? m : null);
}

describe("the design's cheats are refused", { timeout: T }, () => {
  it("10 a removal after the result, and the stored read moved a day on", async () => {
    queue.push(...BASE(), ...MORE(), removed("Q0FF", M14 + 5 * HOUR));
    await until(M15 + 2 * HOUR);
    db.prepare("UPDATE score_versions SET read = ?").all(M15);
    expect((await play([], M15 + 5 * HOUR))[1]).toMatch(/no count line for the midnight 2027-02-07/);
    // With a line for that midnight too, the first still says the size was met.
    db.prepare("INSERT INTO chain_lines (hour, line) VALUES (NULL, ?)").all(canonicalJson({ version: 1, midnight: hourName(M15), calls: 12, operators: 6 }));
    expect((await play([], M15 + 8 * HOUR))[1]).toMatch(/already met at the midnight 2027-02-06/);
  });

  it("11 the stored read moved a day on, with no removal", async () => {
    queue.push(...BASE(), ...MORE());
    await until(M15 + 2 * HOUR);
    db.prepare("UPDATE score_versions SET read = ?").all(M15);
    expect((await play([], M15 + 5 * HOUR))[1]).toMatch(/no count line/);
  });

  it("12 a false \"not met\" line, and the read a day later", async () => {
    queue.push(...BASE(), ...MORE());
    await until(M14 + 30 * MIN);
    falsify(M14, { calls: null, operators: null });
    expect(await play([], M15 + 3 * HOUR)).toEqual([hourName(M15), expect.stringMatching(/count line for the midnight 2027-02-06.*cannot be right/)]);
  });

  it("a line hiding both counts where five operators are certain", async () => {
    queue.push(...BASE().slice(0, 10), ...MORE());
    await until(M14 + 30 * MIN);
    falsify(M14, { calls: null, operators: null });
    expect(await play([], M15 + 3 * HOUR)).toEqual([hourName(M15), expect.stringMatching(/count line for the midnight 2027-02-06T00:00:00Z, fewer than 5 operators were counted, so the count of their calls is not shown, cannot be right: by the export, 10 to 10 calls from 5 to 5 operators$/)]);
  });

  it("a false \"met\" line, for a read a day early", async () => {
    queue.push(...BASE().slice(0, 10), ...MORE());
    await until(M14 + 30 * MIN);
    falsify(M14, { calls: 12, operators: 6 });
    expect(await play([], M14 + 3 * HOUR)).toEqual([hourName(M14), expect.stringMatching(/cannot be right/)]);
  });
});

/** The remark on a line below the size: the most the figures can give, and how many of the `gone` removed rows the chain has well before the midnight. */
const below = (most: number, operators: number, gone = 0, before = 0) => new RegExp(`\\n    below the size, but this check cannot rule out that it was met: the (scored calls shown|export)${
  gone ? ` with the ${gone} removed row\\(s\\), each taken as one more call from one more operator,` : ""} can give at most ${most} calls from ${operators} operators\\. That is a limit: it does not say what counted${
  gone ? `\\. The chain has the last removal of ${before} of the removed rows in an hour that began more than two hours before the midnight` : ""}\\n`);

describe("the review's cheats: a false line is refused, or what it rests on is printed", { timeout: T }, () => {
  /** "Not met" written at a midnight that Q0FF's calls made met. */
  const falseShort = async (...events: Event[]) => {
    queue.push(...BASE().slice(0, 10), ...calls("Q0FF", 2, S1 + 30 * HOUR), ...MORE(), ...events);
    await until(M14 + 30 * MIN);
    falsify(M14, { calls: 10, operators: 5 });
    return play([], M15 + 3 * HOUR);
  };

  it("an operator removed and undone on day 3 excuses no line eleven days later", async () => {
    expect((await falseShort(removed("Q0FF", S1 + 3 * DAY), undone("Q0FF", S1 + 4 * DAY + 5 * HOUR)))[1]).toMatch(/2027-02-06.*cannot be right/);
  });

  it("nor does one removed at 00:20, after the midnight, and undone at 01:30", async () => {
    expect((await falseShort(removed("Q0FF", M14 + 20 * MIN), undone("Q0FF", M14 + 90 * MIN)))[1]).toMatch(/2027-02-06.*cannot be right/);
  });

  it("an early stop resting on rows removed long before is printed, not refused", async () => {
    queue.push(...BASE().slice(0, 6), ...calls("Q1EE", 10, S1 + 40 * HOUR), removed("Q1EE", S1 + 4 * DAY));
    await until(M14 + 30 * MIN);
    falsify(M14, { calls: 12, operators: 6 });
    await until(M14 + 3 * HOUR);
    const { checked, g } = await graded();
    expect(checked.counts).toMatchObject([{ calls: 12, operators: 6, shown: { calls: 6, operators: 3 }, gone: 10, goneBefore: 10 }]);
    for (const counts of [checked.counts, g.midnights]) {
      expect(countsSaid(counts, SIZE).join("\n")).toMatch(/12 calls from 6 operators; .*6 from 3; removed rows 10.*\n    meets the size, but this check cannot rule out that it was not met: without the 10 removed row\(s\), .* can give (at most|as few as) 6 calls from 3 operators\. .* The chain has the last removal of 10 of the removed rows in an hour that began more than two hours before the midnight\n/);
    }
  });

  it("a false \"not met\" hidden by a removal since, never undone, is printed as one that could have been met", async () => {
    expect((await falseShort(removed("Q0FF", M14 + 20 * MIN)))[1]).toBe("ok");
    const { checked, g } = await graded();
    for (const counts of [checked.counts, g.midnights]) {
      expect(countsSaid(counts, SIZE).join("\n")).toMatch(below(12, 7, 2, 0));
    }
  });

  it("a look held back six hours, with a removal meanwhile, is listed as late", async () => {
    const o = outcomes as unknown as { checkReads: (next: number) => Promise<boolean> }, look = o.checkReads;
    queue.push(...BASE(), ...MORE(), { at: M14 - MIN, run: () => { o.checkReads = async () => false; } }, removed("Q0FF", M14 + 4 * HOUR),
      { at: M14 + 6 * HOUR + 2 * MIN, run: async () => { o.checkReads = look; await look.call(outcomes, M14 + 7 * HOUR); falsify(M14, { calls: 10, operators: 5 }); } }, undone("Q0FF", M14 + 8 * HOUR));
    await until(M15 + 3 * HOUR);
    const { checked, g } = await graded();
    for (const counts of [checked.counts, g.midnights]) {
      expect(counts.map((l: { late: number }) => l.late)).toEqual([6, 0]);
      expect(countsSaid(counts).join("\n")).toMatch(/in the hour before its midnight\): 1\n  2027-02-06T00:00:00Z: 6 hour\(s\) late, in hour 2027-02-06T05:00:00Z/);
    }
    // And the grader's own count shows which operators it allowed for.
    expect(countsSaid(g.midnights).join("\n")).toMatch(/10 calls from 5 operators; .*by the export 10 to 12 from 5 to 6/);
  });
});

describe("the second review's false lines: each is said in words", { timeout: T }, () => {
  /** What the check of the published read says, and what the verdict says. */
  const said = async () => {
    const { read, checked, g } = await graded();
    return { check: countsSaid(checked.counts, SIZE).join("\n"), verdict: countsSaid(g.midnights, SIZE).join("\n"), changes: changesSaid(read).join("\n") };
  };
  it("A: a sixth operator first calling at 23:10 left out, the read a day later", async () => {
    queue.push(...BASE().slice(0, 10), ...calls("Q0FF", 2, M14 - 50 * MIN, 3 * MIN), ...MORE());
    await until(M14 + 30 * MIN);
    expect(countLines()).toMatchObject([{ calls: 12, operators: 6 }]);
    falsify(M14, { calls: 10, operators: 5 });
    await until(M15 + 3 * HOUR);
    const { check, verdict, changes } = await said();
    expect(check).toMatch(below(12, 6));
    expect(verdict).toMatch(below(12, 6));
    expect(changes).toMatch(/: none$/);
  });

  it("B: an operator removed at 00:00:30, left out, and put back after the read three days later", async () => {
    queue.push(...BASE(), ...calls("Q1DD", 2, M16 + 5 * HOUR), removed("Q0FF", M14 + 30_000), undone("Q0FF", M16 + DAY + 4 * HOUR));
    await until(M14 + 30 * MIN);
    expect(countLines()).toMatchObject([{ calls: 12, operators: 6 }]);
    falsify(M14, { calls: 10, operators: 5 });
    await until(M16 + DAY + 9 * HOUR);
    expect(await readAt()).toBe(hourName(M16 + DAY));
    const { check, verdict, changes } = await said();
    expect(check).toMatch(below(12, 6));
    expect(verdict).toMatch(below(12, 6));
    // Removed at 00:00:30, and listed under 22:00 the day before: the heading says what an hour means.
    expect(changes).toMatch(/An hour here is a place in the chain, not the time of the act/);
    expect(changes.split("\n").slice(1)).toEqual([
      `  ${hourName(M14 - 2 * HOUR)}: 2 row(s) removed, 0 put back`,
      `  ${hourName(M16 + DAY + 2 * HOUR)}: 0 row(s) removed, 2 put back`,
    ]);
  });

  it("C: a new operator's call with two results counted, the read early", async () => {
    let r: Rec;
    queue.push(...BASE().slice(0, 10), ...calls("Q0FF", 1, M14 - 50 * MIN), ...MORE(),
      { at: M14 - 40 * MIN, run: async () => { await score("Q0FF"); await send((r = record("Q0FF", "Q1DX", { logged: false }))); await send({ ...r, ok: false }); } });
    await until(M14 + 30 * MIN);
    expect(countLines()).toMatchObject([{ calls: 11, operators: 6 }]);
    falsify(M14, { calls: 12, operators: 6 });
    await until(M14 + 3 * HOUR);
    const { check, verdict } = await said();
    expect(verdict).toMatch(/12 calls from 6 operators; .*; the grader's own count 11 from 6\n    meets the size, but this check cannot rule out that it was not met: the export can give as few as 10 calls from 5 operators\. That is a limit: it does not say what counted\n/);
    // The read alone cannot tell two records of one call from two calls: it says so.
    expect(check).toMatch(/^the count .*two records of one call.*\n.*\n.*scored calls shown 13 from 6/);
  });

  it("a sixth operator whose calls never count: the check says so, and the verdict has no remark", async () => {
    for (const x of [{ init: "cq" }, { app: "osn-companion/0.2.1" }]) {
      await fresh();
      queue = [...BASE().slice(0, 10), ...MORE(), ...[0, 1].map((i) => ({ at: M14 - 14 * HOUR + i * 7 * MIN, run: async () => { await score("Q0FF"); await send(record("Q0FF", "Q1DX", x)); } }))];
      await until(M15 + 3 * HOUR);
      expect(countLines()).toMatchObject([{ calls: 10, operators: 5 }, { calls: 12, operators: 6 }]);
      const { check, verdict } = await said();
      // The published row holds neither who called first nor the program.
      expect(check).toMatch(/^the count .*calls that never count, .*the read alone cannot tell them apart:\n.*\n.*scored calls shown 12 from 6; removed rows 0\n/);
      expect(check).toMatch(below(12, 6));
      expect(verdict).not.toMatch(/\n    /);
    }
  });

  it("an operator removed on day 3, and one removed after the read's midnight", async () => {
    queue.push(...BASE(), ...MORE(), removed("Q0AA", S1 + 3 * DAY), removed("Q1DD", M15 + 20 * MIN));
    await until(M15 + 3 * HOUR);
    expect(countLines()).toMatchObject([{ calls: 10, operators: 5 }, { calls: 12, operators: 6 }]);
    const { check, verdict } = await said();
    for (const text of [check, verdict]) {
      expect(text).toMatch(below(12, 7, 2, 2));
      expect(text).toMatch(/\n    meets the size, but this check cannot rule out that it was not met: without the 4 removed row\(s\), .* 10 calls from 5 operators\. .* The chain has the last removal of 2 of the removed rows /);
    }
  });

  it("the 23:01 alarm missed and an operator removed at 00:00:30, which stands in hour 21:00", async () => {
    skip = (t) => t === M14 - HOUR + MIN;
    queue.push(...BASE(), ...MORE(), removed("Q0FF", M14 + 30_000));
    await until(M14 + 30 * MIN);
    expect(countLines()).toMatchObject([{ calls: 12, operators: 6 }]);
    falsify(M14, { calls: 10, operators: 5 });
    await until(M15 + 3 * HOUR);
    const { check, verdict, changes } = await said();
    expect(changes).toContain(`  ${hourName(M14 - 3 * HOUR)}: 2 row(s) removed`);
    for (const text of [check, verdict]) expect(text).toMatch(below(12, 7, 2, 2));
  });

  it("two removed rows of one operator: the remark is a limit, and names no cause", async () => {
    queue.push(...BASE().slice(0, 8), ...calls("Q0EE", 2, M14 - 40 * HOUR), ...calls("Q0AA", 2, M14 - 30 * HOUR), ...MORE(), ...calls("Q1FF", 2, M14 + 7 * HOUR), removed("Q0EE", M14 + 20 * MIN));
    await until(M15 + 3 * HOUR);
    expect(countLines()).toMatchObject([{ calls: 12, operators: 5 }, { calls: 14, operators: 6 }]);
    const { check, verdict } = await said();
    for (const text of [check, verdict]) {
      expect(text).toMatch(/12 calls from 5 operators; scored calls shown 10 from 4; removed rows 2/);
      expect(text).toMatch(below(12, 6, 2, 0));
      expect(text).not.toMatch(/honest|because/);
      // Said once, under the heading, and not of a count above what the read can give.
      expect(text.match(/\n  a remark that this check "cannot rule out" something can come after removals, and is not by itself a sign of a fault\n/g)).toHaveLength(1);
    }
  });

  it("an honest read with nothing to remark has no remark", async () => {
    queue.push(...BASE().slice(0, 10), ...MORE());
    await until(M15 + 3 * HOUR);
    const { check, verdict, changes } = await said();
    for (const text of [check, verdict]) {
      expect(text).toMatch(/10 calls from 5 operators.*\n.*12 calls from 6 operators/);
      expect(text).not.toMatch(/\n    /);
    }
    expect(changes).toMatch(/: none$/);
  });
});

describe("a call held twice with two results, one record sent again after the midnight", { timeout: T }, () => {
  // Both stood at the midnight, so neither counted (decision 43); sent again after a removal, one
  // has left that midnight, and in the export the other counts for it alone.
  for (const [name, off, back] of [["over some hours", 70 * MIN, 5 * HOUR], ["within an hour, so that the other's lines cancel", 65 * MIN, 69 * MIN]] as const) {
    it(name, async () => {
      let r: Rec;
      queue.push(...BASE().slice(0, 10), ...MORE(),
        { at: M14 - 14 * HOUR, run: async () => { await score("Q0FF"); await send((r = record("Q0FF", "Q1DX", { logged: false }))); await send({ ...r, ok: false }); } },
        removed("Q0FF", M14 + off), { at: M14 + off + MIN, run: async () => expect((await post([r])).status).toBe(200) }, undone("Q0FF", M14 + back));
      await until(M14 + 5 * MIN);
      expect(countLines()).toMatchObject([{ calls: 10, operators: 5 }]);
      expect((await play([], M15 + 3 * HOUR))[1]).toBe("ok");
    });
  }
});

describe("a record sent again while a midnight waits for its count is held back", { timeout: T }, () => {
  const M17 = M16 + DAY;
  const heldOf = (op: string) => (db.prepare("SELECT at, record FROM outcome_rows WHERE record ->> 'call' = ? ORDER BY id").all(op) as { at: number; record: string }[]);
  /** The same six, Q0EE's calls recent enough to be sent again too: a record is refused after seven days. */
  const RECENT = () => [...BASE().filter((e) => Math.floor((e.at - S1) / DAY) !== 4), ...calls("Q0EE", 2, M14 - 40 * HOUR)];
  const again = (op: string, ms: number, status: number): Event => ({ at: ms, run: async () => expect((await post(heldOf(op).map((r) => JSON.parse(r.record) as Rec))).status).toBe(status) });

  it("alarm on time: removed ten seconds after the midnight, sent again before the look", async () => {
    queue.push(...BASE(), ...MORE(), removed("Q0FF", M14 + 10_000), again("Q0FF", M14 + 20_000, 503), again("Q0FF", M14 + HOUR + 2 * MIN, 200));
    expect(await play([], M15 + 3 * HOUR)).toEqual([hourName(M14), "ok"]);
    expect(countLines()).toMatchObject([{ calls: 12, operators: 6 }]);
  });

  it("alarms out over three midnights", async () => {
    skip = (t) => t > M14 - 5 * HOUR && t < M16 + 4 * HOUR;
    queue.push(...BASE(), ...calls("Q1DD", 2, M16 + 5 * HOUR), removed("Q0FF", M16 + 2 * HOUR), again("Q0FF", M16 + 3 * HOUR, 503));
    expect(await play([], M17 + 4 * HOUR)).toEqual([hourName(M14), "ok"]);
  });

  it("two operators", async () => {
    queue.push(...RECENT(), ...MORE(), removed("Q0FF", M14 + 10_000), removed("Q0EE", M14 + 12_000), again("Q0FF", M14 + 20_000, 503), again("Q0EE", M14 + 21_000, 503),
      undone("Q0FF", M14 + 2 * HOUR), undone("Q0EE", M14 + 2 * HOUR + MIN));
    expect(await play([], M15 + 3 * HOUR)).toEqual([hourName(M14), "ok"]);
  });

  it("after the look too, until the chain holds the midnight's own hour: a record of that hour, moved, would leave no row there", async () => {
    for (const undo of [true, false]) {
      await fresh();
      queue = [...BASE().slice(0, 10), ...calls("Q0FF", 2, M14 - 30 * MIN), ...MORE(), removed("Q0FF", M14 + 2 * MIN), again("Q0FF", M14 + 3 * MIN, 503),
        ...(undo ? [undone("Q0FF", M14 + 10 * MIN)] : []), again("Q0FF", M14 + HOUR + 2 * MIN, 200)];
      expect(await play([], M14 + 4 * HOUR)).toEqual([hourName(M14), "ok"]);
      expect(countLines()).toMatchObject([{ calls: 12, operators: 6 }]);
    }
  });

  it("stores nothing of the batch, says when to send it again, and takes it whole after the look", async () => {
    queue.push(...BASE());
    await until(M14 + 5_000);
    await remove("Q0FF");
    const before = heldOf("Q0FF"), old = JSON.parse(before[0]!.record) as Rec, fresh = record("Q0FF", "Q1NEW");
    // The hold keeps its own count (h...); what the client may send stays whole.
    const counts = () => db.prepare("SELECT * FROM counts WHERE key NOT LIKE 'h%' ORDER BY key").all();
    const limits = counts();
    const r = await post([fresh, old]);
    const said = await r.json();
    expect([r.status, r.headers.get("retry-after"), said]).toEqual([503, "300", { accepted: 0, refused: [], why: expect.stringMatching(/^busy: .*send this batch again/) }]);
    expect(valid(outcomeReplySchema, said)).toBe(true);
    expect([heldOf("Q0FF"), counts()]).toEqual([before, limits]);
    // A check stores nothing, and a batch with nothing sent before never waits.
    expect((await call("/v0/check", { body: { records: [old] } })).status).toBe(200);
    expect((await post([record("Q0AA", "Q1NEW")])).status).toBe(200);
    await until(M14 + HOUR + 2 * MIN);
    expect(await (await post([fresh, old])).json()).toEqual({ accepted: 2, refused: [] });
    expect(heldOf("Q0FF").map((x) => x.at)).toEqual([M14 + HOUR + 2 * MIN, before[1]!.at, M14 + HOUR + 2 * MIN]);
    expect((await all<{ id: number; record: Rec }>("/v0/outcomes")).filter((o) => o.record.call === "Q0FF")).toHaveLength(2);
  });

  it("answers a repeat the same whether or not its callsign was removed", async () => {
    queue.push(...RECENT());
    await until(M14 + 5_000);
    await remove("Q0FF");
    const answers = [];
    for (const op of ["Q0FF", "Q0EE"]) {
      const r = await post([JSON.parse(heldOf(op)[0]!.record) as Rec]);
      answers.push([r.status, r.headers.get("retry-after"), await r.text()]);
    }
    expect(answers[0]).toEqual(answers[1]);
    expect(answers[0]![0]).toBe(503);
  });

  it("and the same after the look, though a removed record sent again before the midnight has a newer time", async () => {
    queue.push(...RECENT(), removed("Q0FF", M14 - 2 * HOUR), again("Q0FF", M14 - 30 * MIN, 200), again("Q0EE", M14 - 30 * MIN, 200));
    await until(M14 + 10 * MIN);
    const answers = [];
    for (const op of ["Q0FF", "Q0EE"]) {
      const r = await post([JSON.parse(heldOf(op)[0]!.record) as Rec]);
      answers.push([r.status, r.headers.get("retry-after"), await r.text()]);
    }
    expect(answers[0]).toEqual(answers[1]);
  });

  /** The queries that look for a held record, while `run` runs. */
  const looked = async (run: () => Promise<unknown>) => {
    const sql = (outcomes as unknown as { ctx: { storage: { sql: { exec: (q: string, ...b: unknown[]) => unknown } } } }).ctx.storage.sql, exec = sql.exec;
    let n = 0;
    sql.exec = (q, ...b) => { if (q.startsWith("SELECT 1 FROM outcome_rows WHERE record = ?")) n++; return exec(q, ...b); };
    try { await run(); } finally { sql.exec = exec; }
    return n;
  };

  it("an oversized batch, or one that is no list, is refused as ever, and nothing is looked up for it", async () => {
    queue.push(...BASE());
    await until(M14 + 5_000);
    const r = JSON.parse(heldOf("Q0FF")[0]!.record) as Rec;
    expect(await looked(async () => {
      expect((await post(Array.from({ length: 51 }, () => r))).status).toBe(400);
      expect((await call("/v0/outcome", { body: { records: { 0: r } } })).status).toBe(400);
    })).toBe(0);
  });

  it("held batches have the hour's limit too, and past it nothing is looked up or stored; the batch is taken whole once the look is made", async () => {
    skip = (t) => t > M14 - 5 * HOUR && t < M14 + 3 * HOUR;
    queue.push(...BASE(), removed("Q0FF", M14 + 10_000));
    await until(M14 + 2 * HOUR + 10 * MIN);
    const old = JSON.parse(heldOf("Q0FF")[0]!.record) as Rec, batch = [old, ...Array.from({ length: 49 }, (_, i) => record("Q0FF", "Q1NEW", { t: Math.floor(Date.now() / 1000) - i }))];
    for (let i = 0; i < 4; i++) expect((await post(batch)).status).toBe(503);
    const before = heldOf("Q0FF");
    expect(await looked(async () => {
      const r = await post(batch), said = (await r.json()) as { accepted: number; refused: { i: number; why: string }[] };
      expect([r.status, said.accepted, said.refused.length]).toEqual([429, 0, 50]);
      // Every one says "limit:", which a client keeps: none was taken.
      expect(said.refused.every((x, i) => x.i === i && x.why.startsWith("limit: "))).toBe(true);
    })).toBe(0);
    expect(heldOf("Q0FF")).toEqual(before);
    // Within the same hour, the look made: the holds used up nothing of what may be sent.
    await outcomes.alarm();
    expect(await (await post(batch)).json()).toEqual({ accepted: 50, refused: [] });
  });

  it("a client already over its limit is told so, not held", async () => {
    skip = (t) => t > M14 - 5 * HOUR && t < M14 + 3 * HOUR;
    queue.push(...BASE());
    await until(M14 + 2 * HOUR + 10 * MIN);
    for (let k = 0; k < 4; k++) expect((await post(Array.from({ length: 50 }, (_, i) => record("Q0FF", "Q1NEW", { t: Math.floor(Date.now() / 1000) - k * 50 - i })))).status).toBe(200);
    expect(await looked(async () => expect((await post([JSON.parse(heldOf("Q0FF")[0]!.record) as Rec])).status).toBe(429))).toBe(0);
  });

  it("makes no count itself, and takes the batch once the alarm has", async () => {
    skip = (t) => t > M14 - 5 * HOUR;
    queue.push(...BASE(), removed("Q0FF", M14 + 10_000));
    await until(M14 + 4 * HOUR);
    await (outcomes as unknown as { chainHours: () => Promise<void> }).chainHours(); // and the alarm ends there
    const batch = heldOf("Q0FF").map((r) => JSON.parse(r.record) as Rec);
    expect((await post(batch)).status).toBe(503);
    expect(countLines()).toEqual([]);
    await outcomes.alarm();
    expect((await post(batch)).status).toBe(200);
    expect(countLines()).toMatchObject([{ calls: 12, operators: 6 }]);
  });

  it("holds nothing back before a version's 14th midnight, or with none announced", async () => {
    for (const announced of [true, false]) {
      await fresh(announced);
      queue = [...BASE().slice(0, 4), removed("Q0BB", S1 + 3 * DAY + 10_000), again("Q0BB", S1 + 3 * DAY + 20_000, 200)];
      await until(S1 + 10 * DAY + MIN);
    }
  });
});

describe("one line a midnight, written with the look and in the chain before the read", { timeout: T }, () => {
  it("writes none before the 14th midnight, then one each until the read, each in the hour before its midnight, and none after", async () => {
    queue.push(...BASE().slice(0, 10), ...MORE());
    await until(M14 - MIN);
    expect(countLines()).toEqual([]);
    await until(M16 + 3 * DAY);
    expect(await readAt()).toBe(hourName(M15));
    expect(countLines()).toEqual([
      { version: 1, midnight: hourName(M14), calls: 10, operators: 5, hour: hourName(M14 - HOUR) },
      { version: 1, midnight: hourName(M15), calls: 12, operators: 6, hour: hourName(M15 - HOUR) },
    ]);
    // Published with the read, and proved by it alone.
    const { read, checked } = await graded();
    expect(read.graded.flatMap((h) => h.lines).filter((l) => l.includes("midnight"))).toHaveLength(2);
    expect(checked).toMatchObject({ midnights: 2, changes: [] });
  });

  it("a look that fails leaves neither the line nor the read, and the next one writes both", async () => {
    queue.push(...BASE());
    await until(M14 - MIN);
    db.prepare("CREATE TRIGGER fault BEFORE UPDATE OF checked ON score_versions BEGIN SELECT RAISE(ABORT, 'a fault'); END").all();
    at(M14 + MIN);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await outcomes.alarm();
    expect(log.mock.calls).toEqual([["reads: version 1's count at 2027-02-06T00:00:00Z: a step failed, tried again in a minute:", "a fault"]]);
    log.mockRestore();
    expect([countLines(), await readAt()]).toEqual([[], null]);
    db.prepare("DROP TRIGGER fault").all();
    await until(M14 + 5 * HOUR);
    expect([countLines().map((l) => l.midnight), await readAt()]).toEqual([[hourName(M14)], hourName(M14)]);
    await graded();
  });

  it("gives no read while a line waits to be hashed", async () => {
    skip = (t) => t > M14 - 10 * HOUR && t < M14 + 5 * HOUR;
    queue.push(...BASE());
    // The alarm after the gap hashes past the midnight, then looks at it: only the line is missing.
    await until(M14 + 5 * HOUR + 2 * MIN);
    expect(countLines()).toMatchObject([{ midnight: hourName(M14), hour: null }]);
    const r = await readRoute();
    expect([r.status, ((await r.json()) as { why: string }).why]).toEqual([409, expect.stringMatching(/count at a midnight is not yet in the chain/)]);
    await until(M14 + 6 * HOUR + 2 * MIN);
    await graded();
  });

  it("stops at a missing line and at a doubled one", async () => {
    queue.push(...BASE());
    await until(M14 + 30 * MIN);
    const { line } = db.prepare("SELECT line FROM chain_lines WHERE hour IS NULL").get() as { line: string };
    db.prepare("DELETE FROM chain_lines").all();
    await until(M14 + 3 * HOUR);
    await expect(graded()).rejects.toThrow(/no count line for the midnight 2027-02-06/);
    db.prepare("INSERT INTO chain_lines (hour, line) VALUES (NULL, ?), (NULL, ?)").all(line, line);
    await until(M14 + 5 * HOUR);
    await expect(graded()).rejects.toThrow(/two count lines for the midnight 2027-02-06/);
    // The grader alone stops too, with no chain to check against.
    const read = await (await readRoute()).json();
    await expect(gradeVersion(read, { doc: PARAMS, versions: await listed(), outcomes: await all("/v0/outcomes"), notes: await all("/v0/scores"), resamples: 5, workers: 0, size: SIZE })).rejects.toThrow(/two count lines/);
  });

  it("a line edited, dropped or added in the read does not match the chain", async () => {
    queue.push(...BASE());
    await until(M14 + 3 * HOUR);
    const last = (r: { graded: { lines: string[] }[] }) => r.graded.at(-1)!;
    await expect(graded((r) => (last(r).lines[0] = last(r).lines[0]!.replace("12", "13")))).rejects.toThrow(/commitment/);
    await expect(graded((r) => void last(r).lines.pop())).rejects.toThrow(/commitment/);
    await expect(graded((r) => void r.graded[5]!.lines.push(last(r).lines[0]!))).rejects.toThrow(/commitment/);
    await graded();
  });

  it("lists the removals and undos from two days before the 14th midnight, as rows and hours, and no earlier one", async () => {
    queue.push(...BASE(), removed("Q0AA", M14 - 4 * DAY), undone("Q0AA", M14 - 3 * DAY), removed("Q0BB", M14 - 19.5 * HOUR), undone("Q0BB", M14 - 2.5 * HOUR));
    await until(M14 + 3 * HOUR);
    const { checked } = await graded();
    expect(checked.changes).toEqual([
      { hour: hourName(M14 - 21 * HOUR), removed: 2, restored: 0 },
      { hour: hourName(M14 - 4 * HOUR), removed: 0, restored: 2 },
    ]);
  });
});

describe("alarms missed: each count is as at its midnight", { timeout: T }, () => {
  it("over three midnights, with an operator removed between two of them", async () => {
    skip = (t) => t > M14 - 5 * HOUR && t < M16 + 7 * HOUR;
    // Q0AA is counted at the 14th day's midnight, before its removal, and not at those after it.
    queue.push(...BASE().slice(0, 10), ...MORE(), removed("Q0AA", M14 + 3 * HOUR), ...calls("Q1FF", 2, M15 + 9 * HOUR));
    await until(M16 + 13 * HOUR);
    expect(countLines()).toMatchObject([
      { midnight: hourName(M14), calls: 10, operators: 5 },
      { midnight: hourName(M15), calls: 10, operators: 5 },
      { midnight: hourName(M16), calls: 14, operators: 7 },
    ]);
    // Never committed before the hour before its midnight, though the chain catches up a day an alarm.
    for (const l of countLines()) expect(Date.parse(l.hour!)).toBeGreaterThanOrEqual(Date.parse(l.midnight) - HOUR);
    expect(await readAt()).toBe(hourName(M16));
    await graded();
  });

  it("an undo waits for the look, a removal does not, and neither is lost", async () => {
    skip = (t) => t > M14 - 5 * HOUR && t < M14 + 9 * HOUR;
    queue.push(...BASE(), ...MORE(), removed("Q0FF", M14 - 2 * HOUR));
    await until(M14 + 4 * HOUR);
    const r = await call("/v0/removal", { method: "DELETE", body: { call: "Q0FF" } });
    expect([r.status, ((await r.json()) as { why: string }).why]).toEqual([409, "a midnight's count for the running score version is not written yet: try again in a few minutes"]);
    expect((await all<{ id: number; record: Rec }>("/v0/outcomes")).some((o) => o.record.call === "Q0FF")).toBe(false);
    await remove("Q0EE"); // since the midnight: still counted at it
    expect((await all<{ id: number; record: Rec }>("/v0/outcomes")).some((o) => o.record.call === "Q0EE")).toBe(false);
    await until(M14 + 10 * HOUR);
    expect(countLines()).toMatchObject([{ midnight: hourName(M14), calls: 10, operators: 5 }]);
    expect(await undo("Q0FF")).toBe(200);
    expect(await undo("Q0EE")).toBe(200);
    expect(await play([], M15 + 3 * HOUR)).toEqual([hourName(M15), "ok"]);
  });

  it("a removal before the midnight and an undo asked for before the 00:01 alarm", async () => {
    queue.push(...BASE(), ...MORE(), removed("Q0FF", M14 - 30 * MIN));
    await until(M14 + 30_000);
    expect(await undo("Q0FF")).toBe(409);
    await until(M14 + 2 * MIN);
    expect(await undo("Q0FF")).toBe(200);
    expect(await play([], M15 + 3 * HOUR)).toEqual([hourName(M15), "ok"]);
  });

  it("a call sent late on a copy a removal held back, undone before its hour is hashed", async () => {
    // Q0FF's early copy is held back by the removal; a call sent at once after it stands, and is
    // long in the chain when the call made on the early copy comes in, near the midnight.
    const day = M14 - 14 * HOUR;
    let late: Rec;
    queue.push(...BASE().slice(0, 10), ...MORE(),
      { at: day, run: () => score("Q0FF", "Q1DX") },
      removed("Q0FF", day + 10_000),
      { at: day + 20_000, run: async () => { await score("Q0FF", "Q1EU"); await send(record("Q0FF", "Q1EU")); late = record("Q0FF", "Q1DX"); } },
      { at: M14 - 10 * MIN, run: () => send(late) }, undone("Q0FF", M14 + 20 * MIN));
    await until(M14 + 5 * MIN);
    expect(countLines()).toMatchObject([{ calls: 11, operators: 6 }]);
    expect(await play([], M15 + 3 * HOUR)).toEqual([hourName(M15), "ok"]);
  });

  it("a call held twice with two results, one record out at the midnight and put back since", async () => {
    // From a clock five minutes fast: the first record and the removal come before the copy, the second record after it.
    const day = M14 - 14 * HOUR;
    let r: Rec;
    queue.push(...BASE().slice(0, 10), ...MORE(),
      { at: day, run: () => send((r = record("Q0FF", "Q1DX", { t: day / 1000 + 300, logged: false }))) },
      removed("Q0FF", day + 10_000),
      { at: day + 200_000, run: () => score("Q0FF") },
      { at: day + 210_000, run: () => send({ ...r, ok: false }) }, undone("Q0FF", M14 + 7 * HOUR));
    await until(M14 + 5 * MIN);
    expect(countLines()).toMatchObject([{ calls: 11, operators: 6 }]); // back, the two disagree, and neither counts (decision 43)
    expect(await play([], M15 + 3 * HOUR)).toEqual([hourName(M15), "ok"]);
  });
});

describe("no stray lines", { timeout: T }, () => {
  it("a version withdrawn has no line after it, and none at all before the 14th midnight; while a midnight waits it is not withdrawn", async () => {
    queue.push(...BASE().slice(0, 10));
    await until(M14 + 30_000);
    expect((await call("/v0/versions/withdraw", { body: { version: 1 } })).status).toBe(409);
    await until(M14 + 3 * HOUR);
    expect((await call("/v0/versions/withdraw", { body: { version: 1 } })).status).toBe(200);
    await until(M16 + HOUR);
    expect(countLines()).toHaveLength(1);

    await fresh();
    queue.push(...BASE());
    await until(S1 + 10 * DAY);
    expect((await call("/v0/versions/withdraw", { body: { version: 1 } })).status).toBe(200);
    await until(M16);
    expect(countLines()).toEqual([]);
  });

  it("with no version announced, and before a version's reading window, nothing is written or refused", async () => {
    await fresh(false);
    queue.push(...BASE(), removed("Q0AA", M14 - 30 * MIN));
    await until(M14 + 30_000);
    expect(await undo("Q0AA")).toBe(200);
    await until(M16);
    expect(countLines()).toEqual([]);
  });

  it("ends at the eighth week, undecided, with a line for each of its 43 midnights", async () => {
    queue.push(...BASE().slice(0, 10));
    await until(S1 + 60 * DAY);
    expect((await listed()).versions[0]).toMatchObject({ read: null, undecided: hourName(S1 + 56 * DAY) });
    expect(countLines().map((l) => l.midnight)).toEqual(Array.from({ length: 43 }, (_, i) => hourName(M14 + i * DAY)));
  });

  it("a read made while the next version is counted holds that one's lines, which it does not count, and each version has its own", async () => {
    queue.push(...BASE());
    await until(M14 + 3 * HOUR);
    const start = M14 + 8 * DAY;
    expect(await announce(2, start)).toBe(201);
    // Alarms once a day here, each catching a day up: a line then comes a day later.
    queue.push(...["Q0AA", "Q0BB", "Q0CC", "Q0DD", "Q0EE", "Q0FF"].flatMap((op, i) => calls(op, 2, start + (5 + i) * HOUR)));
    await until(start + 17 * DAY - 58 * MIN);
    expect(countLines().map((l) => [l.version, l.midnight])).toEqual([[1, hourName(M14)], [2, hourName(start + 14 * DAY)]]);
    const { read, checked } = await graded();
    expect(checked.midnights).toBe(1);
    expect(read.after.flatMap((h) => h.lines).filter((l) => l.includes('"version":2'))).toHaveLength(1);
    const second = await (await readRoute(2)).json();
    expect(await verifyRead(publishable(second), await publicChain(), SIZE)).toMatchObject({ midnights: 1, rows: 12 });
  });
});

describe("what a line says", { timeout: T }, () => {
  const gate = async () => ((await (await call("/v0/stats")).json()) as { gate: { calls: number | null; operators: number | null } }).gate;

  it("holds the version, the midnight and two counts, those of /v0/stats that day", async () => {
    queue.push(...BASE());
    await until(M14 + 30 * MIN);
    const { line } = db.prepare("SELECT line FROM chain_lines WHERE hour IS NULL").get() as { line: string };
    expect(line).toBe(`{"calls":12,"midnight":"2027-02-06T00:00:00Z","operators":6,"version":1}`);
    expect(await gate()).toMatchObject({ calls: 12, operators: 6 });
    // A removal since the midnight is out of the public figure at once, and stays in the line.
    await remove("Q0FF");
    at(M14 + 36 * MIN); // past the five minutes a reply is reused
    expect(await gate()).toMatchObject({ calls: 10, operators: 5 });
    await until(M14 + 3 * HOUR);
    expect(countLines()).toMatchObject([{ calls: 12, operators: 6 }]);
  });

  it("gives neither count under five operators, as /v0/stats; the check and the verdict accept it and say so", async () => {
    queue.push(...BASE().slice(0, 8), ...MORE());
    await until(M14 + 30 * MIN);
    const { line } = db.prepare("SELECT line FROM chain_lines WHERE hour IS NULL").get() as { line: string };
    expect(line).toBe(`{"calls":null,"midnight":"2027-02-06T00:00:00Z","operators":null,"version":1}`);
    expect(await gate()).toMatchObject({ calls: null, operators: null });
    expect(await play([], M16 + 3 * HOUR)).toEqual([hourName(M16), "ok"]);
    // At five, both.
    expect(countLines()).toMatchObject([{ calls: null, operators: null }, { calls: 10, operators: 5 }, { calls: 12, operators: 6 }]);
    const { checked, g } = await graded();
    const hidden = `  ${hourName(M14)}: fewer than 5 operators were counted, so the count of their calls is not shown; scored calls shown 8 from 4; removed rows 0`;
    expect(countsSaid(checked.counts, SIZE)).toContain(hidden);
    // The verdict, whose output is published, holds the operators against the export and gives none of its figures.
    expect(countsSaid(g.midnights, SIZE)).toContain(`${hidden}; only "fewer than 5 operators" was checked against the export, not the calls, and the export's figures are not shown`);
    // Nor in the remark, where they could be worked out from the removed rows beside them.
    const recount = { low: { calls: 71, operators: 3 }, high: { calls: 72, operators: 4 }, own: { calls: 73, operators: 4 } };
    const remark = countsSaid([{ ...g.midnights[0], gone: 10, goneBefore: 9, recount }], SIZE).join("\n");
    expect(remark).toMatch(/\n    below the size, but this check cannot rule out that it was met: the export with the 10 removed row\(s\), each taken as one more call from one more operator, can give a count that meets it; its figures are not shown\. That is a limit: it does not say what counted\. The chain has the last removal of 9 of the removed rows /);
    expect(remark).not.toMatch(/7[123]|82|14 operators|from [34]\b(?!;)|grader's own/);
  });
});

function rng(seed: number) {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/**
 * The design's random stories on the real server: calls, some sent late, repeated with another
 * result or sent again, removals and undos crowded round the midnights, missed alarms, a late
 * pull. Every line must be the count as the export gave it at the midnight itself, and an honest
 * server's read must never be refused. STORIES=n STORY=first plays others.
 */
describe("random stories on an honest server", { timeout: 24 * HOUR }, () => {
  const vars = (globalThis as { process?: { env: Record<string, string | undefined> } }).process!.env;
  const OPS = ["Q0AA", "Q0BB", "Q0CC", "Q0DD", "Q0EE", "Q0FF", "Q1GG", "Q1HH"];
  async function story(seed: number) {
    const rnd = rng(seed), some = (n: number) => Math.floor(rnd() * n);
    await fresh();
    queue = [];
    // The count in steps of a few calls and copies, with what comes meanwhile.
    spread = rnd() < 0.8;
    Object.assign(outcomes, { callsPerPage: 1 + some(5), copiesPerPage: 1 + some(5) });
    // Answered 503 while a midnight waits for its look: the client keeps the batch and sends it again.
    const sendAgain = (of: () => Rec): Event["run"] => async () => {
      const r = of(), got = await outcomes.addOutcomes([r], ipOf(r.call));
      if (got.error?.status === 503) queue.push({ at: Date.now() + 5 * MIN, run: sendAgain(() => r) });
      else expect(got.refused.filter((x) => !x.why.startsWith("t: "))).toEqual([]); // over seven days old by now
    };
    const made: Rec[] = [], events: Event[] = [], want = new Map<string, { calls: number; operators: number }>();
    // From half a day before the 14th midnight back to two days, or after it: the size is met about when the removals come.
    for (const op of OPS) {
      const from = rnd() < 0.4 ? S1 + some(12 * 24) * HOUR : M14 - 2 * DAY + some(80) * HOUR;
      for (let i = 1 + some(4); i > 0; i--) {
        const t = from + some(rnd() < 0.5 ? HOUR : DAY), how = rnd(), wait = rnd() < 0.7 ? 1000 : some(rnd() < 0.5 ? 3 * HOUR : 30 * HOUR);
        const dx = ["Q1DX", "Q1EU"][some(2)]!;
        let r: Rec;
        events.push({ at: t, run: () => score(op, dx) }, { at: t + some(170_000), run: () => { r = record(op, dx, { ok: how < 0.5, logged: false }); made.push(r); } });
        events.push({ at: t + 170_000 + wait, run: () => sendAgain(() => r)() });
        if (how > 0.85) events.push({ at: t + 180_000 + wait + some(5 * HOUR), run: () => sendAgain(() => ({ ...r, ok: !r.ok }))() });
      }
    }
    const near = () => {
      const m = M14 + some(4) * DAY, x = rnd();
      if (x < 0.25) return m + some(MIN); // between the midnight and its look
      return m + Math.floor((rnd() - 0.5) * (x < 0.5 ? 40 * MIN : x < 0.8 ? 8 * HOUR : 3 * DAY));
    };
    let touched = false;
    const tryUndo = (op: string): Event["run"] => async () => {
      // Refused while a midnight waits: the owner asks again after the next alarm.
      if ((await undo(op)) === 409) queue.push({ at: Math.floor(Date.now() / HOUR) * HOUR + HOUR + 2 * MIN, run: tryUndo(op) });
    };
    for (let k = some(4); k > 0; k--) {
      const op = OPS[some(OPS.length)]!, t = near(), after = rnd() < 0.5;
      touched = true;
      events.push({ at: t, after, run: () => remove(op) });
      // And some of its records sent again soon after, often while a midnight waits for its look.
      if (rnd() < 0.6) events.push({ at: t + (rnd() < 0.5 ? some(30_000) : some(20 * MIN)), run: async () => { for (const r of made.filter((x) => x.call === op)) await sendAgain(() => r)(); } });
      if (rnd() < 0.7) events.push({ at: t + MIN + Math.floor(rnd() ** 3 * 2 * DAY), run: tryUndo(op) });
    }
    // A record sent again, which brings a removed one back as of now, some of them while a midnight waits for its look.
    for (let k = some(3); k > 0; k--) events.push({ at: near(), run: () => (made.length ? sendAgain(() => made[some(made.length)]!)() : null) });
    // What stood at each midnight itself, counted from the export before anything of that day.
    for (let m = M14; m <= M14 + 5 * DAY; m += DAY) {
      events.unshift({ at: m, run: async () => {
        const rows = (await all<{ id: number; at: number; from: string; record: Rec }>("/v0/outcomes")).filter((o) => o.at >= S1 && o.at < m && o.record.t * 1000 >= S1 && o.record.t * 1000 < m);
        const { counted } = countCalls(rows as never, (await all("/v0/scores")) as never, S1 / 1000, undefined, 1);
        want.set(hourName(m), { calls: counted.length, operators: new Set(counted.map((a) => a.user)).size });
      } });
    }
    if (rnd() < 0.3) {
      const gap = M14 + some(3) * DAY - some(20) * HOUR, end = gap + some(rnd() < 0.7 ? 30 : 80) * HOUR;
      skip = (t) => t > gap && t < end;
    } else skip = () => false;
    queue.push(...events);
    const late = rnd() < 0.08 ? 35 * DAY : 0, pull = M14 + 5 * DAY + some(10) * HOUR + 2 * MIN;
    // Pulled as soon as the read is given or some days later.
    for (let t = rnd() < 0.5 ? M14 + 3 * HOUR + 2 * MIN : pull; t <= pull; t += HOUR) {
      await until(t);
      if ((await readRoute()).status === 200) break;
    }
    if (late) await until(Math.floor((Date.now() + late) / DAY) * DAY + 23 * HOUR + 2 * MIN);
    const lines = countLines(), read = await readAt();
    expect(lines.map((l) => l.midnight), `seed ${seed}`).toEqual(lines.map((_, i) => hourName(M14 + i * DAY)));
    for (const l of lines) {
      const w = want.get(l.midnight);
      if (w) expect([l.calls, l.operators], `seed ${seed}, ${l.midnight}`).toEqual(w.operators >= 5 ? [w.calls, w.operators] : [null, null]);
    }
    if (read === null) return { touched, read: false };
    expect(lines.at(-1)!.midnight, `seed ${seed}`).toBe(read);
    for (let i = 0; i < 100 && (await readRoute()).status !== 200; i++) await until(Date.now() + (late ? DAY : HOUR));
    await graded().catch((e: Error) => { throw new Error(`seed ${seed}: ${e.message}`, { cause: e }); });
    return { touched, read: true };
  }

  it("each line is the count as at its midnight, and no honest read is refused", async () => {
    // From the 20th: the 30th is wrong without holdForMidnight.
    const n = Number(vars.STORIES ?? 15), first = Number(vars.STORY ?? 20), tally = { read: 0, touched: 0 };
    const failed: string[] = [];
    for (let seed = first; seed < first + n; seed++) {
      const r = await story(seed).catch((e: Error) => void failed.push(e.message.slice(0, 400)));
      if (r?.read) tally.read++;
      if (r?.read && r.touched) tally.touched++;
    }
    if (vars.STORIES) console.log(`${n} stories from seed ${first}: ${JSON.stringify(tally)}, ${failed.length} failed`);
    expect(failed).toEqual([]);
    expect(tally.read).toBeGreaterThan(n / 3);
    expect(tally.touched).toBeGreaterThan(n / 5);
  });
});
