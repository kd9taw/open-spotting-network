// The developer portal's server side: counts by program, /v0/programs, /v0/check, CORS
// and Retry-After, through the routes against a real SQLite.

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Outcomes } = await import("../src/outcomes");
const { default: worker } = await import("../src/index");

const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const TOKEN = "owner-token";
let db: DatabaseSync;
let outcomes: InstanceType<typeof Outcomes>;
let env: Env;
let builds = 0;
/** How many times the programs reply has been built from the tables. */
const built = () => builds;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // 2027-01-15T08:00:00Z, the start of an hour.
  vi.setSystemTime(Date.UTC(2027, 0, 15, 8));
  db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      if (/^\s*SELECT[\s\S]*FROM program_totals/.test(query)) builds++;
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const ctx = {
    storage: { sql, transactionSync: <T>(f: () => T) => f(), sync: async () => {}, getAlarm: async () => null, setAlarm: async () => {} },
    blockConcurrencyWhile: (f: () => Promise<void>) => f(),
  };
  outcomes = new Outcomes(ctx as never, {} as never);
  env = {
    OUTCOMES: { getByName: () => outcomes },
    BRIDGE: { getByName: () => ({ hearsYou: async () => [], status: async () => ({ ok: true }) }) },
    QUERY_TOKEN: TOKEN,
  } as unknown as Env;
});

afterEach(() => vi.useRealTimers());

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const nowS = () => Math.floor(Date.now() / 1000);
let n = 0;
const record = (over: Record<string, unknown> = {}) => ({
  v: 1, kind: "call", call: "W9XYZ", app: "nexus/1.2.3", t: nowS() - 60 - (++n % 1000), band: "20m", mode: "FT8",
  me: "EN52", dx: "QA1XYZ", snr: -14, snrAge: 30, ntx: 4, init: "me", p: null, shown: null, ok: true, logged: true, ...over,
});
const station = (over: Record<string, unknown> = {}) => ({ v: 1, call: "W9XYZ", powerW: 100, antenna: null, grid: "EN52", ...over });
const ask = (over: Record<string, unknown> = {}) => ({ v: 1, call: "W9XYZ", grid: "EN52", band: "20m", mode: "FT8", targets: ["QA1XYZ"], keep: true, ...over });

function send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return worker.fetch(
    new Request(`https://api.example${path}`, {
      method,
      headers: { "cf-connecting-ip": "203.0.113.7", ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
    env,
  );
}
const post = (path: string, body: unknown, ua?: string) => send("POST", path, body, ua ? { "user-agent": ua } : {});
const owner = (method: string, path: string) => send(method, path, undefined, { authorization: `Bearer ${TOKEN}` });

/** The counter rows, without the day. */
const counted = () =>
  db.prepare("SELECT program, version, kind, result, test, n FROM program_days ORDER BY program, version, kind, result, test").all() as {
    program: string; version: string; kind: string; result: string; test: number; n: number;
  }[];
const programs = async () => {
  const r = await send("GET", "/v0/programs");
  expect(r.status).toBe(200);
  return r.json() as Promise<any>;
};

describe("counting by program", () => {
  it("counts each outcome record by its own app, accepted or refused by field", async () => {
    const r = await post("/v0/outcome", { records: [record(), record({ app: "WSJT-X/2.7.0" }), record({ band: "" }), record({ call: "w9xyz" })] });
    expect(r.status).toBe(200);
    expect(counted()).toEqual([
      { program: "nexus", version: "1.2.3", kind: "outcome", result: "accepted", test: 0, n: 1 },
      { program: "nexus", version: "1.2.3", kind: "outcome", result: "refused:band", test: 0, n: 1 },
      { program: "nexus", version: "1.2.3", kind: "outcome", result: "refused:call", test: 0, n: 1 },
      { program: "wsjt-x", version: "2.7.0", kind: "outcome", result: "accepted", test: 0, n: 1 },
    ]);
  });

  it("counts station, score and check calls, from the app field", async () => {
    expect((await post("/v0/station", station({ app: "fldigi/3.1" }))).status).toBe(204);
    expect((await post("/v0/station", station({ app: "fldigi/3.1", grid: "XX" }))).status).toBe(400);
    expect((await post("/v0/score", ask({ app: "fldigi/3.1" }))).status).toBe(200);
    expect((await post("/v0/score", ask({ app: "fldigi/3.1", mode: "SSB" }))).status).toBe(400);
    expect((await post("/v0/check", { records: [record({ app: "fldigi/3.1" }), record({ app: "fldigi/3.1", ntx: 1 })] })).status).toBe(200);
    expect(counted()).toEqual([
      { program: "fldigi", version: "3.1", kind: "check", result: "accepted", test: 0, n: 1 },
      { program: "fldigi", version: "3.1", kind: "check", result: "refused:ntx", test: 0, n: 1 },
      { program: "fldigi", version: "3.1", kind: "score", result: "accepted", test: 0, n: 1 },
      { program: "fldigi", version: "3.1", kind: "score", result: "refused:mode", test: 0, n: 1 },
      { program: "fldigi", version: "3.1", kind: "station", result: "accepted", test: 0, n: 1 },
      { program: "fldigi", version: "3.1", kind: "station", result: "refused:grid", test: 0, n: 1 },
    ]);
  });

  // A score request's app is kept with the server's copy (test/owner-reads.test.ts); a station's is not.
  it("does not store the app field of a station request", async () => {
    await post("/v0/station", station({ app: "fldigi/3.1" }));
    const stations = await (await owner("GET", "/v0/stations")).json() as any[];
    expect(stations).toHaveLength(1);
    expect(JSON.stringify(stations)).not.toContain("fldigi");
  });

  it("refuses an app field that is not 1 to 40 printable characters, as for outcomes", async () => {
    const r = await post("/v0/station", station({ app: "x".repeat(41) }));
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ why: "app: must be null or 1 to 40 printable characters" });
  });

  it("lets the app field win over the User-Agent, and falls back to the User-Agent without one", async () => {
    await post("/v0/score", ask({ app: "Fldigi/3.1" }), "jtdx/9.9");
    await post("/v0/score", ask(), "JTDX/2.2.159");
    await post("/v0/station", station(), "osn-companion/0.1.2");
    expect(counted().map((c) => [c.program, c.version, c.kind])).toEqual([
      ["fldigi", "3.1", "score"],
      ["jtdx", "2.2.159", "score"],
      ["osn-companion", "0.1.2", "station"],
    ]);
  });

  it("counts no name, or one not in name/version form, as unknown", async () => {
    await post("/v0/score", ask({ app: "My Logger 3" }));
    await post("/v0/score", ask(), "Mozilla/5.0 (X11; Linux x86_64)");
    await post("/v0/score", ask());
    expect(counted()).toEqual([{ program: "unknown", version: "-", kind: "score", result: "accepted", test: 0, n: 3 }]);
  });

  it("counts every name not on the list under other, with version -", async () => {
    for (const app of ["k1abc/1", "kd9taw-/1", "logger/3.1", "q1aw.k1abc/2", `${"a".repeat(25)}/1`]) await post("/v0/score", ask({ app }));
    await post("/v0/score", ask(), "some.client/1.0");
    expect(counted().map((c) => [c.program, c.version, c.n])).toEqual([["other", "-", 6]]);
  });

  it("counts the listed callsign-shaped names under their names", async () => {
    for (const app of ["js8call/2.2.0", "N1MM/1.0"]) await post("/v0/score", ask({ app }));
    expect(counted().map((c) => [c.program, c.version, c.n])).toEqual([["js8call", "2.2.0", 1], ["n1mm", "1.0", 1]]);
  });

  // Decision 207 (the owner, 2026-12-16): jimmynext is listed, on equal terms.
  it("counts jimmynext under its own name, as it sends it, and near names still as other", async () => {
    await post("/v0/outcome", { records: [record({ app: "jimmynext/2.0.94" }), record({ app: "jimmynext/2.0.95" })] });
    await post("/v0/score", ask({ app: "jimmynext/2.0.95" }));
    await post("/v0/score", ask({ app: "jimmy/2.0.95" }));
    await post("/v0/score", ask({ app: "jimmynext2/2.0.95" }));
    await post("/v0/outcome", { records: [record()] });
    expect(counted().map((c) => [c.program, c.version, c.kind, c.n])).toEqual([
      ["jimmynext", "2.0.94", "outcome", 1],
      ["jimmynext", "2.0.95", "outcome", 1],
      ["jimmynext", "2.0.95", "score", 1],
      ["nexus", "1.2.3", "outcome", 1],
      ["other", "-", "score", 2],
    ]);
  });

  // The OSN Companion 0.1.0 to 0.2.2 put companion/<version> in its records' app field.
  it("counts the Companion's old name, companion, as osn-companion", async () => {
    await post("/v0/outcome", { records: [record({ app: "companion/0.2.2" }), record({ app: "Companion/0.1.2+dxcall" })] });
    await post("/v0/outcome", { records: [record({ app: "osn-companion/0.2.3" })] });
    expect(counted().map((c) => [c.program, c.version, c.n])).toEqual([["osn-companion", "-", 1], ["osn-companion", "0.2.2", 1], ["osn-companion", "0.2.3", 1]]);
  });

  it("counts a version that does not look like one as -, keeping the program", async () => {
    for (const v of ["K1ABC", "v1", "1.2.3.4.5", "2.6-KD9TAW", "1-EN52wa", "2.0-rc.1", "12345", "2.0+build7", "1.0-beta1234"]) await post("/v0/score", ask({ app: `jtdx/${v}` }));
    for (const v of ["1", "1.2.3.4", "2.0-rc1", "2.0-beta", "3.1-alpha12"]) await post("/v0/score", ask({ app: `jtdx/${v}` }));
    expect(counted().map((c) => [c.program, c.version, c.n])).toEqual([
      ["jtdx", "-", 9], ["jtdx", "1", 1], ["jtdx", "1.2.3.4", 1], ["jtdx", "2.0-beta", 1], ["jtdx", "2.0-rc1", 1], ["jtdx", "3.1-alpha12", 1],
    ]);
  });

  it("counts whole-body refusals once: not a list, over the limit", async () => {
    await post("/v0/outcome", { records: "no" }, "jtdx/1");
    for (let i = 0; i < 21; i++) await post("/v0/station", station({ powerW: i + 1 }), "jtdx/1");
    expect(counted().map((c) => [c.kind, c.result, c.n])).toEqual([
      ["outcome", "refused:records", 1],
      ["station", "accepted", 20],
      ["station", "refused:limit", 1],
    ]);
  });

  it("does no work for a body it cannot read: too big or not JSON", async () => {
    const touched: string[] = [];
    env = { ...env, OUTCOMES: { getByName: () => new Proxy({}, { get: (_, k) => { touched.push(String(k)); return () => { throw new Error("reached the object"); }; } }) } } as unknown as Env;
    expect((await post("/v0/outcome", "{nope", "jtdx/1")).status).toBe(400);
    expect((await post("/v0/station", "x".repeat(70 * 1024), "jtdx/1")).status).toBe(413);
    expect((await post("/v0/check", "{nope")).status).toBe(400);
    expect(touched).toEqual([]);
  });

  it("counts a field the client made up without its name", async () => {
    await post("/v0/score", ask({ K1SECRET: 1 }));
    expect(counted().map((c) => c.result)).toEqual(["refused:unknown-field"]);
  });

  it("counts Q0TEST, portable or not, as a test", async () => {
    await post("/v0/outcome", { records: [record({ call: "Q0TEST" }), record({ call: "Q0TEST/P", band: "" })] });
    await post("/v0/score", ask({ call: "Q0TEST" }));
    expect(counted().map((c) => [c.kind, c.result, c.test])).toEqual([
      ["outcome", "accepted", 1],
      ["outcome", "refused:band", 1],
      ["score", "accepted", 1],
    ]);
  });

  it("counts at most 20 versions of a program a day, the rest as other", async () => {
    await outcomes.addOutcomes(Array.from({ length: 23 }, (_, i) => record({ app: `jtdx/1.${i}` })), "203.0.113.7");
    const rows = counted();
    expect(rows).toHaveLength(21);
    expect(rows.find((c) => c.version === "other")!.n).toBe(3);
    // A version already seen today is still counted under itself.
    await outcomes.addOutcomes([record({ app: "jtdx/1.3" })], "203.0.113.7");
    expect(counted().find((c) => c.version === "1.3")!.n).toBe(2);
  });

  it("counts an exact repeat as repeat, while the reply still says accepted", async () => {
    const one = record();
    for (const body of [[one], [one, one], [one]]) {
      expect(await (await post("/v0/outcome", { records: body })).json()).toEqual({ accepted: body.length, refused: [] });
    }
    expect(counted().map((c) => [c.result, c.n])).toEqual([["accepted", 1], ["repeat", 3]]);
  });

  it("counts a repeat against the hour's allowance", async () => {
    const one = record();
    for (let i = 0; i < 4; i++) await post("/v0/outcome", { records: Array.from({ length: 50 }, () => one) });
    const r = await post("/v0/outcome", { records: [record()] });
    expect(r.status).toBe(429);
  });

  it("never counts a check as a repeat", async () => {
    const one = record();
    await post("/v0/check", { records: [one, one] });
    await post("/v0/check", { records: [one] });
    expect(counted().map((c) => [c.kind, c.result, c.n])).toEqual([["check", "accepted", 3]]);
  });
});

describe("GET /v0/programs", () => {
  /** `k` accepted outcome records from `app`. */
  const accepted = async (app: string, k: number, call = "W9XYZ") => {
    for (let i = 0; i < k; i += 50) {
      const r = await post("/v0/outcome", { records: Array.from({ length: Math.min(50, k - i) }, () => record({ app, call })) });
      expect((await r.json() as any).accepted).toBe(Math.min(50, k - i));
    }
  };
  /** Past the five minutes the built reply is held. */
  const fresh = () => later(300_001);

  it("lists a program once it has 20 distinct accepted records that are not tests", async () => {
    await accepted("jtdx/1", 18);
    await accepted("jtdx/1", 30, "Q0TEST");
    const one = record({ app: "jtdx/1" });
    for (let i = 0; i < 10; i++) await post("/v0/outcome", { records: [one] });
    // 18 + 1 distinct: the nine repeats do not count.
    expect((await programs()).programs).toEqual([]);
    await accepted("jtdx/1", 1);
    fresh();
    expect((await programs()).programs.map((p: any) => p.program)).toEqual(["jtdx"]);
  });

  it("answers in the agreed shape, sorted by the last 30 days' accepted records", async () => {
    await accepted("wsjt-x/2.0", 40);
    later(31 * 86_400_000);
    await accepted("wsjt-x/2.1", 5);
    await accepted("gridtracker/0.9", 20);
    // Refused, test, score and check rows never reach `versions`.
    await post("/v0/outcome", { records: [record({ app: "gridtracker/1.1", band: "" })] });
    await accepted("gridtracker/1.2", 2, "Q0TEST");
    await post("/v0/score", ask({ app: "gridtracker/1.0" }));
    await post("/v0/check", { records: [record({ app: "gridtracker/1.3", mode: "x" })] });
    await accepted("mshv/1", 3);
    const r = await send("GET", "/v0/programs");
    expect(r.headers.get("cache-control")).toBe("public, max-age=300");
    const body = await r.json() as any;
    const zero = { accepted: 0, refused: {} };
    expect(body).toEqual({
      asOf: nowS(),
      floor: 20,
      note: "Program names are stated by the sender and are not verified.",
      programs: [
        {
          program: "gridtracker", lastSeen: "2027-02-15", versions: ["0.9"],
          last30: { outcome: { accepted: 20, refused: { band: 1 } }, station: zero, score: { accepted: 1, refused: {} }, check: { accepted: 0, refused: { mode: 1 } } },
          allTime: { outcome: { accepted: 20, refused: { band: 1 } }, station: zero, score: { accepted: 1, refused: {} }, check: { accepted: 0, refused: { mode: 1 } } },
          test: { outcome: { accepted: 2, refused: {} }, station: zero, score: zero, check: zero },
        },
        {
          program: "wsjt-x", lastSeen: "2027-02-15", versions: ["2.1", "2.0"],
          last30: { outcome: { accepted: 5, refused: {} }, station: zero, score: zero, check: zero },
          allTime: { outcome: { accepted: 45, refused: {} }, station: zero, score: zero, check: zero },
          test: { outcome: zero, station: zero, score: zero, check: zero },
        },
      ],
    });
  });

  it("lists at most the 10 most recent versions", async () => {
    for (let v = 0; v < 12; v++) {
      await accepted(`jtdx/${v}`, 2);
      later(86_400_000);
    }
    expect((await programs()).programs[0].versions).toEqual(["11", "10", "9", "8", "7", "6", "5", "4", "3", "2"]);
  });

  it("lists unknown and other like any program once over the floor", async () => {
    await accepted("not a name", 20);
    await accepted("logger/1", 21);
    expect((await programs()).programs.map((p: any) => [p.program, p.versions])).toEqual([["other", ["-"]], ["unknown", ["-"]]]);
  });

  it("builds the reply once in five minutes", async () => {
    await accepted("jtdx/1", 20);
    const before = built();
    const [a, b] = [await programs(), await programs()];
    expect(a).toEqual(b);
    expect(built() - before).toBe(1);
    fresh();
    await programs();
    expect(built() - before).toBe(2);
  });

  it("keeps a day's counts 31 days, and the all-time figures after", async () => {
    await accepted("jtdx/1", 20);
    later(32 * 86_400_000);
    await outcomes.alarm();
    expect(counted()).toEqual([]);
    const [p] = (await programs()).programs;
    // Versions come from the day's counts only, so none is left.
    expect([p.program, p.allTime.outcome.accepted, p.last30.outcome.accepted, p.versions]).toEqual(["jtdx", 20, 0, []]);
  });

  it("keeps the all-time table at a fixed size however many versions are sent", async () => {
    const totalRows = () => (db.prepare("SELECT COUNT(*) AS n FROM program_totals").get() as { n: number }).n;
    let first = 0;
    for (let d = 0; d < 40; d++) {
      await outcomes.addOutcomes(Array.from({ length: 25 }, (_, i) => record({ app: `jtdx/1.${d}.${i}` })), "203.0.113.7");
      await outcomes.alarm();
      if (d === 0) first = totalRows();
      later(86_400_000);
    }
    expect(first).toBeGreaterThan(0);
    expect(totalRows()).toBe(first);
    // 40 simulated days of alarms: about 1.6 s on a desktop, over 5 s on a busy CI runner. Cut off
    // at the default 5 s, its loop kept moving the shared clock and broke the next test's hour.
  }, 30_000);

  it("holds no callsign, locator or address", async () => {
    const odd = { call: "ZD8ODDCALL", dx: "VP8WEIRDDX", me: "IO91" };
    await post("/v0/outcome", { records: Array.from({ length: 25 }, () => record({ app: "jtdx/1", ...odd })) });
    await post("/v0/station", station({ call: "ZD8ODDCALL", grid: "IO91wm", app: "jtdx/1" }));
    await post("/v0/score", ask({ call: "ZD8ODDCALL", grid: "IO91wm", targets: ["VP8WEIRDDX"], app: "jtdx/1" }));
    await post("/v0/outcome", { records: Array.from({ length: 25 }, () => record({ app: "k1abc/1" })) });
    await post("/v0/outcome", { records: Array.from({ length: 25 }, () => record({ app: "jtdx/1-K1ABC" })) });
    const text = await (await send("GET", "/v0/programs")).text();
    expect(JSON.parse(text).programs.map((p: any) => p.program)).toEqual(["jtdx", "other"]);
    for (const s of ["ZD8ODDCALL", "VP8WEIRDDX", "IO91", "K1ABC", "203.0.113.7"]) expect(text.toUpperCase()).not.toContain(s);
    // Nor the day's marker of the address.
    const marker = (await (await owner("GET", "/v0/outcomes")).json() as any[])[0].from;
    expect(text).not.toContain(marker);
  });

  it("never lists a punctuated or run-on name, in any case", async () => {
    for (const name of ["kd9taw-", "kd9taw-en52", "q1aw.k1abc", "kd9tawen52wa"]) await accepted(`${name}/1`, 21);
    const text = (await (await send("GET", "/v0/programs")).text()).toUpperCase();
    for (const s of ["KD9TAW", "EN52", "Q1AW", "K1ABC"]) expect(text).not.toContain(s);
  });
});

describe("POST /v0/check", () => {
  it("answers as /v0/outcome would, and stores nothing", async () => {
    const body = { records: [record(), record({ band: "" })] };
    const checked = await post("/v0/check", body);
    expect(checked.status).toBe(200);
    expect(await checked.json()).toEqual({ accepted: 1, refused: [{ i: 1, why: "band: must be 1 to 8 printable characters" }] });
    expect(db.prepare("SELECT COUNT(*) AS n FROM outcome_rows").get()).toEqual({ n: 0 });
    const sent = await post("/v0/outcome", body);
    expect(await sent.json()).toEqual({ accepted: 1, refused: [{ i: 1, why: "band: must be 1 to 8 printable characters" }] });
    expect(db.prepare("SELECT COUNT(*) AS n FROM outcome_rows").get()).toEqual({ n: 1 });
  });

  it("refuses a body as /v0/outcome does", async () => {
    for (const body of [{ records: "no" }, { records: Array.from({ length: 51 }, () => record()) }]) {
      const [a, b] = [await post("/v0/check", body), await post("/v0/outcome", body)];
      expect([a.status, await a.json()]).toEqual([b.status, await b.json()]);
    }
  });

  it("has its own hourly allowance, so checking does not use up sending", async () => {
    const batch = () => ({ records: Array.from({ length: 50 }, () => record()) });
    for (let i = 0; i < 4; i++) expect((await post("/v0/check", batch())).status).toBe(200);
    const over = await post("/v0/check", batch());
    expect(over.status).toBe(429);
    expect((await over.json() as any).why).toBe("limit: 200 records an hour from one callsign at one address");
    for (let i = 0; i < 4; i++) expect((await post("/v0/outcome", batch())).status).toBe(200);
    expect((await post("/v0/outcome", batch())).status).toBe(429);
  });
});

describe("CORS on the public calls", () => {
  const routes: [string, string][] = [
    ["/health", "GET"], ["/status", "GET"], ["/v0/outcome", "POST"], ["/v0/station", "POST"],
    ["/v0/score", "POST"], ["/v0/check", "POST"], ["/v0/programs", "GET"],
  ];

  it("answers a preflight with 204 and the route's method", async () => {
    for (const [path, method] of routes) {
      const r = await send("OPTIONS", path, undefined, { origin: "https://example.org", "access-control-request-method": method });
      expect(r.status).toBe(204);
      expect(Object.fromEntries([...r.headers].filter(([k]) => k.startsWith("access-control")))).toEqual({
        "access-control-allow-origin": "*",
        "access-control-allow-methods": method,
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "86400",
      });
    }
  });

  it("allows any origin on every answer, a 400 and a 429 included, without credentials", async () => {
    for (const [path, method] of routes) {
      const r = await send(method, path, method === "POST" ? {} : undefined);
      expect(r.headers.get("access-control-allow-origin")).toBe("*");
      expect(r.headers.get("access-control-allow-credentials")).toBeNull();
    }
    const bad = await post("/v0/score", { v: 2 });
    expect(bad.status).toBe(400);
    expect(bad.headers.get("access-control-allow-origin")).toBe("*");
    for (let i = 0; i < 20; i++) await post("/v0/station", station({ powerW: i + 1 }));
    const over = await post("/v0/station", station());
    expect(over.status).toBe(429);
    expect(over.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("gives the owner's routes none, and still refuses their preflight", async () => {
    for (const path of ["/v0/outcomes", "/v0/stations", "/v0/scores", "/v0/removal", "/v0/removals", "/v0/export", "/heard", "/capture"]) {
      const asked = await send("OPTIONS", path, undefined, { origin: "https://example.org" });
      expect(asked.status).toBeGreaterThanOrEqual(400);
      expect([...asked.headers.keys()].filter((k) => k.startsWith("access-control"))).toEqual([]);
    }
    const read = await owner("GET", "/v0/stations");
    expect(read.status).toBe(200);
    expect([...read.headers.keys()].filter((k) => k.startsWith("access-control"))).toEqual([]);
  });
});

describe("Retry-After", () => {
  it("says how many seconds until the hour's counts start again, on every 429", async () => {
    later(1000 * 1000);
    for (let i = 0; i < 20; i++) await post("/v0/station", station({ powerW: i + 1 }));
    const station429 = await post("/v0/station", station());
    expect(station429.status).toBe(429);
    expect(station429.headers.get("retry-after")).toBe("2600");

    for (let i = 0; i < 240; i++) await post("/v0/score", ask());
    const score429 = await post("/v0/score", ask());
    expect([score429.status, score429.headers.get("retry-after")]).toEqual([429, "2600"]);

    later(500);
    const batch = () => ({ records: Array.from({ length: 50 }, () => record()) });
    for (let i = 0; i < 4; i++) await post("/v0/outcome", batch());
    const outcome429 = await post("/v0/outcome", batch());
    // Part of a second left over rounds up.
    expect([outcome429.status, outcome429.headers.get("retry-after")]).toEqual([429, "2600"]);
    expect((await post("/v0/score", { v: 2 })).headers.get("retry-after")).toBeNull();
  });

  it("is exposed to browser programs on every public 429, check included", async () => {
    for (let i = 0; i < 20; i++) await post("/v0/station", station({ powerW: i + 1 }));
    for (let i = 0; i < 240; i++) await post("/v0/score", ask());
    const batch = () => ({ records: Array.from({ length: 50 }, () => record()) });
    for (let i = 0; i < 4; i++) await post("/v0/outcome", batch());
    // Checking has its own allowance.
    for (let i = 0; i < 4; i++) await post("/v0/check", batch());
    for (const path of ["/v0/station", "/v0/score", "/v0/outcome", "/v0/check"]) {
      const r = await post(path, path === "/v0/station" ? station() : path === "/v0/score" ? ask() : batch());
      expect([path, r.status]).toEqual([path, 429]);
      expect(r.headers.get("retry-after")).not.toBeNull();
      expect([path, r.headers.get("access-control-expose-headers")]).toEqual([path, "Retry-After"]);
    }
  });
});
