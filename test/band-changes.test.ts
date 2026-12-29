// Band-change records (kind "qsy") were withdrawn on 2026-12-15: one sent to POST /v0/outcome
// is answered as before and nothing of it is stored, and the rows stored before are deleted by
// the hourly alarm, which leaves everything else as it was. Through the routes and the alarm,
// against a real SQLite.

import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { analyse } from "../src/gate0";
import { canonical } from "../src/intake";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Outcomes } = await import("../src/outcomes");
const { default: worker } = await import("../src/index");
const { FeedBridge } = await import("../src/feed-bridge");
const { refreshDxcc } = await import("../src/dxcc-next");
const { INPUTS, keyParts } = await import("../src/dxcc");

const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const HOUR = 3_600_000, DAY = 24 * HOUR;
const START = 1_800_000_000_000; // 2027-01-15T08:00:00Z
const TOKEN = "owner-token";
let db: DatabaseSync;
let outcomes: InstanceType<typeof Outcomes>;
let env: Env;
/** A fault to inject: called before each query, it may throw. */
let fault: ((query: string) => void) | null;

/** The object on the database as it stands: again after a restart or a deploy. */
function open() {
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      fault?.(query);
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const ctx = {
    storage: { sql, transactionSync: <T>(f: () => T) => f(), sync: async () => {}, getAlarm: async () => null, setAlarm: async () => {} },
    blockConcurrencyWhile: <T>(f: () => Promise<T>) => f(),
  };
  outcomes = new Outcomes(ctx as never, {} as never);
  env = {
    OUTCOMES: { getByName: () => outcomes },
    BRIDGE: { getByName: () => ({ hearsYou: async () => [], stats: async () => ({ asOf: 0 }) }) },
    QUERY_TOKEN: TOKEN,
    CONTACT_CURVE: "",
  } as unknown as Env;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START + 10 * 60_000);
  vi.stubGlobal("caches", { default: { match: async () => undefined, put: async () => {} } });
  db = new DatabaseSync(":memory:");
  fault = null;
  open();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const nowS = () => Math.floor(Date.now() / 1000);
const call = (over: Record<string, unknown> = {}) => ({
  v: 1, kind: "call", call: "Q0AAA", app: "osn-companion/0.2.3", t: nowS() - 60, band: "20m", mode: "FT8",
  me: "EN52", dx: "Q1DX", snr: -14, snrAge: 30, ntx: 4, init: "me", p: null, shown: null, ok: true, logged: true, ...over,
});
const qsy = (over: Record<string, unknown> = {}) => ({
  v: 1, kind: "qsy", call: "Q0BBB", app: "example-logger/1.0", t: nowS() - 900, band: "17m", mode: "FT8",
  me: "EN52", dx: "Q2DX", surface: "needed", rule: "nearRx", p: null, shown: null, decoded: true, ok: false, logged: false, ...over,
});
const post = async (path: string, records: unknown, ip = "203.0.113.7") => {
  const r = await worker.fetch(new Request(`https://api.example${path}`, { method: "POST", headers: { "cf-connecting-ip": ip, "user-agent": "example-logger/1.0" }, body: JSON.stringify({ records }) }), env);
  return { status: r.status, text: await r.text() };
};
const get = async (path: string) => (await worker.fetch(new Request(`https://api.example${path}`, { headers: { authorization: `Bearer ${TOKEN}` } }), env)).text();
/** Every row of every table, but the day's salt, which any request makes and which names nobody. */
const tables = (except: string[] = []) =>
  Object.fromEntries(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[])
      .map((t) => t.name)
      .filter((t) => t !== "salts" && !except.includes(t))
      .map((t) => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]),
  );
const kinds = () => (db.prepare("SELECT record ->> 'kind' AS kind, COUNT(*) AS n FROM outcome_rows GROUP BY 1 ORDER BY 1").all() as { kind: string; n: number }[]).map((r) => [r.kind, r.n]);
/** A row as the server stored one before the kind was withdrawn. */
const storeOld = (record: object, id: number | null = null) =>
  void db.prepare("INSERT INTO outcome_rows (id, at, sender, record) VALUES (?, ?, 'old', ?)").all(id, Date.now(), canonical(record as never));

describe("a band-change record sent in", () => {
  it.each(["/v0/outcome", "/v0/check"])("is answered as before on %s and leaves nothing in any table", async (path) => {
    const before = tables();
    expect(await post(path, [qsy()])).toEqual({ status: 200, text: '{"accepted":1,"refused":[]}' });
    expect(await post(path, [qsy(), qsy({ call: "Q0TEST" })])).toEqual({ status: 200, text: '{"accepted":2,"refused":[]}' });
    expect(tables()).toEqual(before);
  });

  it("in a batch with calls leaves the calls stored and counted as if sent alone", async () => {
    const calls = [call(), call({ dx: "Q2DX" })];
    expect(await post("/v0/outcome", [calls[0], qsy({ call: "Q0AAA" }), calls[1], qsy({ surface: "" })])).toEqual({
      status: 200, text: '{"accepted":3,"refused":[{"i":3,"why":"surface: must be 1 to 24 printable characters"}]}',
    });
    const mixed = tables();
    const salt = db.prepare("SELECT * FROM salts").all()[0] as { day: number; salt: string };
    db = new DatabaseSync(":memory:");
    open();
    db.prepare("INSERT INTO salts (day, salt) VALUES (?, ?)").all(salt.day, salt.salt); // the same address marker
    await post("/v0/outcome", calls);
    expect(mixed).toEqual(tables());
    expect(kinds()).toEqual([["call", 2]]);
  });

  it("that is malformed is refused as before, and leaves nothing either", async () => {
    const before = tables();
    for (const [bad, why] of [
      [{ ntx: 3 }, "ntx: not a known field"],
      [{ decoded: null }, "decoded: must be true or false"],
      [{ t: nowS() - 8 * 86_400 }, "t: more than seven days old"],
      [{ logged: true }, "logged: a logged contact is a contact, so ok must be true"],
    ] as const) expect(await post("/v0/outcome", [qsy(bad)])).toEqual({ status: 200, text: JSON.stringify({ accepted: 0, refused: [{ i: 0, why }] }) });
    expect(tables()).toEqual(before);
  });

  it("uses up none of the hour's allowance, and is refused as before once calls have", async () => {
    for (let i = 0; i < 5; i++) expect((await post("/v0/outcome", Array.from({ length: 50 }, (_, j) => qsy({ t: nowS() - 900 - 50 * i - j })))).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await post("/v0/outcome", Array.from({ length: 50 }, (_, j) => call({ call: "Q0BBB", t: nowS() - 900 - 50 * i - j })))).status).toBe(200);
    const why = "limit: 200 records an hour from one callsign at one address";
    expect(await post("/v0/outcome", [qsy()])).toEqual({ status: 429, text: JSON.stringify({ accepted: 0, refused: [{ i: 0, why }], why }) });
  });
});

// A program that has been released cannot be changed: one that still sends these records drops
// a whole batch answered 400, 413 or 422, its calls with it, and may stop at a refusal of "call".
describe("a batch as released programs send it", () => {
  // As osn-outcome writes a record: kind first, then every field, null where there is no value.
  const written = ({ kind, ...r }: Record<string, unknown>) => ({ kind, ...r });
  /** 50 records, the most a batch holds, with a band change at each place in `at`. */
  const batch = (at: number[], call0 = "Q0AAA") =>
    Array.from({ length: 50 }, (_, i) => written(at.includes(i)
      ? qsy({ call: call0, t: nowS() - 5000 - i, surface: ["needed", "spots", "map", "pounce"][i % 4], ...(i % 2 && { p: 0.4, shown: true }), decoded: i % 3 === 0, ok: i % 3 === 1 })
      : call({ call: call0, t: nowS() - 5000 - i, ...(i % 2 && { snr: null, snrAge: null }), ok: i % 3 === 0, logged: false })));
  const taken = { status: 200, text: '{"accepted":50,"refused":[]}' };

  it.each([["one, first", [0]], ["one, last", [49]], ["every other", Array.from({ length: 25 }, (_, i) => 2 * i)], ["all", Array.from({ length: 50 }, (_, i) => i)]])(
    "with band changes at %s is taken whole, sent once or again, and every call is kept", async (_, at) => {
      for (let n = 0; n < 3; n++) expect(await post("/v0/outcome", batch(at))).toEqual(taken);
      expect(kinds()).toEqual(at.length === 50 ? [] : [["call", 50 - at.length]]);
    });

  it("never has a call refused because of the band changes sent before it or with it", async () => {
    const all = Array.from({ length: 50 }, (_, i) => i);
    for (let n = 0; n < 14; n++) expect(await post("/v0/outcome", batch(all))).toEqual(taken); // 700: past both limits
    for (let n = 0; n < 4; n++) {
      vi.setSystemTime(Date.now() + 60_000);
      expect(await post("/v0/outcome", batch([]))).toEqual(taken);
    }
    expect(kinds()).toEqual([["call", 200]]);
    // The calls have used the allowance. The band change is refused for the limit, as it was, never for "call".
    const { status, text } = await post("/v0/outcome", batch([7]));
    expect(status).toBe(429);
    for (const r of (JSON.parse(text) as { refused: { why: string }[] }).refused) expect(r.why).toMatch(/^limit: /);
  });

  it("is answered, and the rest of the alarm runs, when the stored rows cannot be deleted", async () => {
    storeOld(qsy());
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    fault = (query) => { if (/qsy/.test(query)) throw new Error("storage fault"); };
    open(); // a deploy or a restart
    expect(await post("/v0/outcome", batch([3]))).toEqual(taken);
    vi.setSystemTime(START + 2 * HOUR + 60_000);
    await outcomes.alarm();
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("band changes"), "storage fault");
    expect(db.prepare("SELECT COUNT(*) AS n FROM fingerprints").get()).toEqual({ n: 1 });
    expect(await post("/v0/outcome", batch([3]))).toEqual(taken);
    expect(kinds()).toEqual([["call", 98], ["qsy", 1]]);
    fault = null; // and the next alarm deletes them
    await outcomes.alarm();
    expect(kinds()).toEqual([["call", 98]]);
    logged.mockRestore();
  });
});

describe("the band-change rows stored before", () => {
  const OPS = ["Q0AAA", "Q0BBB", "Q0CCC", "Q0DDD", "Q0EEE", "Q0FFF"];

  it("are deleted by the hourly alarm, and nothing else changes by a byte", async () => {
    // Six operators, each from an address of their own: a scored call yesterday and one today.
    const ids: number[] = [];
    const round = async () => {
      for (const [i, op] of OPS.entries()) {
        const { request } = await outcomes.admitScore({ v: 1, call: op, grid: "EN52", band: "20m", mode: "FT8", targets: ["Q1DX"], keep: true }, `203.0.113.${i}`);
        await outcomes.answerScore(request!, [{ h: 0.1 * (i + 1), basis: "own" }]);
        // Version 0 has no contact step, so its copies carry no score: give them one to grade by.
        db.prepare("UPDATE score_rows SET note = json_set(note, '$.scores[0].p', ?) WHERE id = (SELECT MAX(id) FROM score_rows)").all(0.1 * (i + 1));
        expect((await post("/v0/outcome", [call({ call: op, t: nowS() + 30, ok: i % 2 === 0, logged: false })], `203.0.113.${i}`)).status).toBe(200);
        storeOld(qsy({ call: op }));
        ids.push((db.prepare("SELECT MAX(id) AS id FROM outcome_rows").get() as { id: number }).id);
      }
    };
    vi.setSystemTime(START - DAY + 10 * 60_000);
    await round();
    await outcomes.alarm(); // starts the chain
    vi.setSystemTime(START + 10 * 60_000);
    await round();
    for (let h = 1; h <= 4; h++) {
      vi.setSystemTime(START + h * HOUR + 60_000);
      await outcomes.alarm();
    }
    vi.setSystemTime(Date.now() + 1000);
    await post("/v0/outcome", [call({ call: "Q0TEST" })]);
    // One callsign's removal is pending, with a line for its hashed call still to be committed.
    await outcomes.setAside("Q0FFF");
    // The rows back under the ids they had among the calls, one of them set aside.
    for (const [i, id] of ids.entries()) storeOld(qsy({ call: OPS[i % 6], t: nowS() - 900 - i }), id);
    expect(kinds()).toEqual([["call", 13], ["qsy", 12]]);

    const seen = async () => {
      // Built afresh, not read from what was kept: the figures must come out the same.
      for (const t of ["stats_midnight", "stats_today", "stats_weeks"]) db.prepare(`DELETE FROM ${t}`).all();
      open();
      type Stored = { id: number; record: { kind: string } };
      const rows = JSON.parse(await get("/v0/outcomes")) as Stored[];
      const paged: Stored[] = [];
      for (let page: Stored[] = JSON.parse(await get("/v0/outcomes?limit=5")); page.length; page = JSON.parse(await get(`/v0/outcomes?limit=5&after=${page.at(-1)!.id}`))) paged.push(...page);
      expect(paged).toEqual(rows);
      const result = analyse(rows as never, JSON.parse(await get("/v0/scores")), { size: { attempts: 5, users: 5 } });
      const stats = await get("/v0/stats");
      const programs = await get("/v0/programs");
      return {
        stats, programs, gate: JSON.stringify(result), scores: await get("/v0/scores"), stations: await get("/v0/stations"), chain: await get("/v0/fingerprints"),
        calls: JSON.stringify(rows.filter((r) => r.record.kind === "call")),
        callRows: JSON.stringify(db.prepare("SELECT * FROM outcome_rows WHERE record ->> 'kind' = 'call' ORDER BY id").all()),
        // score_looked holds how far the hourly sweeps have looked, a time that moves with each alarm.
        rest: JSON.stringify(tables(["outcome_rows", "score_looked"])),
      };
    };
    const before = await seen();
    // The figures compared are real ones.
    expect(JSON.parse(before.stats)).toMatchObject({ records: { operators: 5, calls: 5 }, gate: { operators: 5 } });
    expect(JSON.parse(before.gate)).toMatchObject({ verdict: "fail", gate: { attempts: 10, users: 5 } });
    expect(db.prepare("SELECT COUNT(*) AS n FROM chain_rows").get()).toEqual({ n: 12 });

    await outcomes.alarm(); // within the same hour, so the chain has no hour to add
    expect(kinds()).toEqual([["call", 13]]);
    expect(await seen()).toEqual(before);
    await outcomes.alarm(); // nothing left to do
    expect(await seen()).toEqual(before);
  });

  it("go a bounded number at a time, and rows stored by old code afterwards go too", async () => {
    await post("/v0/outcome", [call()]);
    for (let i = 0; i < 1200; i++) storeOld(qsy({ t: nowS() - i }));
    await outcomes.alarm();
    expect(kinds()).toEqual([["call", 1], ["qsy", 200]]);
    await outcomes.alarm();
    expect(kinds()).toEqual([["call", 1]]);
    storeOld(qsy()); // a rollback, then this code again
    open();
    await outcomes.alarm();
    expect(kinds()).toEqual([["call", 1]]);
  });

  // Decision 119: an operator's number is forgotten with the last of their records.
  it("do not leave behind the number of an operator who has no other record", async () => {
    await post("/v0/outcome", [call(), call({ call: "Q0CCC" })]);
    for (const h of [1, 2]) {
      vi.setSystemTime(START + h * HOUR + 60_000);
      await outcomes.alarm();
    }
    const numbered = () => (db.prepare("SELECT call FROM chain_operators ORDER BY call").all() as { call: string }[]).map((r) => r.call);
    expect(numbered()).toEqual(["Q0AAA", "Q0CCC"]);
    // As the old code left it: the calls deleted 30 days after a removal, a band change sent since still held.
    db.prepare("DELETE FROM outcome_rows WHERE record ->> 'call' = 'Q0AAA'").all();
    storeOld(qsy({ call: "Q0AAA" }));
    await outcomes.alarm();
    expect(numbered()).toEqual(["Q0CCC"]);
  });

  it("are found by an index of their own, not by reading every record", async () => {
    await outcomes.alarm(); // makes the index
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM outcome_rows WHERE record ->> 'kind' = 'qsy' LIMIT 1000").all() as { detail: string }[];
    expect(plan.map((p) => p.detail).join("\n")).toMatch(/USING (COVERING )?INDEX outcome_rows_qsy/);
  });

  // Both leave out the stations on the removals list, which this object writes: all they take from it.
  it("gone or not, give the same GET /v0/dxcc/heard and the same DXCC run", async () => {
    storeOld(qsy());
    await outcomes.setAside("Q0BBB"); // a removed operator who sent nothing but a band change
    const spot = (senderCall: string, senderDxcc: number) =>
      ({ sq: senderDxcc, freqHz: 14074000, band: "20m", mode: "FT8", snrDb: -10, rxTime: nowS() - 60, senderCall, senderGrid: "JN58", senderDxcc, receiverCall: "Q0RA", receiverGrid: "EN52", receiverDxcc: 291 });
    const spots = [spot("Q0AAA", 230), spot("Q0BBB", 248)];
    const gz = new Uint8Array(await new Response(new Blob([spots.map((x) => JSON.stringify(x)).join("\n")]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());

    const both = async () => {
      const held = new Map<string, string>();
      const bucket = {
        put: async (k: string, v: string) => void held.set(k, v),
        get: async (k: string) => (held.has(k) ? { json: async () => JSON.parse(held.get(k)!) } : null),
        delete: async (ks: string | string[]) => [ks].flat().forEach((k) => held.delete(k)),
        list: async ({ prefix }: { prefix: string }) => ({ objects: [...held.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key })), truncated: false }),
      };
      (outcomes as unknown as { env: unknown }).env = { ARCHIVE: bucket };
      await outcomes.writeCardsWithheld(Date.now());
      // The feed's own object, on a database of its own.
      const feedDb = new DatabaseSync(":memory:"), kv = new Map<string, unknown>();
      const sql = { databaseSize: 0, exec(query: string, ...b: unknown[]) {
        const rows = feedDb.prepare(query).all(...(b.map((x) => (x instanceof ArrayBuffer ? new Uint8Array(x) : x)) as never[])) as Record<string, unknown>[];
        return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
      } };
      const feed = new FeedBridge({
        storage: { sql, kv: { get: (k: string) => kv.get(k), put: (k: string, v: unknown) => void kv.set(k, v) }, sync: async () => {}, getAlarm: async () => null, setAlarm: async () => {} },
        blockConcurrencyWhile: (f: () => Promise<void>) => f(),
      } as never, { ARCHIVE: bucket } as never);
      const inside = feed as unknown as { storing: Promise<void>; handOn(s: unknown[]): void };
      await inside.storing;
      inside.handOn(spots);
      await inside.storing;
      const reply = await worker.fetch(new Request("https://api.example/v0/dxcc/heard?field=EN"), { ...env, BRIDGE: { getByName: () => feed } } as never);
      const heard = { status: reply.status, text: await reply.text() };
      const capture = { captureList: async (after: number) => [{ at: Date.now() - 12 * 60_000 }].filter((r) => r.at > after), captureGet: async () => gz.buffer };
      const run = await refreshDxcc(Date.now(), { bucket, capture, model: { features: [...INPUTS], trees: [] } } as never);
      return { heard, run, files: [...held].sort() };
    };
    const before = await both();
    expect(kinds()).toEqual([["qsy", 1]]);
    await outcomes.alarm();
    expect(kinds()).toEqual([]);
    expect(await both()).toEqual(before);
    // What was compared holds figures, and the removed station is in neither.
    expect(before.heard.status).toBe(200);
    expect((JSON.parse(before.heard.text) as { entities: { id: number }[] }).entities.map((e) => e.id)).toEqual([230]);
    const tallied = before.files.filter(([k]) => k.startsWith("dxcc/q/")).map(([, v]) => JSON.parse(v) as { s: number[] }).filter((q) => q.s.length);
    expect(tallied.map((q) => [keyParts(q.s[0]!).entity, q.s.length])).toEqual([[230, 3]]); // one key, one station
  });
});
