// Past calls from the decode history (decisions 206, 212 and 213): the history object works
// out, a day at a time, the calls an operator made in the past, with the Companion's own rules
// built as WebAssembly (crates/osn-replay). The object runs here on node:sqlite in place of its
// Durable Object storage; the .wasm is the one tools/build-replay-wasm.sh builds.
//
// The made-up history is crates/osn-replay's fixture: three days of a made-up ALL.TXT
// (callsigns Q0...) as the Companion's day parts with the text of each transmission, and the
// calls each day gives. The crate's own tests hold those calls to the live Session's for the
// same file, and check-wasm.mjs holds the .wasm to them.
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Heard, heardHistoryRoute } = await import("../src/heard-object");
const { PAST_CALLS_MAX_INPUT, PAST_CALLS_QUIET_MS, PAST_CALLS_TRIES, RULES, dayInput, edgeLines } = await import("../src/past-calls");
const { default: worker } = await import("../src/index");

// Node has no crypto.subtle.timingSafeEqual; the Workers runtime does.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

type Batch = { call: string; slots: { t: number; tx?: true; msg?: string; df?: number; dec?: unknown[] }[]; [k: string]: unknown };
const FIXTURES = "crates/osn-replay/tests/fixtures/";
const batches: Batch[] = readFileSync(`${FIXTURES}parts.jsonl`, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => ({ ...(JSON.parse(l) as Batch), hist: true }));
const cases = JSON.parse(readFileSync(`${FIXTURES}calls.json`, "utf8")) as { from: number; to: number; out: string }[];
const dayOf = (b: Batch) => Math.floor(b.slots[0]!.t / 86_400);
const DAYS = [...new Set(batches.map(dayOf))];
const iso = (d: number) => new Date(d * 86_400_000).toISOString().slice(0, 10);
/** The calls the fixture says day `d` gives, as the server keeps them. */
const expected = (d: number) => {
  const c = cases.find((c) => c.from === d * 86_400 && c.to === (d + 1) * 86_400)!;
  return (JSON.parse(c.out) as { calls: Record<string, unknown>[] }).calls.map((r): Record<string, unknown> => ({ ...r, hist: true, log: false }));
};
const ALL = DAYS.flatMap(expected);
const CALL = "Q0AAA";
const KEY = "a".repeat(24) + "0123456789abcdef0123456789abcdef";
/** Another install key: the next to own the callsign after a removal. */
const KEY2 = "b".repeat(24) + "0123456789abcdef0123456789abcdef";
const TOKEN = "owner-token";

/** 2026-12-16 10:00:00 UTC. */
const NOW = Date.UTC(2026, 11, 16, 10);

let db: DatabaseSync;
let objects: Map<string, Uint8Array>;
let heard: InstanceType<typeof Heard>;
let alarm: number | null;
/** When set, every bucket read waits for it. */
let gate: Promise<void> | null;
let heardTouched: string[];
/** Bucket reads that waited for the gate. */
let gated: number;
let env: Record<string, unknown>;
/** The object's state, as a restart finds it again. */
let ctx: unknown;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  db = new DatabaseSync(":memory:");
  objects = new Map();
  alarm = null;
  gate = null;
  gated = 0;
  heardTouched = [];
  const bucket = {
    put: async (key: string, data: Uint8Array) => void objects.set(key, new Uint8Array(data)),
    get: async (key: string) => {
      if (gate) {
        gated++;
        await gate;
      }
      const b = objects.get(key);
      return b ? { body: new Blob([b]).stream() } : null;
    },
    delete: async (keys: string | string[]) => void [keys].flat().forEach((k) => objects.delete(k)),
  };
  ctx = {
    storage: {
      sql: {
        exec(query: string, ...bindings: unknown[]) {
          const rows = db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
          return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
        },
      },
      transactionSync: <T>(f: () => T) => f(),
      getAlarm: async () => alarm,
      setAlarm: async (at: number) => void (alarm = at),
    },
  };
  env = {
    HEARD_ON: "on",
    ARCHIVE: bucket,
    HEARD: { getByName: () => heard },
    QUERY_TOKEN: TOKEN,
    OUTCOMES: {
      getByName: () => ({
        exportCall: (call: string) => ({ call, outcomes: 0, stations: [], scores: 0 }),
        setAside: async () => ({ outcomes: 0 }),
        undoSetAside: async () => ({ outcomes: 0 }),
        writeCardsWithheld: async () => {},
      }),
    },
  };
  heard = new Heard(ctx as never, env as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Each fixture day as one history part, changed by `edit`, sent with `query`. */
async function send(query = "?fmt=2", edit: (b: Batch) => Batch = (b) => b, days = DAYS, key = KEY) {
  for (const d of days) {
    const lines = batches.filter((b) => dayOf(b) === d).map(edit);
    const body = gzipSync(lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const r = await heardHistoryRoute(new Request(`https://api.example/v0/heard/history${query}`, { method: "POST", body, headers: { "cf-connecting-ip": "192.0.2.1", "osn-install-key": key } }), env as never);
    expect(r.status, await r.clone().text()).toBe(200);
  }
}

const todo = () => (db.prepare("SELECT COUNT(*) AS n FROM past_todo").get() as { n: number }).n;
/** Runs the object's alarm as Cloudflare would, until no day is left to work out. */
async function workOut() {
  for (let i = 0; i < 500; i++) {
    if (!todo()) return;
    if (alarm === null) throw new Error("days left to work out and no alarm set");
    vi.setSystemTime(Math.max(Date.now(), alarm));
    alarm = null;
    await heard.alarm();
  }
  throw new Error("the days were never all worked out");
}

const owner = (method: string, path: string, body?: unknown) =>
  worker.fetch(new Request(`https://api.example${path}`, { method, headers: { authorization: `Bearer ${TOKEN}` }, body: body === undefined ? undefined : JSON.stringify(body) }), env as never);
/** The past calls in the operator's copy, from every page the copy names, checked against its count. */
const exported = async (call = CALL) => {
  const r = await owner("GET", `/v0/export?call=${call}`);
  expect(r.status).toBe(200);
  const named = ((await r.json()) as { pastCalls: { calls: number; read: string } }).pastCalls;
  const all: unknown[] = [];
  for (let path: string | null = named.read; path; ) {
    const page = (await (await owner("GET", path)).json()) as { pastCalls: unknown[]; next: string | null };
    all.push(...page.pastCalls);
    path = page.next;
  }
  expect(all).toHaveLength(named.calls);
  return all;
};
/** "Send contact outcomes" off: transmissions without their text. */
const noText = (b: Batch): Batch => ({ ...b, slots: b.slots.map(({ msg: _m, df: _d, ...s }) => s) });
/** The stored key of a fixture day's part. */
const keyOf = (d: number) => [...objects.keys()].find((k) => k.split("/")[5]!.startsWith(iso(d)))!;
const rows = () => db.prepare("SELECT sent, day, call, rules, n, ok, why FROM past_calls ORDER BY day").all() as { sent: string; day: string; call: string; rules: string; n: number; ok: number; why: string | null }[];

describe("promise 1: a format-2 history day gives exactly the calls the live rules give for the same file", () => {
  it("each day's past calls are the fixture's, worked out a day at a time across midnight", async () => {
    // The fixture is worth the test: contacts, calls with none, and calls across midnight.
    expect(ALL.length).toBeGreaterThanOrEqual(40);
    expect(ALL.some((c) => c.ok) && ALL.some((c) => !c.ok)).toBe(true);
    expect(ALL.filter((c) => (c.t as number) % 86_400 >= 86_400 - 900).length).toBeGreaterThanOrEqual(4);
    await send();
    await workOut();
    expect(await exported()).toEqual(ALL);
    expect(rows()).toEqual(DAYS.map((d) => ({ sent: CALL, day: iso(d), call: CALL, rules: RULES, n: expected(d).length, ok: expected(d).filter((c) => c.ok).length, why: null })));
    // Every past call says it is from history and that no log confirmed it.
    for (const c of ALL) expect(c).toMatchObject({ hist: true, log: false, logged: false, call: CALL });
  });

  it("RULES follows the rules' sources: any change to osn-replay or a crate it builds on changes it", async () => {
    // The rules are osn-replay and every crate it reaches by path (osn-wsjtx's Session,
    // osn-outcome's records): each one's Cargo.toml and everything under src/. A change to any
    // of them without a new RULES fails here, so stored past calls are always worked out again.
    const files = new Map<string, string>();
    const tree = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) tree(`${dir}/${e.name}`);
        else files.set(`${dir}/${e.name}`, readFileSync(`${dir}/${e.name}`, "utf8"));
      }
    };
    const visit = (dir: string) => {
      if (files.has(`${dir}/Cargo.toml`)) return;
      const toml = readFileSync(`${dir}/Cargo.toml`, "utf8");
      files.set(`${dir}/Cargo.toml`, toml);
      tree(`${dir}/src`);
      // Path dependencies, as "../<crate>" from the crate's folder.
      for (const m of toml.matchAll(/\bpath\s*=\s*"\.\.\/([\w-]+)"/g)) visit(`crates/${m[1]}`);
      expect(toml.match(/\bpath\s*=/g)?.length ?? 0, `${dir}: a path dependency outside crates/`).toBe([...toml.matchAll(/\bpath\s*=\s*"\.\.\/([\w-]+)"/g)].length);
    };
    visit("crates/osn-replay");
    expect(new Set([...files.keys()].map((f) => f.split("/")[1]))).toEqual(new Set(["osn-replay", "osn-wsjtx", "osn-outcome"]));
    const all = [...files.keys()].sort().map((f) => `${f}\n${files.get(f)!.length}\n${files.get(f)}`).join("");
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(all)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const version = /^version = "([^"]+)"/m.exec(files.get("crates/osn-replay/Cargo.toml")!)![1];
    expect(RULES, "the rules changed: set RULES in src/past-calls.ts to this").toBe(`osn-replay/${version}+${hash.slice(0, 12)}`);
    for (const c of ALL) expect(c.app).toBe(`osn-server/history+osn-replay/${version}`);
  });

  it("the days come out the same whatever order they arrive in", async () => {
    await send("?fmt=2", (b) => b, [...DAYS].reverse());
    await workOut();
    expect(await exported()).toEqual(ALL);
  });

  it("nothing is worked out until the callsign has sent nothing for a while, then each day once", async () => {
    await send();
    expect(alarm).toBe(NOW + PAST_CALLS_QUIET_MS);
    const spy = vi.spyOn(WebAssembly, "instantiate");
    await heard.alarm();
    expect(spy).not.toHaveBeenCalled();
    await workOut();
    expect(spy).toHaveBeenCalledTimes(DAYS.length);
  });

  it("a day sent again in a later part works out again, and the export is the newest", async () => {
    await send("?fmt=2", (b) => b, [DAYS[0]!]);
    await workOut();
    // Alone, the first day lacks the next day's first minutes: the calls across midnight differ.
    const alone = (await exported()) as unknown[];
    await send("?fmt=2", (b) => b, DAYS.slice(1));
    await workOut();
    expect(await exported()).toEqual(ALL);
    expect(alone).not.toEqual(expected(DAYS[0]!));
  });

  it("rows worked out by other rules are worked out again, once the object starts with new rules", async () => {
    await send();
    await workOut();
    db.prepare("UPDATE past_calls SET rules = 'osn-replay/0.0.1', lines = ''").all();
    alarm = Date.now();
    await heard.alarm();
    // Not until the object starts again, as a deploy starts it.
    expect(todo()).toBe(0);
    heard = new Heard(ctx as never, env as never);
    alarm = Date.now();
    await heard.alarm();
    await workOut();
    expect(rows().every((r) => r.rules === RULES)).toBe(true);
    expect(await exported()).toEqual(ALL);
  });
});

describe("promise 2: nothing is worked out without the text of the operator's transmissions", () => {
  it("format-1 days (0.4.0: no text) give no past calls and no row", async () => {
    await send("", (b) => ({ ...b, slots: b.slots.map(({ msg: _m, df: _d, ...s }) => s) }));
    await workOut();
    expect(await exported()).toEqual([]);
    expect(rows()).toEqual([]);
  });

  it("a format-1 copy of a day never gives calls, even when its slots carry text", async () => {
    await send("");
    await workOut();
    expect(await exported()).toEqual([]);
    expect(rows()).toEqual([]);
  });

  it("with \"Send contact outcomes\" off (format 2, transmissions without text), no call is inferred", async () => {
    await send("?fmt=2", (b) => ({ ...b, slots: b.slots.map(({ msg: _m, df: _d, ...s }) => s) }));
    await workOut();
    expect(await exported()).toEqual([]);
    expect(rows().map((r) => [r.n, r.why])).toEqual(DAYS.map(() => [0, "no transmission text"]));
  });

  it("one transmission without text is enough for the day to give none", async () => {
    let first = true;
    await send("?fmt=2", (b) => ({ ...b, slots: b.slots.map((s) => (s.tx && first ? ((first = false), { t: s.t, tx: true as const }) : s)) }), [DAYS[0]!]);
    await workOut();
    expect(rows().map((r) => [r.day, r.n, r.why])).toEqual([[iso(DAYS[0]!), 0, "no transmission text"]]);
  });

  it("a day whose sender left decodes out because their band was not certain gives none", async () => {
    await send("?fmt=2", (b) => (dayOf(b) === DAYS[1] ? { ...b, left: 3 } : b));
    await workOut();
    expect(rows().find((r) => r.day === iso(DAYS[1]!))).toMatchObject({ n: 0, why: "decodes left out" });
    expect(rows().filter((r) => r.why === null).map((r) => r.day)).toEqual([iso(DAYS[0]!), iso(DAYS[2]!), iso(DAYS[3]!)]);
  });

  it("decodes left out of a day's first or last hour: the calls of the days either side that hang on that hour are left out, never made failures", async () => {
    await send("?fmt=2", (b) => (dayOf(b) === DAYS[1] ? { ...b, left: 3 } : b));
    await workOut();
    const [start, end] = [DAYS[1]! * 86_400, (DAYS[1]! + 1) * 86_400];
    const before = expected(DAYS[0]!).filter((c) => (c.t as number) < start - 3600);
    const after = expected(DAYS[2]!).filter((c) => (c.t as number) >= end + 3600);
    // The fixture has calls in both hours, so something is left out on each side.
    expect(before.length).toBeLessThan(expected(DAYS[0]!).length);
    expect(after.length).toBeLessThan(expected(DAYS[2]!).length);
    expect(await exported()).toEqual([...before, ...after, ...expected(DAYS[3]!)]);
  });

  it("a transmission without text in a day's first hour: the day before leaves out its calls of its last hour", async () => {
    const start = DAYS[1]! * 86_400;
    await send("?fmt=2", (b) => (dayOf(b) === DAYS[1] ? { ...b, slots: b.slots.map((s) => (s.tx && s.t < start + 3600 ? { t: s.t, tx: true as const } : s)) } : b));
    await workOut();
    expect(rows().find((r) => r.day === iso(DAYS[1]!))).toMatchObject({ n: 0, why: "no transmission text" });
    expect(await exported()).toEqual([...expected(DAYS[0]!).filter((c) => (c.t as number) < start - 3600), ...expected(DAYS[2]!), ...expected(DAYS[3]!)]);
  });

  it("a day held only in part (a split missing parts) is not worked out", async () => {
    const lines = batches.filter((b) => dayOf(b) === DAYS[1]);
    const body = gzipSync(lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    await heardHistoryRoute(new Request("https://api.example/v0/heard/history?fmt=2&part=1&of=2", { method: "POST", body, headers: { "osn-install-key": KEY } }), env as never);
    await workOut();
    expect(rows()).toEqual([]);
  });
});

describe("promise 3: a removal takes the past calls with it; an undo brings them back", () => {
  it("removed at once, nothing left to work out; the undo works them out again", async () => {
    await send();
    await workOut();
    expect(await exported()).toEqual(ALL);
    const r = await owner("POST", "/v0/removal", { call: CALL });
    expect(r.status).toBe(200);
    expect(rows()).toEqual([]);
    expect(todo()).toBe(0);
    expect(await exported()).toEqual([]);
    expect(await owner("DELETE", "/v0/removal", { call: CALL }).then((r) => r.json())).toMatchObject({ history: DAYS.length });
    await workOut();
    expect(await exported()).toEqual(ALL);
  });

  it("a removal before the days are worked out leaves none to work out", async () => {
    await send();
    await owner("POST", "/v0/removal", { call: CALL });
    expect(todo()).toBe(0);
    vi.setSystemTime(Date.now() + PAST_CALLS_QUIET_MS);
    await heard.alarm();
    expect(rows()).toEqual([]);
  });

  it("a removal while a day is being worked out: what was being worked out is not kept", async () => {
    await send();
    // The first day marked (the day before the first sent) has no parts: past it, the next
    // alarm reads the first day sent, and waits there.
    vi.setSystemTime(Date.now() + PAST_CALLS_QUIET_MS);
    await heard.alarm();
    expect(todo()).toBe(DAYS.length + 1);
    let open!: () => void;
    gate = new Promise((r) => (open = r));
    const running = heard.alarm();
    await new Promise((r) => setTimeout(r, 10));
    expect(gated).toBe(1);
    await owner("POST", "/v0/removal", { call: CALL });
    gate = null;
    open();
    await running;
    expect(rows()).toEqual([]);
    expect(todo()).toBe(0);
  });

  it("a removal, then another key's copy of the same day, while that day is being worked out: the removed copy's calls are never written", async () => {
    await send();
    vi.setSystemTime(Date.now() + PAST_CALLS_QUIET_MS);
    await heard.alarm();
    let open!: () => void;
    gate = new Promise((r) => (open = r));
    const running = heard.alarm();
    await new Promise((r) => setTimeout(r, 10));
    expect(gated).toBe(1);
    await owner("POST", "/v0/removal", { call: CALL });
    gate = null;
    // The next key to send owns the callsign: it sends the same two days, with "Send contact
    // outcomes" off, and the first is marked afresh as many times as the removed copy's was.
    await send("?fmt=2", noText, DAYS.slice(0, 2), KEY2);
    open();
    await running;
    expect(rows()).toEqual([]);
    await workOut();
    expect(rows().map((r) => [r.day, r.n, r.why])).toEqual(DAYS.slice(0, 2).map((d) => [iso(d), 0, "no transmission text"]));
    expect(await exported()).toEqual([]);
  });

  it("another callsign's past calls are not touched", async () => {
    await send("?fmt=2", (b) => JSON.parse(JSON.stringify(b).replaceAll(CALL, "Q0BBB")) as Batch);
    await send();
    await workOut();
    await owner("POST", "/v0/removal", { call: CALL });
    expect(await exported("Q0BBB")).toEqual(ALL.map((c) => ({ ...c, call: "Q0BBB" })));
    expect(await exported()).toEqual([]);
  });
});

describe("promise 4: the Gate 0 grader, the score fit and /v0/stats can never reach past calls", () => {
  // The grader and the fit read GET /v0/outcomes, /v0/scores and /v0/versions (and /v0/stations);
  // the progress page reads /v0/stats. None of these may reach the history object.
  it("the routes they read never ask the history object, with past calls held", async () => {
    await send();
    await workOut();
    expect((await exported()) as unknown[]).toHaveLength(ALL.length);
    const g = globalThis as { caches?: unknown };
    g.caches ??= { default: { match: async () => undefined, put: async () => {} } };
    const fine = { stats: () => ({ asOf: 1, records: {}, gate: {}, phase: "learning" }), listOutcomes: () => [], listScores: () => [], listStations: () => [], listVersions: () => [], programs: () => ({}) };
    const read = { ...env, HEARD: { getByName: (n: string) => (heardTouched.push(n), heard) }, OUTCOMES: { getByName: () => fine }, BRIDGE: { getByName: () => ({ stats: () => ({ asOf: 1 }) }) } };
    for (const path of ["/v0/outcomes", "/v0/scores", "/v0/stations", "/v0/versions", "/v0/stats", "/v0/programs"]) {
      const r = await worker.fetch(new Request(`https://api.example${path}`, { headers: { authorization: `Bearer ${TOKEN}` } }), read as never);
      expect(r.status, path).toBe(200);
    }
    expect(heardTouched).toEqual([]);
  });

  /** The files `file` imports, and theirs, relative imports only. */
  function reach(file: string, seen = new Set<string>()): Set<string> {
    if (seen.has(file)) return seen;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)"(\.{1,2}\/[^"]+)"/g)) {
      const parts = [...file.split("/").slice(0, -1), ...m[1]!.split("/")];
      const path: string[] = [];
      for (const p of parts) p === ".." ? path.pop() : p !== "." && path.push(p);
      const base = path.join("/");
      const found = [base, `${base}.ts`, `${base}.mjs`, `${base}.js`].find((f) => {
        try {
          readFileSync(f, "utf8");
          return /\.(ts|mjs|js)$/.test(f);
        } catch {
          return false;
        }
      });
      if (found) reach(found, seen);
      else seen.add(base);
    }
    return seen;
  }

  it("no file the grader, the fit, the score or the stats are built from imports the past calls or names them", () => {
    const entries = ["src/gate0.ts", "src/contact.ts", "src/stats.ts", "src/outcomes.ts", "src/live-score.ts", "src/versions.ts", "tools/grade-version.mjs", "tools/grade-worker.mjs", "tools/fit-contact.mjs", "tools/fit-version.mjs", "tools/live-fit.mjs", "tools/gate0.mjs", "tools/verify-read.mjs"];
    const files = new Set(entries.flatMap((e) => [...reach(e)]));
    expect(files.size).toBeGreaterThan(entries.length);
    for (const f of files) {
      expect(f, f).not.toMatch(/past-calls|heard-object|osn-replay|\.wasm$/);
      if (/\.(ts|mjs|js)$/.test(f)) expect(readFileSync(f, "utf8"), f).not.toMatch(/pastCalls|past_calls|past-calls|\/v0\/export/);
    }
  });

  it("the past-calls tables are read and written by the history object alone", () => {
    const src = readFileSync("src/index.ts", "utf8") + readFileSync("src/outcomes.ts", "utf8") + readFileSync("src/stats.ts", "utf8");
    expect(src).not.toMatch(/past_calls|past_todo/);
  });
});

describe("promise 5: a trap or an oversized day never breaks later days", () => {
  it("after the rules trap on one day, the next day is worked out by a fresh instance", async () => {
    // The real module, broken for real: alloc(3e9) traps, and a trapped instance stays broken
    // (review of step 3). The first instance the object makes is broken this way.
    const real = WebAssembly.instantiate.bind(WebAssembly) as (m: WebAssembly.Module, i: object) => Promise<WebAssembly.Instance>;
    let n = 0;
    vi.spyOn(WebAssembly, "instantiate").mockImplementation((async (m: WebAssembly.Module, i: object) => {
      const instance = await real(m, i);
      if (n++ === 0) expect(() => (instance.exports.alloc as (n: number) => number)(3e9)).toThrow();
      return instance;
    }) as never);
    await send();
    await workOut();
    const [first, ...rest] = rows();
    expect(first!.why).toMatch(/^rules failed: /);
    expect(first!.n).toBe(0);
    expect(rest.map((r) => r.why)).toEqual(DAYS.slice(1).map(() => null));
    expect(await exported()).toEqual(DAYS.slice(1).flatMap(expected));
  });

  it("a day over the size cap is recorded as too large and not given to the rules; the others are worked out", async () => {
    // Enough of other stations' decodes to pass the cap: 150 a slot, 40 slots a line.
    const dec = Array.from({ length: 150 }, (_, i) => ({ df: 200 + i, snr: -10, dt: 0.1, msg: `Q0B${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + ((i / 26) | 0))} Q0BZZ -07` }));
    const d = DAYS[2]!;
    const filler = (k: number) => ({ ...batches.find((b) => dayOf(b) === d)!, slots: Array.from({ length: 40 }, (_, j) => ({ t: d * 86_400 + 3 * 3600 + (k * 40 + j) * 30, dec })) });
    const lines = Math.ceil(PAST_CALLS_MAX_INPUT / JSON.stringify(filler(0)).length) + 1;
    await send("?fmt=2", (b) => b, DAYS.filter((x) => x !== d));
    const big = [...batches.filter((b) => dayOf(b) === d), ...Array.from({ length: lines }, (_, k) => filler(k))];
    const body = gzipSync(big.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const r = await heardHistoryRoute(new Request("https://api.example/v0/heard/history?fmt=2", { method: "POST", body, headers: { "osn-install-key": KEY } }), env as never);
    expect(r.status, await r.clone().text()).toBe(200);
    const spy = vi.spyOn(WebAssembly, "instantiate");
    await workOut();
    expect(rows().find((x) => x.day === iso(d))).toMatchObject({ n: 0, why: "too large" });
    expect(spy).toHaveBeenCalledTimes(DAYS.length - 1);
    expect(rows().filter((x) => x.why === null).map((x) => x.day)).toEqual(DAYS.filter((x) => x !== d).map(iso));
  });

  it("a part missing from the bucket holds up only the days that read it, is given up after some tries, and an undo tries again", async () => {
    await send();
    const key = keyOf(DAYS[0]!);
    const kept = objects.get(key)!;
    objects.delete(key);
    // The days that do not read it are worked out while it is still being tried.
    for (let i = 0; i < 20 && !rows().some((r) => r.day === iso(DAYS[3]!)); i++) {
      vi.setSystemTime(Math.max(Date.now(), alarm!));
      alarm = null;
      await heard.alarm();
    }
    expect(rows().map((r) => [r.day, r.why])).toEqual([[iso(DAYS[2]!), null], [iso(DAYS[3]!), null]]);
    expect(db.prepare("SELECT day FROM past_todo WHERE day IN (?, ?) ORDER BY day").all(iso(DAYS[0]!), iso(DAYS[1]!)).map((r) => (r as { day: string }).day)).toEqual([iso(DAYS[0]!), iso(DAYS[1]!)]);
    await workOut();
    // The day itself and the day after it, which reads its last hour.
    expect(rows().map((r) => [r.day, r.n, r.why])).toEqual([[iso(DAYS[0]!), 0, "part unreadable"], [iso(DAYS[1]!), 0, "part unreadable"], [iso(DAYS[2]!), expected(DAYS[2]!).length, null], [iso(DAYS[3]!), expected(DAYS[3]!).length, null]]);
    expect(await owner("GET", "/v0/past-calls").then((r) => r.json())).toMatchObject({ notWorkedOut: { "part unreadable": 2 } });
    objects.set(key, kept);
    await owner("POST", "/v0/removal", { call: CALL });
    await owner("DELETE", "/v0/removal", { call: CALL });
    await workOut();
    expect(await exported()).toEqual(ALL);
    expect(PAST_CALLS_TRIES).toBeGreaterThan(1);
  });

  it("a day whose row cannot be written is recorded with why, and the days after it are still worked out", async () => {
    const sql = (ctx as { storage: { sql: { exec: (q: string, ...b: unknown[]) => unknown } } }).storage.sql;
    const exec = sql.exec.bind(sql);
    let thrown = 0;
    sql.exec = (q: string, ...b: unknown[]) => {
      if (q.startsWith("INSERT INTO past_calls") && b[1] === iso(DAYS[1]!) && !thrown++) throw new Error("string or blob too big");
      return exec(q, ...b);
    };
    await send();
    await workOut();
    expect(thrown).toBe(2);
    expect(rows().map((r) => [r.day, r.n, r.why])).toEqual(DAYS.map((d) => (d === DAYS[1] ? [iso(d), 0, "not stored: string or blob too big"] : [iso(d), expected(d).length, null])));
  });
});

describe("what the rules are given for a day", () => {
  const d = DAYS[1]!;
  const own = [batches.filter((b) => dayOf(b) === d).map((b) => JSON.stringify(b)).join("\n")];
  const at = (t: number, n = 1) => JSON.stringify({ ...batches[0]!, slots: [{ t, dec: Array.from({ length: n }, () => ({ df: 1, snr: -1, dt: 0, msg: "CQ Q0BAA EM12" })) }] });

  it("of the days either side, only the slots within an hour of the day", () => {
    const text = [at(d * 86_400 - 3601), at(d * 86_400 - 3600), at((d + 1) * 86_400 + 3599), at((d + 1) * 86_400 + 3600)].join("\n");
    expect(edgeLines(text, d * 86_400).lines.map((l) => (JSON.parse(l) as Batch).slots[0]!.t)).toEqual([d * 86_400 - 3600, (d + 1) * 86_400 + 3599]);
  });

  it("a day either side that left decodes out is short, even when no batch of it has a slot in the hour read", () => {
    // The Companion puts the day's `left` on every batch: all of the hour may have been left out.
    const far = JSON.stringify({ ...JSON.parse(at(d * 86_400 - 5 * 3600)), left: 2 });
    expect(edgeLines([far, at(d * 86_400 - 60)].join("\n"), d * 86_400).short).toBe(true);
    expect(edgeLines([at(d * 86_400 - 5 * 3600), at(d * 86_400 - 60)].join("\n"), d * 86_400).short).toBe(false);
  });

  it("the size cap counts what is read of the days either side too", () => {
    expect("input" in dayInput(own, [])).toBe(true);
    const big = at(d * 86_400 - 60, 150);
    const edges = edgeLines(Array.from({ length: Math.ceil(PAST_CALLS_MAX_INPUT / big.length) + 1 }, () => big).join("\n"), d * 86_400).lines;
    expect(dayInput(own, edges)).toEqual({ why: "too large" });
  });

  it("a day with no transmission needs no rules", () => {
    const quiet = [JSON.stringify({ ...batches[0]!, slots: [{ t: d * 86_400, dec: [] }] })];
    expect(dayInput(quiet, [])).toEqual({ tx: 0 });
  });
});

describe("promise 6: the operator's copy includes them; the owner's count", () => {
  it("GET /v0/export carries pastCalls, by base callsign", async () => {
    await send();
    await workOut();
    expect(await exported("Q0AAA/P")).toEqual(ALL);
  });

  it("GET /v0/past-calls gives the owner the counts, and no one else", async () => {
    await send();
    expect(await owner("GET", "/v0/past-calls").then((r) => r.json())).toEqual({ operators: 0, days: 0, waiting: DAYS.length + 2, notWorkedOut: {}, calls: 0, contacts: 0 });
    await workOut();
    expect(await owner("GET", "/v0/past-calls").then((r) => r.json())).toEqual({ operators: 1, days: DAYS.length, waiting: 0, notWorkedOut: {}, calls: ALL.length, contacts: ALL.filter((c) => c.ok).length });
    const anyone = await worker.fetch(new Request("https://api.example/v0/past-calls"), env as never);
    expect(anyone.status).toBe(401);
    expect(anyone.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("promise 7: a day's working-out stays inside the Durable Object's limits", () => {
  it("a day at the size cap: under 10 s and 100 MB of WebAssembly memory (30 s of CPU and 128 MB are the limits)", async () => {
    // A busy day near the cap: the fixture's day, and from 00:30 to 11:55, when the fixture is
    // quiet, 80 other stations' decodes in every slot on the same band.
    const d = DAYS[1]!;
    const dec = Array.from({ length: 80 }, (_, i) => ({ df: 200 + 40 * i, snr: -10, dt: 0.1, msg: `CQ Q0B${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + ((i * 7) % 26))} EM12` }));
    const own = batches.filter((b) => dayOf(b) === d);
    const busy: Batch[] = [];
    const per = JSON.stringify({ ...own[0]!, slots: Array.from({ length: 40 }, (_, j) => ({ t: d * 86_400 + j * 30, dec })) }).length;
    for (let k = 0; busy.length * per < PAST_CALLS_MAX_INPUT * 0.95 - 200_000; k++) {
      busy.push({ ...own[0]!, slots: Array.from({ length: 40 }, (_, j) => ({ t: d * 86_400 + 1800 + (k * 40 + j) * 15, dec })) });
    }
    expect(busy.at(-1)!.slots.at(-1)!.t).toBeLessThan(d * 86_400 + 11 * 3600 + 55 * 60);
    await send("?fmt=2", (b) => b, DAYS.filter((x) => x !== d));
    const body = gzipSync([...own, ...busy].map((l) => JSON.stringify(l)).join("\n") + "\n");
    const r = await heardHistoryRoute(new Request("https://api.example/v0/heard/history?fmt=2", { method: "POST", body, headers: { "osn-install-key": KEY } }), env as never);
    expect(r.status, await r.clone().text()).toBe(200);
    const real = WebAssembly.instantiate.bind(WebAssembly) as (m: WebAssembly.Module, i: object) => Promise<WebAssembly.Instance>;
    // Every day's instance: the busy day's memory is the largest (memory never shrinks).
    const memories: WebAssembly.Memory[] = [];
    vi.spyOn(WebAssembly, "instantiate").mockImplementation((async (m: WebAssembly.Module, i: object) => {
      const instance = await real(m, i);
      memories.push(instance.exports.memory as WebAssembly.Memory);
      return instance;
    }) as never);
    // Each alarm timed: the slowest is the one that worked out the busy day.
    let ms = 0;
    for (let i = 0; i < 20 && todo(); i++) {
      vi.setSystemTime(Math.max(Date.now(), alarm!));
      alarm = null;
      const started = performance.now();
      await heard.alarm();
      ms = Math.max(ms, performance.now() - started);
    }
    const row = rows().find((x) => x.day === iso(d));
    expect(row).toMatchObject({ why: null, n: expected(d).length });
    const most = Math.max(...memories.map((m) => m.buffer.byteLength));
    expect(memories).toHaveLength(DAYS.length);
    expect(most).toBeLessThan(100 * 1024 * 1024);
    expect(ms).toBeLessThan(10_000);
    console.log(`past calls, a day of ${(busy.length * per / 1e6).toFixed(1)} MB: ${ms.toFixed(0)} ms, ${(most / 1048576).toFixed(0)} MB of WebAssembly memory`);
  });
});

describe("the .wasm the server deploys", () => {
  it("is built by the toolchain CI proves it with", () => {
    const ci = new Set([...readFileSync(".github/workflows/ci.yml", "utf8").matchAll(/dtolnay\/rust-toolchain@([\d.]+)/g)].map((m) => m[1]));
    expect(ci.size).toBe(1);
    expect(readFileSync("tools/build-replay-wasm.sh", "utf8")).toMatch(new RegExp(`^toolchain=${[...ci][0]!.replaceAll(".", "\\.")}$`, "m"));
    // dtolnay/rust-toolchain@1.92 installs it as "1.92.0", not by the name the script asks
    // for: each job that builds the .wasm (the server's tests and dry run, the libraries' check)
    // installs that name with the target.
    const jobs = readFileSync(".github/workflows/ci.yml", "utf8").split(/^  (?=\w[\w-]*:$)/m).slice(1);
    const building = jobs.filter((j) => /vitest run|wrangler deploy|build-replay-wasm/.test(j));
    expect(building.map((j) => j.split(":")[0])).toEqual(["server", "libraries"]);
    for (const j of building) expect(j).toContain(`run: rustup toolchain install ${[...ci][0]} --profile minimal --target wasm32-unknown-unknown`);
  });

  it("holds no path of the machine that built it", () => {
    // Every source path in it is relative, Rust's own (/rustc/<commit>, /rust/deps) or one the
    // build script wrote in place of a local folder.
    const text = new TextDecoder("latin1").decode(readFileSync("build/osn-replay.wasm"));
    const paths = [...text.matchAll(/[\x21-\x7e]*\.rs\b/g)].map((m) => m[0]);
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) expect(p).toMatch(/^(?:\/rustc\/[0-9a-f]{40}\/|\/rust\/deps\/|\/cargo\/registry\/|\/rustup\/|\/target\/|\/osn\/|~\/|library\/|crates\/|src\/)/);
    for (const p of ["/home/", "/Users/", "/root/", ".cargo/", ".rustup/"]) expect(text.includes(p), p).toBe(false);
  });
});
