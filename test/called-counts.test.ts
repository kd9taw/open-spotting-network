// Decision 226 (b): the called station's history (inputs 12 to 14) is kept as running counts per
// station, written as records are indexed, so a request reads a few numbers whatever the number of
// records. Its values must be what the per-request read gave (src/score-inputs.ts calledBefore over
// every record held of calls to the station, as the code before the counts read them) at the same
// moment, in every case: late and conflicting records, boundary times, every form of a callsign,
// a removal, an undo, a record sent again and the 30-day deletion. Made-up Q0 callsigns only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Outcomes } = await import("../src/outcomes");
const { FeedBridge } = await import("../src/feed-bridge");
const { default: worker } = await import("../src/index");
const { calledBefore } = await import("../src/score-inputs");
const { base } = await import("../src/gate0");
const { Server } = await import("./inputs-server");
const C = { Outcomes, FeedBridge, worker };
type DatabaseSync = import("node:sqlite").DatabaseSync;
type CallOutcome = import("../src/intake").CallOutcome;

const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const T0 = 1_800_000_000; // seconds, on the hour
const HOUR = 3_600_000, DAY = 24 * HOUR;
let s: InstanceType<typeof Server>;

beforeEach(() => {
  vi.useFakeTimers({ now: T0 * 1000, toFake: ["Date"] });
  vi.spyOn(console, "log").mockImplementation(() => {});
  s = new Server(C);
  s.windowInputs = async (q: { targets: string[] }) => ({ state: "cold", row: null, inputs: q.targets.map(() => null), at: T0 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const record = (x: Record<string, unknown> = {}) => ({
  v: 1, kind: "call", call: "Q0OA", app: "osn-companion/0.3.1", t: Math.floor(Date.now() / 1000) - 60, band: "20m", mode: "FT8", me: "FN31", dx: "Q0DA",
  snr: -5, snrAge: 10, ntx: 2, init: "me", p: null, shown: false, ok: true, logged: false, ...x,
});

/**
 * The read of the code before the counts (c431cef), word for word: every record of calls to the
 * stations by the index of called stations, stored before T and not set aside, through calledBefore.
 */
function perRequestRead(db: DatabaseSync, targets: string[], call: string, T: number) {
  const to = (db.prepare("SELECT id FROM called_to").all()[0] as { id: number } | undefined)?.id ?? 0;
  if (db.prepare("SELECT 1 FROM outcome_rows WHERE id > ? LIMIT 1").all(to).length > 0) return { state: "filling" };
  const by = new Map(targets.map((t) => [base(t), [] as { at: number; record: CallOutcome }[]]));
  const rows = db.prepare(
    `SELECT c.dx, outcome_rows.at, outcome_rows.record FROM json_each(?) d CROSS JOIN called_rows c ON c.dx = d.value CROSS JOIN outcome_rows ON outcome_rows.id = c.id
     WHERE outcome_rows.at < ? AND NOT EXISTS (SELECT 1 FROM set_aside s WHERE s.call = outcome_rows.record ->> 'call' AND outcome_rows.at <= s.at)`,
  ).all(JSON.stringify([...by.keys()]), T) as { dx: string; at: number; record: string }[];
  for (const r of rows) by.get(r.dx)!.push({ at: r.at, record: JSON.parse(r.record) as CallOutcome });
  return { state: "ready", of: Object.fromEntries([...by].map(([dx, list]) => [dx, calledBefore(list, call, T)])) };
}

/** A small seeded generator, so a failing case can be played again. */
function random(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
  return { next, pick };
}

const SENDERS = ["Q0OA", "Q0OB", "Q0OC", "Q0OB/P", "Q0TEST"];
const STATIONS = [["Q0DA", "Q0DA/P", "EA8/Q0DA"], ["Q0DB", "Q0DB/MM"], ["Q0DC"]] as const;
const ASKERS = ["Q0OA", "Q0OB/P", "Q0OC", "Q0OD", "Q0DA"];
/** The copy stored last, read from the database: the owner's list leaves out copies set aside. */
const lastCopy = () => {
  const r = s.db.prepare("SELECT at, note FROM score_rows ORDER BY id DESC LIMIT 1").all()[0] as { at: number; note: string };
  return { at: r.at, note: JSON.parse(r.note) as import("../src/intake").ScoreNote };
};
const AGO_S = [0, 1, 30, 59, 300, 599, 600, 601, 900, 3_600, 86_400, 6 * 86_400];
const STEPS_MS = [0, 1, 999, 1_000, 30_000, 60_000, 120_000, 599_000, 600_000, 601_000, HOUR, DAY, 31 * DAY];

/** 500 steps through the real routes, over a second of work on an idle machine: a busy one takes many times that. */
const LONG = { timeout: 60_000 };

describe("the running counts give what the per-request read gave", () => {
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    it(`at every request of a made-up history of sends, conflicts, removals, undos, deletions and time (seed ${seed})`, LONG, async ({ signal }) => {
      const r = random(seed);
      const sent: (Omit<ReturnType<typeof record>, "snr"> & { snr: number | null })[] = [];
      let compared = 0, nonzero = 0, recent = 0;
      for (let step = 0; step < 500; step++) {
        signal.throwIfAborted(); // out of time: the server and the clock are the next test's
        const what = r.next();
        const nowS = Math.floor(Date.now() / 1000);
        if (what < 0.3) {
          // A record as the intake takes it, made up to six days ago.
          const x = record({ call: r.pick(SENDERS), dx: r.pick(r.pick(STATIONS)), t: nowS - r.pick(AGO_S), ok: r.next() < 0.5, init: r.pick(["me", "cq", "tail"]), ntx: r.pick([2, 3]) });
          await s.call("POST", "/v0/outcome", { records: [x] });
          sent.push(x);
        } else if (what < 0.4 && sent.length) {
          // The same call again with another outcome: two records that disagree.
          const x = { ...r.pick(sent), ok: r.next() < 0.5, snr: r.pick([-5, -9, null]) };
          if ((x.t as number) >= nowS - 6 * 86_400) await s.call("POST", "/v0/outcome", { records: [x] });
          else s.db.prepare("INSERT OR IGNORE INTO outcome_rows (at, sender, record) VALUES (?, 'm', ?)").all(Date.now(), JSON.stringify(x));
          sent.push(x);
        } else if (what < 0.47) {
          // Stored by code from before, under a suffixed form, as one transmission, or made later
          // than now; stored now, or later than now.
          const x = record({ call: r.pick(["Q0OB/P", "Q0OC/QRP", "Q0OA"]), dx: r.pick(r.pick(STATIONS)), t: nowS + r.pick([-700, -30, 0, 5, 700]), ntx: r.pick([1, 2]), ok: r.next() < 0.5 });
          s.db.prepare("INSERT OR IGNORE INTO outcome_rows (at, sender, record) VALUES (?, 'm', ?)").all(Date.now() + r.pick([0, 0, 1, 2_000]), JSON.stringify(x));
          sent.push(x);
        } else if (what < 0.53) {
          await s.call(r.next() < 0.6 ? "POST" : "DELETE", "/v0/removal", { call: r.pick(["Q0OA", "Q0OB", "Q0OB/P", "Q0OC/QRP", "Q0OC"]) });
        } else if (what < 0.68) {
          vi.setSystemTime(Date.now() + r.pick(STEPS_MS));
        } else if (what < 0.75) {
          await s.alarm();
        } else {
          const call = r.pick(ASKERS);
          const targets = STATIONS.filter(() => r.next() < 0.7).map((forms) => r.pick(forms));
          if (!targets.length) continue;
          await s.score({ call, targets });
          const { at: T, note } = lastCopy();
          const want = perRequestRead(s.db, targets, call, T);
          expect(note.inputs!.history, `step ${step}`).toBe(want.state);
          if (want.state !== "ready") continue;
          for (const t of targets) {
            const w = want.of![base(t)]!;
            expect(note.inputs!.of[base(t)]!.slice(7), `step ${step}, ${call} asking of ${t} at ${T}`).toEqual([w.n, w.ok, w.n10m]);
            compared++;
            if (w.n) nonzero++;
            if (w.n10m) recent++;
          }
        }
      }
      // The counts are the sum over attempt keys of what each gives, never below 0, none kept at 0.
      const keys = new Map<string, { dx: string; caller: string; counts: number; ok: number }[]>();
      for (const k of s.db.prepare("SELECT dx, caller, key, counts, ok FROM called_by").all() as { dx: string; caller: string; key: string; counts: number; ok: number }[]) {
        keys.set(`${k.dx} ${k.key}`, [...(keys.get(`${k.dx} ${k.key}`) ?? []), k]);
      }
      const want = new Map<string, { n: number; ok: number }>();
      for (const g of keys.values()) {
        if (g.length !== 1 || !g[0]!.counts) continue;
        const w = want.get(`${g[0]!.dx} ${g[0]!.caller}`) ?? { n: 0, ok: 0 };
        want.set(`${g[0]!.dx} ${g[0]!.caller}`, { n: w.n + 1, ok: w.ok + g[0]!.ok });
      }
      const held = s.db.prepare("SELECT dx, caller, n, ok FROM called_counts").all() as { dx: string; caller: string; n: number; ok: number }[];
      expect(new Map(held.map((r) => [`${r.dx} ${r.caller}`, { n: r.n, ok: r.ok }]))).toEqual(want);
      expect(s.db.prepare("SELECT * FROM called_counts WHERE n <= 0 OR ok < 0 OR ok > n UNION ALL SELECT dx, '', n, ok FROM called_totals WHERE n <= 0 OR ok < 0 OR ok > n").all()).toEqual([]);
      // The case is not empty: counts and calls in the last 10 minutes were compared.
      expect(compared).toBeGreaterThan(80);
      expect(nonzero).toBeGreaterThan(40);
      expect(recent).toBeGreaterThan(5);
    });
  }

  it("counts a record from when it was stored, drops both of two that disagree from when the second came, at each boundary", async () => {
    const at = (ms: number) => vi.setSystemTime(ms);
    const history = async (call = "Q0OP") => {
      await s.score({ call, targets: ["Q0DA"] });
      const { at: T, note } = lastCopy();
      const w = perRequestRead(s.db, ["Q0DA"], call, T).of!.Q0DA!;
      expect(note.inputs!.of.Q0DA!.slice(7)).toEqual([w.n, w.ok, w.n10m]);
      return [w.n, w.ok, w.n10m];
    };
    // Made exactly 600 s before the request: not in its last 10 minutes; a millisecond before then, in them.
    s.db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, 'm', ?)").all(T0 * 1000 - 5, JSON.stringify(record({ t: T0 - 600 })));
    await s.alarm();
    expect(await history()).toEqual([1, 1, 0]);
    at(T0 * 1000 - 1);
    expect(await history()).toEqual([1, 1, 1]);
    // Made a second ahead of when it was stored: not before a request until after that second.
    at(T0 * 1000);
    await s.outcome(record({ t: T0 + 1, dx: "Q0DA/P" }));
    at(T0 * 1000 + 1000);
    expect(await history()).toEqual([1, 1, 0]);
    at(T0 * 1000 + 1001);
    expect(await history()).toEqual([2, 2, 1]);
    // Stored after the request, then in its millisecond: not yet held; then held.
    s.db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, 'm', ?)").all(T0 * 1000 + 1002, JSON.stringify(record({ t: T0 - 900, call: "Q0OB" })));
    await s.alarm();
    expect(await history()).toEqual([2, 2, 1]);
    at(T0 * 1000 + 1002);
    expect(await history()).toEqual([2, 2, 1]);
    at(T0 * 1000 + 1003);
    expect(await history()).toEqual([3, 3, 1]);
    // The same call with another outcome, stored later than the request, then held: both go.
    s.db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, 'm', ?)").all(T0 * 1000 + 5000, JSON.stringify(record({ t: T0 - 900, call: "Q0OB", ok: false })));
    await s.alarm();
    expect(await history()).toEqual([3, 3, 1]);
    at(T0 * 1000 + 5001);
    expect(await history()).toEqual([2, 2, 1]);
    // The asker's own calls are not counted, in any form.
    expect(await history("Q0OB/P")).toEqual([2, 2, 1]);
    expect(await history("Q0OA/P")).toEqual([0, 0, 0]);
  });

  it("loses an operator's calls at a removal, has them back at an undo, and lets go of them with the records 30 days on", async () => {
    const history = async () => {
      await s.score({ targets: ["Q0DA"] });
      const { at: T, note } = lastCopy();
      const w = perRequestRead(s.db, ["Q0DA"], "Q0OP", T).of!.Q0DA!;
      expect(note.inputs!.of.Q0DA!.slice(7)).toEqual([w.n, w.ok, w.n10m]);
      return [w.n, w.ok];
    };
    await s.outcome(record({ t: T0 - 4000 }));
    await s.outcome(record({ call: "Q0OB", ok: false, t: T0 - 4000 }));
    s.db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, 'm', ?)").all(Date.now(), JSON.stringify(record({ call: "Q0OA/P", t: T0 - 4001 })));
    await s.alarm();
    vi.setSystemTime(Date.now() + 1000);
    expect(await history()).toEqual([3, 2]);
    await s.call("POST", "/v0/removal", { call: "Q0OA" });
    expect(await history()).toEqual([1, 0]);
    await s.call("DELETE", "/v0/removal", { call: "Q0OA/M" });
    expect(await history()).toEqual([3, 2]);
    await s.call("POST", "/v0/removal", { call: "Q0OA" });
    // One sent again is a new upload, and one more conflicts with it after the removal.
    vi.setSystemTime(Date.now() + 1000);
    await s.outcome(record({ t: T0 - 4000 }));
    await s.outcome(record({ t: T0 - 3000 }));
    s.db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, 'm', ?)").all(Date.now(), JSON.stringify(record({ t: T0 - 3000, ok: false })));
    await s.alarm();
    vi.setSystemTime(Date.now() + 1000);
    expect(await history()).toEqual([2, 1]);
    vi.setSystemTime(Date.now() + 31 * DAY);
    await s.alarm();
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM outcome_rows").all()).toEqual([{ n: 4 }]);
    expect(await history()).toEqual([2, 1]);
  });

  it("keeps the counts right when code without them stored, set aside, brought back and deleted records meanwhile", async () => {
    const history = async () => {
      await s.score({ targets: ["Q0DA"] });
      const { at: T, note } = lastCopy();
      if (note.inputs!.history !== "ready") return [note.inputs!.history];
      const w = perRequestRead(s.db, ["Q0DA"], "Q0OP", T).of!.Q0DA!;
      expect(note.inputs!.of.Q0DA!.slice(7)).toEqual([w.n, w.ok, w.n10m]);
      return [note.inputs!.history, w.n, w.ok];
    };
    await s.outcome(record({ t: T0 - 4000 }));
    await s.outcome(record({ call: "Q0OB", t: T0 - 4000 }));
    vi.setSystemTime(Date.now() + 1000);
    expect(await history()).toEqual(["ready", 2, 2]);
    // What code from before does, done here by hand: a removal, records stored and indexed by called
    // station only, the 30-day deletion with its index's tidying, and a removal undone.
    s.db.prepare("INSERT INTO set_aside (call, at) VALUES ('Q0OA', ?)").all(Date.now());
    s.db.prepare("INSERT INTO set_aside (call, at) VALUES ('Q0OB', ?)").all(Date.now());
    vi.setSystemTime(Date.now() + 31 * DAY);
    s.db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, 'm', ?)").all(Date.now(), JSON.stringify(record({ call: "Q0OC", t: Math.floor(Date.now() / 1000) - 4000 })));
    s.db.prepare("INSERT OR REPLACE INTO called_rows (id, dx) VALUES (3, 'Q0DA')").all();
    s.db.prepare("INSERT OR REPLACE INTO called_to (one, id) VALUES (1, 3)").all();
    s.db.prepare("DELETE FROM outcome_rows WHERE record ->> 'call' = 'Q0OA'").all();
    s.db.prepare("DELETE FROM set_aside WHERE call = 'Q0OA'").all();
    s.db.prepare("DELETE FROM set_aside WHERE call = 'Q0OB'").all();
    s.db.prepare("DELETE FROM called_rows WHERE id NOT IN (SELECT id FROM outcome_rows)").all();
    s.restart();
    vi.setSystemTime(Date.now() + 1000);
    expect(await history()).toEqual(["filling"]);
    await s.alarm();
    vi.setSystemTime(Date.now() + 1000);
    expect(await history()).toEqual(["ready", 2, 2]);
  });

  it("gives none while records deleted by code without the counts are still in them, then the right values", async () => {
    await s.outcome(record({ t: T0 - 4000 }));
    await s.outcome(record({ call: "Q0OB", t: T0 - 4000 }));
    vi.setSystemTime(Date.now() + 1000);
    s.db.prepare("INSERT INTO set_aside (call, at) VALUES ('Q0OA', ?)").all(Date.now());
    vi.setSystemTime(Date.now() + 31 * DAY);
    // The 30-day deletion as the code before the counts does it, nothing else stored meanwhile.
    s.db.prepare("DELETE FROM outcome_rows WHERE record ->> 'call' = 'Q0OA'").all();
    s.db.prepare("DELETE FROM set_aside").all();
    s.db.prepare("DELETE FROM called_rows WHERE id NOT IN (SELECT id FROM outcome_rows)").all();
    await s.score({ targets: ["Q0DA"] });
    expect(lastCopy().note.inputs!.history).toBe("filling");
    await s.alarm();
    await s.score({ targets: ["Q0DA"] });
    const { at: T, note } = lastCopy();
    expect(note.inputs!.history).toBe("ready");
    expect(note.inputs!.of.Q0DA!.slice(7)).toEqual([1, 1, 0]);
    expect(perRequestRead(s.db, ["Q0DA"], "Q0OP", T).of!.Q0DA).toEqual({ n: 1, ok: 1, n10m: 0 });
  });
});

describe("a removal and the counts (decisions 75, 219 and 226)", () => {
  /** The called_* tables holding any row that names `call` in any form. */
  const naming = (call: string) =>
    (s.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'called\\_%' ESCAPE '\\'").all() as { name: string }[])
      .map((t) => t.name).filter((t) => JSON.stringify(s.db.prepare(`SELECT * FROM ${t}`).all()).includes(call));
  const counts = () => ["called_by", "called_counts", "called_totals"].map((t) => s.db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all());
  const same = async (call = "Q0OP") => {
    await s.score({ call, targets: ["Q0DA", "Q0DB"] });
    const { at: T, note } = lastCopy();
    const want = perRequestRead(s.db, ["Q0DA", "Q0DB"], call, T);
    expect(note.inputs!.history).toBe("ready");
    for (const dx of ["Q0DA", "Q0DB"]) expect(note.inputs!.of[dx]!.slice(7)).toEqual([want.of![dx]!.n, want.of![dx]!.ok, want.of![dx]!.n10m]);
    return want.of;
  };

  it("takes out every row naming the operator, in every form, puts the counts back at an undo, and keeps none after the 30-day deletion", async () => {
    await s.outcome(record({ t: T0 - 4000 }));
    await s.outcome(record({ t: T0 - 4000, dx: "Q0DB", ok: false }));
    await s.outcome(record({ t: T0 - 3000, dx: "Q0DB", init: "cq" }));
    await s.outcome(record({ call: "Q0OB", t: T0 - 4000 }));
    // Stored under a suffixed form by code from before, and two that disagree about one call.
    s.db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, 'm', ?)").all(Date.now(), JSON.stringify(record({ call: "Q0OA/P", t: T0 - 5000 })));
    s.db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, 'm', ?)").all(Date.now(), JSON.stringify(record({ call: "Q0OC", t: T0 - 5000 })));
    s.db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, 'm', ?)").all(Date.now(), JSON.stringify(record({ call: "Q0OC", t: T0 - 5000, ok: false })));
    await s.alarm();
    vi.setSystemTime(Date.now() + 1000);
    const before = await same();
    const kept = counts();
    expect(naming("Q0OA")).toEqual(["called_by", "called_counts"]);
    // Nothing kept for a count come to nothing: the two that disagree give none.
    expect(naming("Q0OC")).toEqual(["called_by"]);
    expect(s.db.prepare("SELECT * FROM called_counts WHERE n = 0 AND ok = 0").all()).toEqual([]);

    const removed = JSON.parse((await s.call("POST", "/v0/removal", { call: "Q0OA/M" })).text);
    expect(removed).toMatchObject({ outcomes: 4, counted: 4 });
    expect(naming("Q0OA")).toEqual([]);
    expect(await same()).toEqual({ Q0DA: { n: 1, ok: 1, n10m: 0 }, Q0DB: { n: 0, ok: 0, n10m: 0 } });

    const back = JSON.parse((await s.call("DELETE", "/v0/removal", { call: "Q0OA" })).text);
    expect(back).toMatchObject({ outcomes: 4, counted: 4 });
    expect(counts()).toEqual(kept);
    expect(await same()).toEqual(before);

    await s.call("POST", "/v0/removal", { call: "Q0OA" });
    expect(naming("Q0OA")).toEqual([]);
    vi.setSystemTime(Date.now() + 31 * DAY);
    await s.alarm();
    expect(s.db.prepare("SELECT COUNT(*) AS n FROM outcome_rows WHERE record ->> 'call' LIKE 'Q0OA%'").all()).toEqual([{ n: 0 }]);
    expect(naming("Q0OA")).toEqual([]);
    await same();
    // The owner's count of rows held under a suffixed form names the counts' too.
    expect(JSON.parse((await s.call("GET", "/v0/removals/suffixed")).text)).toEqual({ outcomes: 0, stations: 0, scores: 0, counted: 0 });
  });

  it("takes a removal made by code without the counts out of them before the history is given again", async () => {
    await s.outcome(record({ t: T0 - 4000 }));
    await s.outcome(record({ call: "Q0OB", t: T0 - 4000 }));
    vi.setSystemTime(Date.now() + 1000);
    // What that code does at a removal, by hand: it knows nothing of the counts.
    s.db.prepare("INSERT INTO set_aside (call, at) VALUES ('Q0OA', ?)").all(Date.now());
    s.restart();
    await s.score({ targets: ["Q0DA"] });
    expect(lastCopy().note.inputs!.history).toBe("filling");
    await s.alarm();
    expect(naming("Q0OA")).toEqual([]);
    expect(await same()).toEqual({ Q0DA: { n: 1, ok: 1, n10m: 0 }, Q0DB: { n: 0, ok: 0, n10m: 0 } });
  });
});

describe("a request's read of the history", () => {
  it("is bounded whatever the number of records: 200,000 records, 250 stations, a burst of 60", async () => {
    const stations = Array.from({ length: 250 }, (_, i) => `Q0D${String(i).padStart(3, "0")}`);
    const now = T0 * 1000;
    const insert = s.db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, 'm', ?)");
    s.db.prepare("BEGIN").all();
    for (let i = 0; i < 200_000; i++) {
      // Spread over 30 days, a few in the last 10 minutes, a few conflicting.
      const t = T0 - 60 - ((i * 7919) % (30 * 86_400));
      insert.all(now - 1000 - (i % 1000), JSON.stringify(record({ call: `Q0O${i % 2000}`, dx: stations[i % 250], t, ok: i % 3 === 0, init: i % 11 ? "me" : "cq" })));
    }
    s.db.prepare("COMMIT").all();
    (s.outcomes as unknown as { calledStep: number }).calledStep = 20_000;
    const fill = s.outcomes as unknown as { tryIndexCalled(steps: number): void };
    fill.tryIndexCalled(20);
    vi.setSystemTime(now);
    const inner = s.outcomes as unknown as { calledBefore(targets: string[], call: string, now: number): { state: string; of?: Map<string, { n: number; ok: number; n10m: number }> } };
    let most = 0;
    s.hooks!.read = (_q, rows) => void (most = Math.max(most, rows));
    const times: number[] = [];
    for (let q = 0; q < 60; q++) {
      const targets = Array.from({ length: 25 }, (_, j) => stations[(q * 25 + j) % 250]!);
      const start = performance.now();
      const got = inner.calledBefore(targets, `Q0O${q}`, now);
      times.push(performance.now() - start);
      expect(got.state).toBe("ready");
      if (q % 20 === 0) {
        s.hooks!.read = undefined;
        const want = perRequestRead(s.db, targets, `Q0O${q}`, now);
        for (const t of targets) expect(got.of!.get(t)).toEqual(want.of![t]);
        s.hooks!.read = (_q, rows) => void (most = Math.max(most, rows));
      }
    }
    // No query of a request returns more rows than its stations and the records of the last 10 minutes
    // to them (a few hundred of 200,000 here), however many records there are.
    const recent = s.db.prepare("SELECT COUNT(*) AS n FROM outcome_rows WHERE record ->> 't' > ?").all(T0 - 600) as { n: number }[];
    expect(most).toBeLessThanOrEqual(Math.max(25, recent[0]!.n));
    // The time is printed, not asserted: a loaded machine makes any wall-time bound flaky; the row
    // bound above is what fails when the read grows with the record count.
    console.log(`calledBefore with 200,000 records: slowest of 60 requests ${times.sort((a, b) => a - b)[59]!.toFixed(2)} ms`);
  }, 300_000);
});
