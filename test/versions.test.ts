// Decision 118's scheduled versions, with the owner's answers of 2026-12-07: every score
// until version 1 starts is version 0, never graded; a version is announced by an
// owner-only call at least a day ahead, starts by itself at its 00:00 UTC, and is read
// by an owner-only call once 118's read conditions hold. Through the routes and the alarm,
// against a real SQLite; each read is checked by the public verifier, tools/verify-read.mjs.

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
const { canonicalJson, hourName, sha256 } = await import("../src/fingerprints");
const { CURVES } = await import("../src/score-curves");
const { PUBLIC } = await import("../src/intake");
// @ts-expect-error: a plain Node script, without types; tools/verify-read.test.ts tests it alone.
const { verifyRead, publishable } = await import("../tools/verify-read.mjs");
// @ts-expect-error: a plain Node script, without types; tools/grade-version.test.ts tests it alone.
const { gradedCalls } = await import("../tools/grade-version.mjs");

const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW0 = 1_800_000_000_000 + 10 * 60_000; // 2027-01-15T08:10:00Z
const D0 = Date.UTC(2027, 0, 15); // that day's 00:00 UTC
const S1 = D0 + 8 * DAY; // 2027-01-23T00:00:00Z, more than a day after NOW0
const TOKEN = "owner-token";
let db: DatabaseSync;
let outcomes: InstanceType<typeof Outcomes>;
let env: Env;
/** What the bridge was asked, by score request. */
let asked: { curves?: unknown }[];

const PARAMS = {
  cut: "2027-01-14T00:00:00Z", // the fit cut, before NOW0 (decision 120 (7))
  contact: { own: [0.2, 0.9], area: [-0.1, 0.8], snr: { own: [0.3, 0.9, 0.5], area: [0, 0.8, 0.4] } },
  hearsYou: { own: { weights: [0.6, 0.7, 0.2, 0.5], table: CURVES.own.table }, area: { weights: [0.1, 0.9, 0.3], table: CURVES.area.table } },
};
const logistic = (z: number) => 1 / (1 + Math.exp(-z));
const logit = (h: number) => Math.log(h / (1 - h));

/** A fresh object; `contact` is version 0's step (the CONTACT_CURVE setting), none by default. */
function fresh(contact = "") {
  db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const transactionSync = <T>(f: () => T): T => {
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
    blockConcurrencyWhile: <T>(f: () => Promise<T>) => f(),
  };
  outcomes = new Outcomes(ctx as never, { CONTACT_CURVE: contact } as never);
  // An hourly alarm with the steps after it, of a midnight's count and of the figures, all at its time.
  const alarm = outcomes.alarm.bind(outcomes);
  outcomes.alarm = async () => {
    do {
      alarmAt = Infinity;
      await alarm();
    } while (alarmAt <= Date.now() + 1000);
  };
  // caches.default, holding nothing, so every stats request is built afresh.
  (globalThis as { caches?: unknown }).caches = { default: { match: async () => undefined, put: async () => {} } };
  asked = [];
  env = {
    OUTCOMES: { getByName: () => outcomes },
    BRIDGE: {
      getByName: () => ({
        hearsYou: async (q: { targets: string[]; curves?: unknown }) => {
          asked.push({ curves: q.curves });
          return q.targets.map(() => ({ h: 0.3, basis: "own", x: [0, 0, 0] }));
        },
        stats: async () => ({ asOf: 0 }),
      }),
    },
    QUERY_TOKEN: TOKEN,
    CONTACT_CURVE: "",
  } as unknown as Env;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW0);
  fresh();
});
afterEach(() => vi.useRealTimers());

const at = (ms: number) => vi.setSystemTime(ms);
const nowS = () => Math.floor(Date.now() / 1000);
const call = (path: string, init: { method?: string; body?: unknown; auth?: boolean; ip?: string } = {}) =>
  worker.fetch(
    new Request(`https://api.example${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: { ...(init.auth === false ? {} : { authorization: `Bearer ${TOKEN}` }), "content-type": "application/json", "cf-connecting-ip": init.ip ?? "203.0.113.7" },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }),
    env,
  );
const hashOf = (params: unknown) => sha256(canonicalJson(params));
async function announce(version: number, start: number, params: unknown = PARAMS, hash?: string) {
  return call("/v0/versions", { body: { version, start: hourName(start), hash: hash ?? (await hashOf(params)), params } });
}
const withdraw = (version: number) => call("/v0/versions/withdraw", { body: { version } });
const readRoute = (version: number, auth = true) => call("/v0/versions/read", { body: { version }, auth });
type Listed = { version: number; hash: string; start: string; withdrawn: string | null; read: string | null; undecided: string | null };
const listed = async () => ((await (await call("/v0/versions")).json()) as { attempts: number; versions: Listed[] });

/** A score request through the public route; returns the reply. */
async function score(op: string, targets: (string | { call: string; snr: number })[], ip = "203.0.113.7") {
  const r = await call("/v0/score", { body: { v: 1, call: op, grid: "EN52", band: "20m", mode: "FT8", targets, keep: true }, auth: false, ip });
  expect(r.status).toBe(200);
  return (await r.json()) as Record<string, unknown> & { scores: Record<string, unknown>[] };
}
const notes = () =>
  (db.prepare("SELECT at, note FROM score_rows ORDER BY id").all() as { at: number; note: string }[]).map((r) => ({ at: r.at, ...JSON.parse(r.note) }));
function record(op: string, dx: string, t: number) {
  return {
    v: 1, kind: "call", call: op, app: "osn-companion/0.2.3", t, band: "20m", mode: "FT8",
    me: "EN52", dx, snr: -14, snrAge: 30, ntx: 4, init: "me", p: null, shown: false, ok: true, logged: true,
  };
}
async function send(records: object[], ip = "203.0.113.7") {
  const got = await outcomes.addOutcomes(records, ip);
  expect(got.accepted).toBe(records.length);
}
/** Alarms every `step` from just past the next hour until `until`, as the object's hourly alarm. */
async function alarmsUntil(until: number, step = HOUR) {
  for (let t = Math.floor(Date.now() / HOUR) * HOUR + HOUR + 60_000; t <= until; t += step) {
    at(t);
    await outcomes.alarm();
  }
  at(until);
  await outcomes.alarm();
}
/** The fingerprint rows as hashed, each row's public part. */
const pubs = () =>
  (db.prepare("SELECT row FROM chain_rows ORDER BY hour, id").all() as { row: string }[]).map((r) => (JSON.parse(r.row) as { pub: Record<string, unknown> }).pub);
async function publicChain() {
  const hours: { hour: string; commitment: string; hash: string }[] = [];
  for (let after = ""; ; ) {
    const page = (await (await call(`/v0/fingerprints${after ? `?after=${after}` : ""}`, { auth: false })).json()) as { hours: typeof hours; more: boolean };
    hours.push(...page.hours);
    if (!page.more) return hours;
    after = hours.at(-1)!.hour;
  }
}

/** `ops` operators each ask once and make `each` calls to K1ABC within the copy's window, from their own address. */
async function busyDay(ops: number, each: number, from = 0) {
  for (let i = from; i < from + ops; i++) {
    const op = `Q${i}OP`.replace(/^Q(\d)(\d)OP$/, "Q$1A$2B");
    const ip = `198.51.100.${i + 1}`;
    await score(op, ["K1ABC"], ip);
    const t0 = nowS();
    await send(Array.from({ length: each }, (_, k) => record(op, "K1ABC", t0 + 5 + k)), ip);
  }
}

describe("promise 1: every kept copy carries its version", () => {
  it("stamps version 0 on every entry of a copy before any version starts", async () => {
    await score("W9XYZ", ["K1ABC", { call: "QA1XYZ", snr: -12 }]);
    const [n] = notes();
    expect(n.scores.map((s: { version: unknown }) => s.version)).toEqual([0, 0]);
    // Version 0 is today's learning: nothing is scored or shown.
    expect(n.scores.map((s: { p: unknown; show: unknown }) => [s.p, s.show])).toEqual([[null, false], [null, false]]);
  });

  it("gives the matched copy's version to the hashed row, and 0 for a copy kept before versions existed", async () => {
    // A copy as kept before this change: its entries have no version.
    db.prepare("INSERT INTO score_rows (at, note) VALUES (?, ?)").all(
      Date.now(), JSON.stringify({ call: "W9XYZ", band: "20m", mode: "FT8", scores: [{ call: "K1ABC", p: null, show: false, h: 0.3, basis: "own" }] }));
    await send([record("W9XYZ", "K1ABC", nowS() + 30)]);
    await alarmsUntil(NOW0 + 2 * HOUR);
    expect(pubs().map((p) => p.version)).toEqual([0]);
  });
});

describe("promise 2: announcing", () => {
  it("refuses a start less than a day ahead, or not at 00:00 UTC, and takes one a day ahead (decision 242)", async () => {
    at(D0 + 1); // a millisecond under a day before the next midnight
    const r = await announce(1, D0 + DAY);
    expect([r.status, ((await r.json()) as { why: string }).why]).toEqual([409, "start: at least one day after the announcement"]);
    at(D0);
    expect((await announce(1, D0 + DAY)).status).toBe(201);
    at(D0 + DAY - 1);
    expect((await score("W9XYZ", ["K1ABC"])).scores[0]!.p).toBeNull();
    at(D0 + DAY);
    expect((await score("W9XYZ", ["K1ABC"])).scores[0]!.p).not.toBeNull();

    fresh();
    at(NOW0);
    expect((await announce(1, S1 + HOUR)).status).toBe(400); // not on a midnight
    const ok = await announce(1, S1);
    expect(ok.status).toBe(201);
    expect((await listed()).versions.map((v) => [v.version, v.start])).toEqual([[1, hourName(S1)]]);
  });

  it("takes a fourth and lists it with attempts 4; a withdrawn version is an attempt", async () => {
    let start = S1;
    for (const v of [1, 2, 3]) {
      expect((await announce(v, start)).status).toBe(201);
      // The next is announced only after this one is finished: here, withdrawn (a fail).
      expect((await announce(v + 1, start + 7 * DAY)).status).toBe(409);
      expect((await withdraw(v)).status).toBe(200);
      start += DAY;
    }
    expect((await listed()).attempts).toBe(3);
    // After a pass versions go on and are reported, not judged: the three-try limit is the verdict's, not a refusal.
    expect((await announce(4, start)).status).toBe(201);
    const list = await listed();
    expect(list.attempts).toBe(4);
    expect(list.versions.map((v) => v.version)).toEqual([1, 2, 3, 4]);
  });

  it("does not count an undecided read as an attempt", async () => {
    expect((await announce(1, S1)).status).toBe(201);
    at(S1 + 57 * DAY + 2 * HOUR); // past eight weeks, no calls: undecided
    await outcomes.alarm();
    expect((await listed()).versions[0]!.undecided).toBe(hourName(S1 + 56 * DAY));
    expect((await listed()).attempts).toBe(0);
    let start = Math.floor(Date.now() / DAY) * DAY + 8 * DAY;
    for (const v of [2, 3, 4]) {
      expect((await announce(v, start)).status).toBe(201);
      expect((await withdraw(v)).status).toBe(200);
      start += DAY;
    }
    expect((await listed()).attempts).toBe(3);
  });

  it("needs the owner's token on every version route, and gives them no CORS headers", async () => {
    for (const [path, body] of [["/v0/versions", undefined], ["/v0/versions", { version: 1 }], ["/v0/versions/withdraw", { version: 1 }], ["/v0/versions/read", { version: 1 }]] as const) {
      const r = await call(path, { body, auth: false });
      expect(r.status).toBe(401);
      expect(r.headers.get("access-control-allow-origin")).toBeNull();
    }
    expect(Object.keys(PUBLIC).some((p) => p.startsWith("/v0/versions"))).toBe(false);
  });
});

describe("promise 3: the switch at the start instant", () => {
  it("scores with version 0 one millisecond before the start, and with the announced numbers from it", async () => {
    await announce(1, S1);
    at(S1 - 1);
    const before = await score("W9XYZ", ["K1ABC"]);
    expect(before.scores[0]).toEqual({ call: "K1ABC", p: null, show: false });
    expect(asked.at(-1)!.curves).toBeUndefined(); // the bridge's own curves: version 0's
    at(S1);
    const after = await score("W9XYZ", ["K1ABC", { call: "QA1XYZ", snr: -10 }]);
    expect(asked.at(-1)!.curves).toEqual(PARAMS.hearsYou);
    const [own, withDb] = after.scores;
    expect(own!.p).toBeCloseTo(logistic(0.2 + 0.9 * logit(0.3)), 12);
    expect(withDb!.p).toBeCloseTo(logistic(0.3 + 0.9 * logit(0.3) + 0.5 * -1), 12);
    const [n0, n1] = notes();
    expect(n0.scores[0].version).toBe(0);
    expect(n1.scores.map((s: { version: unknown }) => s.version)).toEqual([1, 1]);
  });

  it("never starts a version withdrawn before its start, and hides scores when a running one is withdrawn", async () => {
    await announce(1, S1);
    await withdraw(1);
    at(S1 + HOUR);
    expect((await score("W9XYZ", ["K1ABC"])).scores[0]!.p).toBeNull();
    expect(notes()[0].scores[0].version).toBe(0);

    fresh();
    at(NOW0);
    await announce(1, S1);
    at(S1 + HOUR);
    expect((await score("W9XYZ", ["K1ABC"])).scores[0]!.p).not.toBeNull();
    expect((await withdraw(1)).status).toBe(200);
    const hidden = await score("W9XYZ", ["K1ABC"]);
    expect(hidden.scores[0]).toEqual({ call: "K1ABC", p: null, show: false });
    expect(notes()[1].scores[0].version).toBe(0);
  });

  // The clock is frozen, so all 3,000 records of busyDay are stored at the very millisecond of the
  // requests after them, and each request reads them by the rare path for records stored at or
  // after its own time (a self-join and a union), not from the running counts. That makes this
  // test slow, not the server: it gets the reads' timeout below, for the same day of calls.
  it("keeps a read version scoring past the start of a later one withdrawn before it", { timeout: 240_000 }, async () => {
    await announce(1, S1);
    at(S1 + 5 * HOUR);
    await busyDay(150, 20);
    at(S1 + 7 * DAY + 2 * HOUR);
    await outcomes.alarm();
    expect((await listed()).versions[0]!.read).toBe(hourName(S1 + 7 * DAY));
    const S2 = S1 + 24 * DAY;
    expect((await announce(2, S2)).status).toBe(201);
    expect((await withdraw(2)).status).toBe(200);
    at(S2 + HOUR);
    expect((await score("W9XYZ", ["K1ABC"])).scores[0]!.p).not.toBeNull();
    expect(notes().at(-1).scores[0].version).toBe(1);
  });

  it("keeps a running version past the dead start of one withdrawn before it, announced with a later start", async () => {
    await announce(1, S1);
    await withdraw(1);
    const S2 = S1 + 2 * DAY;
    const S3 = S1 + DAY;
    expect((await announce(2, S2)).status).toBe(201);
    expect((await withdraw(2)).status).toBe(200);
    expect((await announce(3, S3)).status).toBe(201);
    at(S2 + HOUR);
    expect((await score("W9XYZ", ["K1ABC"])).scores[0]!.p).not.toBeNull();
    expect(notes().at(-1).scores[0].version).toBe(3);
  });
});

describe("promise 4: the hashed row names the copy's version", () => {
  it("is 1 for a call graded by a version-1 copy, and 0 for one whose copy came before the start", async () => {
    await announce(1, S1);
    at(S1 - 60_000);
    await score("W9XYZ", ["K1ABC"]); // version 0
    await send([record("W9XYZ", "K1ABC", nowS() + 90)]); // made after the start, graded by the version-0 copy
    at(S1 + 30 * 60_000);
    await score("Q9AAA", ["K1ABC"]);
    await send([record("Q9AAA", "K1ABC", nowS() + 10)]);
    await alarmsUntil(S1 + 3 * HOUR);
    const rows = pubs();
    const copies = notes();
    expect(rows.map((p) => p.version)).toEqual([0, 1]);
    expect(copies.map((n) => n.scores[0].version)).toEqual([0, 1]);
    expect(rows.every((p) => p.version !== null)).toBe(true);
  });

  it("gives K1ABC and K1ABC/P one operator number in a version (decision 116)", async () => {
    await announce(1, S1);
    at(S1 + 30 * 60_000);
    await score("W9XYZ/P", ["K1ABC", "QA1XYZ"]);
    await send([record("W9XYZ", "K1ABC", nowS() + 10), record("W9XYZ/P", "QA1XYZ", nowS() + 20)]);
    await score("Q9AAA", ["K1ABC"]);
    await send([record("Q9AAA", "K1ABC", nowS() + 30)]);
    await alarmsUntil(S1 + 3 * HOUR);
    const rows = pubs();
    expect(rows.map((p) => p.version)).toEqual([1, 1, 1]);
    expect(rows[0]!.op).toBe(rows[1]!.op);
    expect(rows[2]!.op).not.toBe(rows[0]!.op);
  });
});

// Reads replay days of alarms and thousands of calls, and CI's runner can be several times slower
// than usual. A test cut off here goes on writing into the next ones, and they fail as well.
describe("promises 5 and 6: the read", { timeout: 240_000 }, () => {
  it("refuses before the size is met at a midnight; then gives the version's hours only, checked by the verifier", async () => {
    expect((await announce(1, S1)).status).toBe(201);
    await alarmsUntil(S1 - 20 * 60_000, 20 * HOUR);
    // A call made before the start, its copy version 0, its record sent after the start.
    at(S1 - 10 * 60_000);
    await score("Q0ABC", ["QL3CC"], "192.0.2.9");
    const early = record("Q0ABC", "QL3CC", nowS() + 30);
    at(S1 + 40 * 60_000);
    await send([early], "192.0.2.9");
    // 150 operators, 20 calls each, all graded by version-1 copies (decision 151's size).
    at(S1 + 5 * HOUR);
    await busyDay(150, 20);
    expect((await readRoute(1)).status).toBe(409); // the day is not over
    await alarmsUntil(S1 + 6 * DAY + 30 * 60_000);
    // The size was met at the first midnight, but the read waits for 7 full UTC days.
    expect((await listed()).versions[0]!.read).toBeNull();
    expect((await readRoute(1)).status).toBe(409);
    await alarmsUntil(S1 + 7 * DAY + 30 * 60_000);
    // Read at the first midnight 7 days on, but the chain does not yet reach its last hour.
    expect((await listed()).versions[0]!.read).toBe(hourName(S1 + 7 * DAY));
    const tooSoon = await readRoute(1);
    expect(tooSoon.status).toBe(409);
    // A version-1 call after the read is not graded.
    await score("K1A1B", ["K1ABC"], "198.51.100.2");
    await send([record("K1A1B", "K1ABC", nowS() + 5)], "198.51.100.2");
    await alarmsUntil(S1 + 7 * DAY + HOUR + 5 * 60_000);
    expect((await readRoute(1, false)).status).toBe(401);
    expect((await readRoute(0)).status).toBe(409); // version 0 is never read
    const r = await readRoute(1);
    expect(r.status).toBe(200);
    const read = (await r.json()) as {
      version: number; from: string; to: string;
      graded: { hour: string; salt: string; rows: string[]; others: { version: number; row: string }[] }[];
    };
    expect([read.version, read.from, read.to]).toEqual([1, hourName(S1), hourName(S1 + 7 * DAY)]);
    expect(read.graded.map((h) => h.hour)).toEqual(Array.from({ length: 7 * 24 }, (_, i) => hourName(S1 + i * HOUR)));
    const rows = read.graded.flatMap((h) => h.rows.map((s) => JSON.parse(s).pub as { version: number; called: string }));
    expect(rows).toHaveLength(3000);
    expect(rows.every((p) => p.version === 1)).toBe(true);
    expect(rows.some((p) => p.called === "QL3CC")).toBe(false); // the version-0 call is not shown...
    expect(read.graded[0]!.others).toEqual([{ version: 0, row: expect.stringMatching(/^[0-9a-f]{64}$/) }]); // ...only its hash
    // The salts given are the hours' own; the blind salt goes to the owner alone (D3).
    for (const h of read.graded) {
      const stored = db.prepare("SELECT salt, blind FROM fingerprints WHERE hour = ?").get(Date.parse(h.hour)) as { salt: string; blind: string };
      expect(h.salt).toBe(stored.salt);
      expect(JSON.stringify(publishable(read))).not.toContain(stored.blind);
    }
    expect(await verifyRead(read, await publicChain())).toMatchObject({ hours: 7 * 24, rows: 3000 });
    // The public count agrees with the read: the version's calls only.
    const stats = (await (await call("/v0/stats", { auth: false })).json()) as { gate: { calls: number; operators: number } };
    expect([stats.gate.calls, stats.gate.operators]).toEqual([3000, 150]);
  }); // 7 days of hourly alarms and a 168-hour read

  it("gives the owner the blind salts of the graded hours apart from what is published, and no public route gives them (D3)", async () => {
    await announce(1, S1);
    await alarmsUntil(S1 - 20 * 60_000, 20 * HOUR);
    at(S1 + 5 * HOUR);
    await busyDay(150, 20);
    // A day past the read's midnight, so hours after the graded ones have blind salts too:
    // only [start, read) may be handed out.
    await alarmsUntil(S1 + 8 * DAY + HOUR + 5 * 60_000);
    expect((await listed()).versions[0]!.read).toBe(hourName(S1 + 7 * DAY));
    expect((db.prepare("SELECT count(*) AS n FROM fingerprints WHERE hour >= ?").get(S1 + 7 * DAY) as { n: number }).n).toBeGreaterThanOrEqual(24);
    const read = (await (await readRoute(1)).json()) as { graded: { hour: string; rows: string[] }[]; owner_only: { blind_salts: Record<string, string> } };
    const stored = db.prepare("SELECT hour, blind FROM fingerprints WHERE hour >= ? AND hour < ? ORDER BY hour").all(S1, S1 + 7 * DAY) as { hour: number; blind: string }[];
    expect(stored).toHaveLength(7 * 24);
    expect(read.owner_only.blind_salts).toEqual(Object.fromEntries(stored.map((r) => [hourName(r.hour), r.blind])));
    // With them each row's blind comes out again from the owner's export: record, copy and marker.
    const busy = read.graded.find((h) => h.rows.length > 0)!;
    const kept = db.prepare("SELECT o.sender, o.record FROM chain_rows c JOIN outcome_rows o ON o.id = c.id WHERE c.hour = ?").all(Date.parse(busy.hour)) as { sender: string; record: string }[];
    const copies = notes().flatMap((n) => n.scores.map((e: Record<string, unknown>) => ({ call: n.call, e })));
    const blinds = await Promise.all(kept.map(async (k) => {
      const record = JSON.parse(k.record);
      const copy = copies.find((c) => c.call === record.call)!.e;
      return sha256(`${read.owner_only.blind_salts[busy.hour]}\n${canonicalJson({ record, copy, marker: k.sender })}`);
    }));
    expect(blinds.sort()).toEqual(busy.rows.map((r) => JSON.parse(r).blind).sort());
    // The published read is the read without them, and verifies.
    const published = publishable(read);
    expect(Object.keys(published)).not.toContain("owner_only");
    expect(Object.keys(read).filter((k) => k !== "owner_only").sort()).toEqual(Object.keys(published).sort());
    expect(await verifyRead(published, await publicChain())).toMatchObject({ hours: 7 * 24, rows: 3000 });
    const secret = stored.map((r) => r.blind);
    expect(JSON.stringify(published)).not.toMatch(new RegExp(secret.join("|")));
    for (const path of ["/v0/fingerprints", "/v0/stats", "/v0/programs"]) {
      const text = await (await call(path, { auth: false })).text();
      for (const b of secret) expect(text, path).not.toContain(b);
    }
    for (const path of ["/v0/versions", "/v0/outcomes", "/v0/scores"]) {
      const text = await (await call(path)).text();
      for (const b of secret) expect(text, path).not.toContain(b);
    }
  }); // 7 days of hourly alarms and a 168-hour read

  it("counts toward the read and /v0/stats only records stored from the start (D1)", async () => {
    await announce(1, S1);
    // Stored a minute before the start, made two minutes after it (within intake's 600 s
    // ahead), graded by a version-1 copy made after the start.
    at(S1 - 60_000);
    await send([record("Q0ABC", "QL3CC", S1 / 1000 + 120)], "192.0.2.9");
    at(S1 + 10_000);
    await score("Q0ABC", ["QL3CC"], "192.0.2.9");
    // 149 operators with 20 calls, and Q0ABC's 19 more: 3,000 from 150 only with that record.
    at(S1 + 5 * HOUR);
    await busyDay(149, 20);
    await score("Q0ABC", ["K1ABC"], "192.0.2.9");
    await send(Array.from({ length: 19 }, (_, k) => record("Q0ABC", "K1ABC", nowS() + 5 + k)), "192.0.2.9");
    at(S1 + 7 * DAY + 2 * HOUR);
    await outcomes.alarm();
    expect((await listed()).versions[0]!.read).toBeNull();
    const stats = (await (await call("/v0/stats", { auth: false })).json()) as { gate: { calls: number; operators: number } };
    expect([stats.gate.calls, stats.gate.operators]).toEqual([2999, 150]);
  });

  it("refuses a read short of the size, and records it undecided at eight weeks", async () => {
    await announce(1, S1);
    at(S1 + 5 * HOUR);
    await busyDay(149, 25); // 3,725 calls but 149 operators
    at(S1 + 7 * DAY + 2 * HOUR);
    await outcomes.alarm();
    expect((await listed()).versions[0]!.read).toBeNull();
    expect((await readRoute(1)).status).toBe(409);
    at(S1 + 56 * DAY + 2 * HOUR);
    await alarmsUntil(Date.now() + 49 * HOUR); // each catches the chain a day up, and looks at that midnight
    expect((await listed()).versions[0]!.undecided).toBe(hourName(S1 + 56 * DAY));
    const r = await readRoute(1);
    expect(r.status).toBe(409);
    expect(((await r.json()) as { why: string }).why).toMatch(/undecided/);
  });

  it("does not let a read wait for a later midnight: it is at the first one the size is met, 7 days on", async () => {
    await announce(1, S1);
    at(S1 + 5 * HOUR);
    await busyDay(150, 20);
    at(S1 + 9 * DAY + 2 * HOUR); // the alarm missed two midnights
    await outcomes.alarm();
    expect((await listed()).versions[0]!.read).toBe(hourName(S1 + 7 * DAY));
  });

  // Decision 151 (the owner, 2026-12-09): read at the first 00:00 UTC at which there are 7 (decision 243)
  // full UTC days since the start, 3,000 counted calls and 150 operators.
  it("does not read at 6 full days though the size is met, and reads at the 7th midnight (decision 243)", async () => {
    await announce(1, S1);
    at(S1 + 5 * HOUR);
    await busyDay(150, 20);
    at(S1 + 6 * DAY + 2 * HOUR);
    await outcomes.alarm();
    expect((await listed()).versions[0]!.read).toBeNull();
    at(S1 + 7 * DAY + 2 * HOUR);
    await outcomes.alarm();
    expect((await listed()).versions[0]!.read).toBe(hourName(S1 + 7 * DAY));
  });

  it("does not read at 7 days on 2,999 calls; reads at the first midnight after the 3,000th (decision 151)", async () => {
    await announce(1, S1);
    at(S1 + 5 * HOUR);
    await busyDay(149, 20);
    await busyDay(1, 19, 149); // 2,999 calls from 150 operators
    at(S1 + 7 * DAY + 2 * HOUR);
    await outcomes.alarm();
    expect((await listed()).versions[0]!.read).toBeNull();
    // One more call on day 8, from an operator already counted.
    at(S1 + 8 * DAY + 5 * HOUR);
    await busyDay(1, 1);
    at(S1 + 9 * DAY + 2 * HOUR);
    await alarmsUntil(Date.now() + 2 * HOUR); // each catches the chain a day up, and looks at that midnight
    expect((await listed()).versions[0]!.read).toBe(hourName(S1 + 9 * DAY));
  });

  it("does not read on 149 operators at 7 days; reads at the first midnight after the 150th calls (decision 151)", async () => {
    await announce(1, S1);
    at(S1 + 5 * HOUR);
    await busyDay(149, 25); // 3,725 calls
    at(S1 + 20 * DAY + 2 * HOUR);
    await outcomes.alarm();
    expect((await listed()).versions[0]!.read).toBeNull();
    at(S1 + 20 * DAY + 5 * HOUR);
    await busyDay(1, 1, 149);
    at(S1 + 21 * DAY + 2 * HOUR);
    await outcomes.alarm();
    expect((await listed()).versions[0]!.read).toBe(hourName(S1 + 21 * DAY));
  });

  it("counts toward the read only calls whose copy names the version, not those a version-0 copy grades after the start", async () => {
    fresh(JSON.stringify({ own: [0, 1], area: [0, 1] })); // version 0 scores too, so its calls would count if let in
    await announce(1, S1);
    at(S1 - 60_000);
    await score("Q9EDG", ["K1ABC"], "192.0.2.50"); // version 0, and within the window of calls after the start
    expect(notes()[0].scores[0]).toMatchObject({ version: 0, p: expect.any(Number) });
    at(S1 + 60_000);
    await send(Array.from({ length: 40 }, (_, k) => record("Q9EDG", "K1ABC", S1 / 1000 + k)), "192.0.2.50");
    at(S1 + 5 * HOUR);
    await busyDay(149, 20); // 2,980 version-1 calls from 149 operators
    at(S1 + 7 * DAY + 2 * HOUR);
    await outcomes.alarm();
    expect((await listed()).versions[0]!.read).toBeNull(); // 3,020 from 150 only if the version-0 calls counted
  });

  it("counts in /v0/stats only version 0's own calls once a running version is withdrawn", async () => {
    fresh(JSON.stringify({ own: [0, 1], area: [0, 1] })); // version 0 scores, so its calls count
    await announce(1, S1);
    at(S1 + 5 * HOUR);
    await busyDay(25, 40); // 1,000 version-1 calls
    expect((await withdraw(1)).status).toBe(200);
    at(S1 + 7 * HOUR);
    await busyDay(25, 20, 30); // 500 version-0 calls from 25 other operators
    at(S1 + DAY + 2 * HOUR);
    const stats = (await (await call("/v0/stats", { auth: false })).json()) as { gate: { calls: number; operators: number } };
    expect(stats.gate.calls).toBe(500);
  });

  it("refuses to withdraw a version after its read", async () => {
    await announce(1, S1);
    at(S1 + 5 * HOUR);
    await busyDay(150, 20);
    at(S1 + 7 * DAY + 2 * HOUR);
    await outcomes.alarm();
    expect((await withdraw(1)).status).toBe(409);
  });
});

describe("promise 7: a version's numbers are fixed once announced", () => {
  it("hashes the canonical numbers, refuses a hash that does not match, and refuses the same version twice", async () => {
    const reordered = { cut: PARAMS.cut, hearsYou: PARAMS.hearsYou, contact: { snr: PARAMS.contact.snr, area: PARAMS.contact.area, own: PARAMS.contact.own } };
    expect((await announce(1, S1, PARAMS, "0".repeat(64))).status).toBe(400);
    expect((await announce(1, S1, reordered, await hashOf(PARAMS))).status).toBe(201); // key order does not matter
    expect((await listed()).versions[0]!.hash).toBe(await hashOf(PARAMS));
    const changed = { ...PARAMS, contact: { ...PARAMS.contact, own: [0.25, 0.9] } };
    expect((await announce(1, S1 + DAY, changed)).status).toBe(409);
    expect((await announce(1, S1, PARAMS)).status).toBe(409);
    // Not even once withdrawn: a version's number names one set of numbers for good.
    expect((await withdraw(1)).status).toBe(200);
    expect((await announce(1, S1 + DAY, changed)).status).toBe(409);
    // What scores is what was announced.
    const stored = JSON.parse((db.prepare("SELECT params FROM score_versions WHERE id = 1").get() as { params: string }).params);
    expect(await hashOf(stored)).toBe(await hashOf(PARAMS));
  });

  it("takes the fit cut under the hash (D5): an ISO time, refused in any other form", async () => {
    const cut = { ...PARAMS, cut: "2027-01-13T00:00:00Z" };
    expect((await announce(1, S1, { ...PARAMS, cut: "2027-01-14" })).status).toBe(400);
    expect((await announce(1, S1, { ...PARAMS, cut: 1_800_000_000_000 })).status).toBe(400);
    expect((await announce(1, S1, cut)).status).toBe(201);
    expect((await listed()).versions[0]!.hash).toBe(await hashOf(cut));
    expect(await hashOf(cut)).not.toBe(await hashOf(PARAMS));
  });

  it("refuses a fit cut or a start that is not a real time, though a date parser would take it", async () => {
    const post = (start: string, cut = PARAMS.cut) =>
      hashOf({ ...PARAMS, cut }).then((hash) => call("/v0/versions", { body: { version: 1, start, hash, params: { ...PARAMS, cut } } }));
    for (const cut of ["2026-02-30T00:00:00Z", "2027-01-13T24:00:00Z", "2027-01-13T23:60:00Z", "2026-13-01T00:00:00Z"]) {
      const r = await post(hourName(S1), cut);
      expect(r.status).toBe(400);
      expect(((await r.json()) as { why: string }).why).toMatch(/^params\.cut: /);
    }
    for (const start of ["2027-02-30T00:00:00Z", "2027-01-22T24:00:00Z"]) {
      const r = await post(start);
      expect(r.status).toBe(400);
      expect(((await r.json()) as { why: string }).why).toMatch(/^start: /);
    }
    expect((await listed()).versions).toEqual([]);
    // A real time is taken, with or without its milliseconds.
    expect((await post(hourName(S1), "2027-01-13T23:59:59.999Z")).status).toBe(201);
  });

  it("requires the fit cut, no later than the announcement (decision 120 (7))", async () => {
    const { cut: _, ...noCut } = PARAMS;
    const r = await announce(1, S1, noCut);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { why: string }).why).toMatch(/params\.cut/);
    const late = await announce(1, S1, { ...PARAMS, cut: new Date(NOW0 + 1000).toISOString() });
    expect(late.status).toBe(400);
    expect(((await late.json()) as { why: string }).why).toMatch(/params\.cut: .*later than the announcement/);
    expect((await listed()).versions).toEqual([]);
    expect((await announce(1, S1, { ...PARAMS, cut: new Date(NOW0).toISOString() })).status).toBe(201); // the announcement's own time is not later
  });

  it("refuses numbers that are not a contact step and hears-you curves", async () => {
    for (const bad of [
      { hearsYou: PARAMS.hearsYou },
      { contact: { own: [1], area: [0, 1] }, hearsYou: PARAMS.hearsYou },
      { contact: PARAMS.contact, hearsYou: { own: { weights: [1], table: [0, 1] }, area: PARAMS.hearsYou.area } },
      { ...PARAMS, extra: 1 },
    ]) {
      expect((await announce(1, S1, bad)).status).toBe(400);
    }
  });
});

describe("promise 8: nothing new on a public route", () => {
  it("keeps the score reply, stats and fingerprints the same shape once a version runs", async () => {
    await announce(1, S1);
    at(S1 + HOUR);
    const reply = await score("W9XYZ", ["K1ABC"]);
    expect(Object.keys(reply).sort()).toEqual(["asOf", "attribution", "me", "scores", "ttl", "v"]);
    expect(Object.keys(reply.scores[0]!).sort()).toEqual(["call", "p", "show"]);
    const stats = (await (await call("/v0/stats", { auth: false })).json()) as Record<string, Record<string, unknown>>;
    expect(Object.keys(stats).sort()).toEqual(["asOf", "attribution", "feed", "floor", "gate", "records", "score"]);
    expect(Object.keys(stats.gate!).sort()).toEqual(["calls", "callsNeeded", "operators", "operatorsNeeded", "phase"]);
    expect(stats.gate!.phase).toBe("testing");
    const fp = (await (await call("/v0/fingerprints", { auth: false })).json()) as Record<string, unknown>;
    expect(Object.keys(fp).sort()).toEqual(["genesis", "hours", "more", "v"]);
  });
});

describe("a call received about two days late or more has no copy: the server's rows and the grader's", { timeout: 60_000 }, () => {
  it("agree on every case, with the trim on", async () => {
    await announce(1, S1);
    const late = 2 * DAY - 180_000; // LATE_MS: test/gate0.test.ts
    const T = S1 + 10 * 60_000;
    /** Records to send, by when, and whether each is matched to its own copy. */
    const due: { at: number; r: ReturnType<typeof record>; own: boolean }[] = [];
    const cases: [name: string, delay: number, own: boolean][] = [
      ["on time", 60_000, true], ["a day late", DAY, true], ["one ms before the line", late - 1, true],
      ["at the line", late, false], ["three days late", 3 * DAY, false], ["seven days late", 7 * DAY - 60_000, false],
    ];
    const scored = new Map<string, number>();
    for (const [i, [, delay, own]] of cases.entries()) {
      const op = `Q0A${"ABCDEF"[i]}`;
      // Two copies: one kept by a call sent at once, then the one the late call was made on.
      at(T + i * 600_000);
      await score(op, ["Q1DX"]);
      await send([record(op, "Q1DX", nowS() + 30)]);
      at(T + i * 600_000 + 60_000);
      const p = (await score(op, [{ call: "Q1DX", snr: 5 }])).scores[0]!;
      expect(p).toBeDefined();
      scored.set(op, notes().at(-1)!.scores[0].p);
      const t = nowS() + 30;
      due.push({ at: t * 1000 + delay, r: record(op, "Q1DX", t), own });
    }
    // Made just before the version's start, and received long after it: version 0's.
    const before = record("Q0BB", "Q1DX", S1 / 1000 - 30);
    due.push({ at: S1 + 3 * DAY, r: before, own: false });
    due.sort((a, b) => a.at - b.at);
    for (const d of due) {
      await alarmsUntil(d.at);
      await send([d.r]);
    }
    const to = Math.floor(Date.now() / HOUR) * HOUR + HOUR;
    await alarmsUntil(to + HOUR + 60_000);

    const read = await outcomes.readOut(S1, to, 1);
    const blind = db.prepare("SELECT hour, blind FROM fingerprints WHERE hour >= ? AND hour < ?").all(S1, to) as { hour: number; blind: string }[];
    const list = async (path: string) => (await call(path)).json();
    const w = {
      doc: PARAMS, outcomes: await list("/v0/outcomes"), notes: await list("/v0/scores"),
    };
    // Throws unless every row the grader makes from the export is the server's, copy and all.
    const g = gradedCalls({ ...read, owner_only: { blind_salts: Object.fromEntries(blind.map((h) => [hourName(h.hour), h.blind])) } }, w);
    const own = due.filter((d) => d.own);
    expect(own).toHaveLength(3);
    expect(g).toMatchObject({ attempts: cases.length + own.length, noScore: 0 });
    const rows = read.graded.flatMap((h: { rows: string[] }) => h.rows.map((s) => JSON.parse(s).pub as { p: number | null }));
    expect(rows).toHaveLength(2 * cases.length);
    // Without a copy a row has no p; the call before the start is version 0's, shown by its hash alone.
    expect(rows.filter((r: { p: number | null }) => r.p === null)).toHaveLength(cases.length - own.length);
    for (const d of own) expect(g.calls.map((c: { p: number }) => c.p)).toContain(scored.get(d.r.call));
    expect(read.graded.flatMap((h: { others: { version: number }[] }) => h.others.map((o) => o.version))).toEqual([0]);
  });
});
