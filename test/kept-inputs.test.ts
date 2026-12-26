// Decision 154: score version 1's inputs 1 to 14, worked out for each score request that keeps a
// copy and kept beside the copy's scores under version 0. The reply, `p`, the fingerprint chain
// and every reader of a copy stay as they were.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import golden from "./score-inputs-golden.json";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Outcomes } = await import("../src/outcomes");
const { FeedBridge } = await import("../src/feed-bridge");
const { default: worker } = await import("../src/index");
const { INPUTS, inputsOf } = await import("../src/score-inputs");
const { scoreFor, noteIndex } = await import("../src/gate0");
const { Server, playGolden, ctxOver, filler } = await import("./inputs-server");
const C = { Outcomes, FeedBridge, worker };

// Node has no crypto.subtle.timingSafeEqual; the Workers runtime does.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const T0 = 1_800_000_000; // seconds, on the hour
const realTimeout = setTimeout;
const HOUR = 3_600_000, DAY = 24 * HOUR;
const at = (ms: number) => vi.setSystemTime(ms);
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
  v: 1, kind: "call", call: "Q0OS", app: "osn-companion/0.3.1", t: Math.floor(Date.now() / 1000) - 60, band: "20m", mode: "FT8", me: "FN31", dx: "Q0DA",
  snr: -5, snrAge: 10, ntx: 2, init: "me", p: null, shown: false, ok: true, logged: false, ...x,
});
/** [n, contacts, calls in the last 10 minutes] of Q0DA in a copy made now, and the history's state. */
async function history(target = "Q0DA") {
  await s.score({ targets: [target] });
  const { inputs } = (await s.lastCopy()).note;
  return { state: inputs!.history, got: inputs!.of.Q0DA!.slice(7) };
}
const ready = (n: number, ok: number, n10 = n) => ({ state: "ready", got: [n, ok, n10] });
const tables = (q: string) => s.db.prepare(q).all() as Record<string, unknown>[];

describe("the kept inputs are the frozen test's", () => {
  it("gives features.py's value for every input of every station, window edges included", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date"] });
    const played = await playGolden(C);
    const copies = await played.copies();
    expect(INPUTS).toEqual(golden.inputs);
    expect(copies).toHaveLength(golden.requests.length);
    let seen = 0;
    golden.requests.forEach((q, i) => {
      const { note, at: T } = copies[i]!;
      expect(T).toBe(q.at);
      expect(note.inputs).toMatchObject({ window: "ready", history: "ready", at: Math.floor(q.at / 1000) });
      q.targets.forEach((t, j) => {
        const got = inputsOf(note.scores[j]!, note.inputs!);
        t.want.forEach((w, k) => {
          const why = `request ${i}, ${t.call}, ${INPUTS[k]}`;
          if (w === null) expect(got[k], why).toBeNull();
          else expect(got[k], why).toBeCloseTo(w, 12);
          seen++;
        });
      });
    });
    expect(seen).toBe(131 * 14);
  }, 60_000);

  it("keeps counts in place of their logarithms without losing any, up to a full ring", () => {
    let wrong = 0;
    for (let n = 0; n <= 1_400_000; n++) if (Math.round(Math.expm1(Math.log1p(n))) !== n) wrong++;
    expect(wrong).toBe(0);
  });
});

describe("the reply and the rest of the copy do not change", () => {
  const SCORES = [{ call: "Q0DA", p: null, show: false }, { call: "Q0DB/P", p: null, show: false }];
  const ask = { targets: [{ call: "Q0DA", snr: -7 }, "Q0DB/P"], app: "nexus/1.30.0" };

  it("gives the same bytes whatever becomes of the inputs, and the same entries in the copy", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    s.estimates = [{ h: 0.31, basis: "own" }, null];
    await s.outcome(record());
    const answers: string[] = [];
    const ways = [
      s.windowInputs,
      async (q: { targets: string[] }) => ({ state: "ready", row: T0 * 1000, at: T0, inputs: q.targets.map(() => ({ ops_snr_med: -3, ops_near1500_snr: null, ops_near1500_n: 0, dx_heard_me30: 0, dx_heard_me_snr: null, dxs_snr_med: null, dxs_n30: 0 })) }),
      async () => { throw new Error("no such method"); },
      () => { throw new Error("no such method"); },
      async () => "nonsense",
    ];
    for (const way of ways) {
      s.windowInputs = way as never;
      answers.push(await s.score(ask));
    }
    const { ATTRIBUTION } = await import("../src/intake");
    // Written out, so a change to the reply fails whatever the code says.
    expect(new Set(answers)).toEqual(new Set([JSON.stringify({ v: 1, asOf: T0, ttl: 120, me: null, scores: SCORES, attribution: ATTRIBUTION })]));
    for (const { note } of await s.copies()) {
      const { inputs, ...rest } = note;
      expect(inputs).toBeDefined();
      expect(JSON.stringify(rest)).toBe(
        '{"call":"Q0OP","band":"20m","mode":"FT8","app":"nexus/1.30.0","scores":[{"call":"Q0DA","p":null,"show":false,"h":0.31,"basis":"own","snr":-7,"version":0},{"call":"Q0DB/P","p":null,"show":false,"h":null,"basis":null,"version":0}]}');
    }
  });

  it("asks for nothing and keeps nothing when the request says not to keep a copy", async () => {
    const asked = vi.fn();
    s.windowInputs = asked;
    await s.score({ keep: false });
    expect(asked).not.toHaveBeenCalled();
    expect(await s.copies()).toEqual([]);
  });

  it("hashes the same grading row and chain with the inputs kept as without", async () => {
    // The chain's random bytes made the same for both servers.
    vi.spyOn(crypto, "getRandomValues").mockImplementation(((a: Uint8Array) => a.fill(7)) as never);
    const chain = async (keep: boolean) => {
      at(T0 * 1000);
      s = new Server(C);
      s.estimates = [{ h: 0.31, basis: "own" }];
      s.windowInputs = async () => ({ state: "cold", row: null, at: T0, inputs: [null] });
      await s.alarm();
      await s.score({});
      if (!keep) s.db.prepare("UPDATE score_rows SET note = json_remove(note, '$.inputs')").all();
      at(T0 * 1000 + 60_000);
      await s.outcome(record({ call: "Q0OP", t: T0 + 30 }));
      for (let h = 1; h <= 3; h++) { at(T0 * 1000 + h * HOUR); await s.alarm(); }
      const rows = tables("SELECT row FROM chain_rows");
      expect(rows).toHaveLength(1);
      return { rows, hashes: tables("SELECT hour, hash FROM fingerprints ORDER BY hour") };
    };
    const without = await chain(false);
    expect(await chain(true)).toEqual(without);
    // What a call is graded by has the fields it had.
    const copies = await s.copies();
    expect(copies[0]!.note.inputs).toBeDefined();
    expect(Object.keys(scoreFor(noteIndex(copies), { at: T0 * 1000 + 60_000, record: record({ call: "Q0OP", t: T0 + 30 }) as never })!)).toEqual(["call", "p", "show", "h", "basis", "version"]);
  });
});

describe("the window's state", () => {
  it("is recorded with the clock's stamp, its inputs missing unless ready, and the history kept all the same", async () => {
    await s.startFeed();
    s.windowInputs = (q) => s.feed.windowInputs(q);
    await s.outcome(record());
    at(T0 * 1000 + 5_400);
    // Just started on an empty capture: two hours of rows are not known.
    await s.score({});
    expect((await s.lastCopy()).note.inputs).toEqual({ at: T0 + 5, row: null, window: "cold", history: "ready", of: { Q0DA: [null, null, null, null, null, null, null, 1, 1, 1] } });
    const spot = ["Q0OP", "FN31", "Q0DA", "JO21", "20m", "FT8", -4];
    for (let t = 0; t <= 2 * 3600; t += 60) { at((T0 + 10 + t) * 1000); await s.addSpots({ at: Date.now(), spots: [spot, ...filler(t > 5400 ? 1_000 : 0)] }); }
    const row = (T0 + 10 + 7200) * 1000;
    await s.score({});
    expect((await s.lastCopy()).note.inputs).toEqual({ at: row / 1000, row, window: "ready", history: "ready", of: { Q0DA: [-4, -4, 1, 1, -4, null, 0, 1, 1, 0] } });
    at(row + 91_000);
    await s.score({});
    expect((await s.lastCopy()).note.inputs).toEqual({ at: row / 1000 + 91, row, window: "stale", history: "ready", of: { Q0DA: [null, null, null, null, null, null, null, 1, 1, 0] } });
  });

  it("is short, with no spot input, while the feed is nearly silent; the reply is the same", async () => {
    await s.startFeed();
    s.windowInputs = (q) => s.feed.windowInputs(q);
    s.estimates = [{ h: 0.31, basis: "own" }];
    await s.outcome(record());
    const spot = ["Q0OP", "FN31", "Q0DA", "JO21", "20m", "FT8", -4];
    // Two hours of a busy feed, then a few spots a minute: never stale, and the operator still among them.
    const replies: string[] = [];
    for (let t = 0; t <= 8100; t += 60) {
      at((T0 + 10 + t) * 1000);
      await s.addSpots({ at: Date.now(), spots: [spot, ...filler(t > 5400 && t <= 7200 ? 1_000 : 2)] });
      if (t === 7200 || t === 8100) replies.push(await s.score({}));
    }
    const { ATTRIBUTION } = await import("../src/intake");
    expect(replies).toEqual([7210, 8110].map((t) => JSON.stringify({ v: 1, asOf: T0 + t, ttl: 120, me: null, scores: [{ call: "Q0DA", p: null, show: false }], attribution: ATTRIBUTION })));
    const [busy, quiet] = (await s.copies()).map((c) => c.note);
    expect(busy!.inputs!.window).toBe("ready");
    expect(quiet!.inputs).toEqual({ at: T0 + 8110, row: (T0 + 8110) * 1000, window: "short", history: "ready", of: { Q0DA: [null, null, null, null, null, null, null, 1, 1, 0] } });
    expect(quiet!.scores).toEqual(busy!.scores);
  });

  describe("in a burst, and while the bridge reloads", () => {
    const ask = (x: object = {}) => s.feed.windowInputs({ call: "Q0OP", band: "20m", mode: "FT8", targets: ["Q0DA"], ...x });
    /** The bridge's store, its reload under way until `done`; `passes` the seconds it was asked for inputs at. */
    async function reloading() {
      await s.startFeed();
      const store = (s.feed as unknown as { store: { ready: Promise<void>; inputsNow(q: { at: number }, settled: boolean): object; sentSpotsRead: number } }).store;
      let done!: () => void;
      store.ready = new Promise((r) => (done = r));
      const passes: number[] = [], inputsNow = store.inputsNow.bind(store);
      store.inputsNow = (q, settled) => (passes.push(q.at), inputsNow(q, settled));
      return { store, done, passes };
    }
    /** Lets what does not wait for a timer finish. */
    const others = async () => { for (let i = 0; i < 50; i++) await new Promise((r) => realTimeout(r, 1)); };
    beforeEach(() => void vi.useFakeTimers({ now: T0 * 1000, toFake: ["Date", "setTimeout", "clearTimeout"] }));

    it("works each request out once after a reload, as of then", async () => {
      const { done, passes } = await reloading();
      const asked = [ask(), ask(), ask()];
      at((T0 + 8) * 1000);
      done();
      for (const a of await Promise.all(asked)) expect(a.at).toBe(T0 + 8);
      expect(passes).toEqual([T0 + 8, T0 + 8, T0 + 8]);
    });

    it("waits no longer than the Worker: as long as hearsYou waits, or a second where it answers at once", async () => {
      await reloading();
      const answered: string[] = [];
      for (const [name, x] of [["scored", {}], ["band", { band: "6m" }], ["mode", { mode: "FT4" }]] as const) void ask(x).then((a) => answered.push(`${name} ${a.state}`));
      await vi.advanceTimersByTimeAsync(999);
      expect(answered).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(answered).toEqual(["band cold", "mode cold"]);
      await vi.advanceTimersByTimeAsync(8_999);
      expect(answered).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(answered[2]).toBe("scored cold");
    });

    it("lets 100 wait and turns the rest away as busy, which their copies say", async () => {
      const { done, passes } = await reloading();
      const waiting = Array.from({ length: 100 }, () => ask());
      expect(await ask()).toEqual({ at: T0, state: "busy", row: null, inputs: [] });
      s.windowInputs = (q) => s.feed.windowInputs(q);
      await s.score({});
      expect((await s.lastCopy()).note.inputs).toMatchObject({ at: T0, row: null, window: "busy", of: { Q0DA: [null, null, null, null, null, null, null, 0, 0, 0] } });
      expect(passes).toEqual([]);
      done();
      await Promise.all(waiting);
      expect(passes).toHaveLength(100);
      expect((await ask()).state).not.toBe("busy");
    });

    it("answers 60 requests without their inputs a second after the bridge said who hears them, not before, and says nothing of them", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      s.windowInputs = () => new Promise(() => {});
      let answered = 0;
      const all = Array.from({ length: 60 }, () => s.score({}).then(() => answered++));
      while (vi.getTimerCount() < 60) await others();
      await vi.advanceTimersByTimeAsync(999);
      await others();
      expect(answered).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all(all);
      expect(vi.getTimerCount()).toBe(0);
      expect((await s.lastCopy()).note.inputs).toMatchObject({ at: null, row: null, window: "failed", history: "ready" });
      s.windowInputs = async () => { throw new Error("reset"); };
      await s.score({});
      expect((await s.lastCopy()).note.inputs!.window).toBe("failed");
      const text = JSON.stringify(logged.mock.calls);
      expect(text).toContain("reset");
      for (const detail of ["Q0OP", "Q0DA", "FN31"]) expect(text).not.toContain(detail);
    });
  });
});

/** The running counts of calls to each station (decision 226), and what they are kept from. */
const COUNTS = /\bcalled_(by|counts|totals|counted|redo)\b/;
const WRITE = /^\s*(INSERT|UPDATE|DELETE)/;

describe("the called station's history", () => {
  it("answers and keeps the copy when the history cannot be read, and stores a record when the counts cannot be written", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    s.hooks!.fault = (q) => { if (COUNTS.test(q) && WRITE.test(q)) throw new Error("disk"); };
    await s.outcome(record());
    expect(tables("SELECT id FROM outcome_rows")).toHaveLength(1);
    expect(await history()).toEqual({ state: "filling", got: [null, null, null] });
    s.hooks!.fault = undefined;
    await s.outcome(record({ t: T0 - 61 }));
    at(Date.now() + 1);
    expect(await history()).toEqual(ready(2, 2));
    s.hooks!.fault = (q) => { if (COUNTS.test(q)) throw new Error("disk"); };
    expect(await history()).toEqual({ state: "failed", got: [null, null, null] });
  });

  it("takes every spelling of the called station, and leaves out the operator's own calls in any form", async () => {
    await s.outcome(record({ dx: "Q0DA/P" }));
    await s.outcome(record({ dx: "Q0DB" }));
    await s.outcome(record({ call: "Q0OP/P" }));
    at(Date.now() + 1);
    expect(await history("Q0DA/P")).toEqual(ready(1, 1));
  });

  it("counts a record from when it was stored, and drops both of two that disagree from when the second came", async () => {
    await s.outcome(record({ t: T0 - 900 }));
    // Stored in the request's own millisecond: not yet held.
    expect(await history()).toEqual(ready(0, 0));
    at(T0 * 1000 + 1);
    expect(await history()).toEqual(ready(1, 1, 0));
    // Made two days ago, sent now.
    await s.outcome(record({ t: T0 - 172_800, ok: false }));
    at(T0 * 1000 + 2);
    expect(await history()).toEqual(ready(2, 1, 0));
    await s.outcome(record({ t: T0 - 900, ok: false }));
    at(T0 * 1000 + 3);
    expect(await history()).toEqual(ready(1, 0, 0));
    // The copies made before are as they were.
    expect((await s.copies()).map((c) => c.note.inputs!.of.Q0DA!.slice(7, 9))).toEqual([[0, 0], [1, 1], [2, 1], [1, 0]]);
  });

  it("loses an operator's calls at a removal in any form, has them back at an undo, and lets go of them with the records", async () => {
    await s.outcome(record());
    await s.outcome(record({ call: "Q0OT", ok: false }));
    // Held under a suffixed form, as rows from before 2026-12-05 are.
    s.db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, 'm', ?)").all(Date.now(), JSON.stringify(record({ call: "Q0OS/P", t: T0 - 70 })));
    await s.alarm();
    at(Date.now() + 1000);
    expect(await history()).toEqual(ready(3, 2));
    await s.call("POST", "/v0/removal", { call: "Q0OS/M" });
    expect(await history()).toEqual(ready(1, 0));
    await s.call("DELETE", "/v0/removal", { call: "Q0OS" });
    expect(await history()).toEqual(ready(3, 2));
    await s.call("POST", "/v0/removal", { call: "Q0OS" });
    // One of them sent in again is a new upload: back, as of now.
    at(Date.now() + 1000);
    await s.outcome(record({ t: T0 - 60 }));
    at(Date.now() + 1000);
    expect(await history()).toEqual(ready(2, 1));
    at(Date.now() + 31 * DAY);
    await s.alarm();
    expect(tables("SELECT id FROM called_rows ORDER BY id")).toEqual(tables("SELECT id FROM outcome_rows ORDER BY id"));
    expect(tables("SELECT id FROM called_rows")).toHaveLength(2);
    expect(await history()).toEqual(ready(2, 1, 0));
  });

  it("has no limit on the records of calls to a request's stations", async () => {
    for (let i = 0; i < 30; i++) await s.outcome(record({ t: T0 - 60 - i, call: `Q0O${String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26))}` }));
    at(Date.now() + 1);
    expect(s.outcomes).not.toHaveProperty("calledMax");
    expect(await history()).toEqual(ready(30, 30));
  });

  it("is read through the counts' indexes: no scan of a table", async () => {
    const queries: [string, unknown[]][] = [];
    await s.outcome(record());
    await s.call("POST", "/v0/removal", { call: "Q0OT" });
    s.hooks!.read = (q, _rows, bindings) => void queries.push([q, bindings]);
    await s.score({});
    const read = queries.filter(([q]) => COUNTS.test(q) || /FROM set_aside|FROM outcome_rows/.test(q));
    expect(read.length).toBeGreaterThan(3);
    for (const [q, bindings] of read) {
      const plan = (s.db.prepare(`EXPLAIN QUERY PLAN ${q}`).all(...(bindings as never[])) as { detail: string }[]).map((r) => r.detail);
      expect(plan.filter((d) => /^SCAN/.test(d) && !/VIRTUAL TABLE|SCAN (set_aside|called_redo|called_counted)\b|SCAN s\b/.test(d)), q).toEqual([]);
      // Nor every record of calls to a station: the counts are read by station, the records by more.
      expect(plan.filter((d) => /INDEX called_by_\w+ \(dx=\?\)/.test(d)), q).toEqual([]);
      // Nor every call to it in one second, which in a pileup is many: one attempt key's records.
      expect(plan.filter((d) => /INDEX called_by_\w+ \(dx=\? AND ms=\?\)/.test(d)), q).toEqual([]);
    }
  });
});

describe("filling the counts from records already stored", () => {
  const STORED = 23;
  function store() {
    const insert = s.db.prepare("INSERT INTO outcome_rows (at, sender, record) VALUES (?, 'm', ?)");
    for (let i = 0; i < STORED; i++) insert.all(T0 * 1000 - 1000, JSON.stringify(record({ t: T0 - 60 - i, ok: i % 2 === 0, dx: i % 5 ? "Q0DA" : "Q0DB" })));
  }
  const small = (n: number) => void ((s.outcomes as unknown as { calledStep: number }).calledStep = n);
  /** One step of each: the index the code before the counts reads, and the counts. */
  const step = () => {
    const inner = s.outcomes as unknown as { indexCalled(): boolean; countCalled(): boolean };
    inner.indexCalled();
    inner.countCalled();
  };

  it("may stop after any step and go on in another object, each step bounded, and gives none until it is whole", async () => {
    store();
    const most = { rows: 0 };
    s.hooks!.read = (q, rows) => { if (/FROM outcome_rows WHERE id > \? ORDER BY id LIMIT/.test(q)) most.rows = Math.max(most.rows, rows); };
    for (let done = 0; done < STORED; done += 5) {
      expect(await history()).toEqual({ state: "filling", got: [null, null, null] });
      s.restart();
      small(5);
      step();
    }
    expect(await history()).toEqual(ready(18, 9));
    expect(most.rows).toBe(5);
    expect(tables("SELECT COUNT(*) AS n FROM called_rows")).toEqual([{ n: STORED }]);
    expect(tables("SELECT COUNT(*) AS n FROM called_by")).toEqual([{ n: STORED }]);
  });

  it("repeats a step cut off between or among its writes without counting a record twice", async () => {
    store();
    vi.spyOn(console, "error").mockImplementation(() => {});
    small(5);
    let faults = 0;
    // Cut off at the index's one write, and at the counts' writes for a record or at their last.
    s.hooks!.fault = (q) => { if (/INTO called_(to|totals|counted)\b/.test(q) && faults++ % 7 === 3) throw new Error("cut off"); };
    const inner = s.outcomes as unknown as { indexCalled(): boolean; countCalled(): boolean };
    for (let i = 0; i < 40; i++) {
      for (const f of [() => inner.indexCalled(), () => inner.countCalled()]) try { f(); } catch { /* the next step does it again */ }
    }
    expect(faults).toBeGreaterThan(30);
    s.hooks!.fault = undefined;
    expect(await history()).toEqual(ready(18, 9));
  });

  it("is done by the alarm, a bounded number of steps each, and by the records that come in", async () => {
    store();
    small(1);
    (s.outcomes as unknown as { calledSteps: number }).calledSteps = 3;
    await s.alarm();
    expect(tables("SELECT COUNT(*) AS n FROM called_rows")).toEqual([{ n: 3 }]);
    expect(tables("SELECT COUNT(*) AS n FROM called_by")).toEqual([{ n: 3 }]);
    await s.outcome(record({ dx: "Q0DC" }));
    expect(tables("SELECT COUNT(*) AS n FROM called_rows")).toEqual([{ n: 4 }]);
    expect(tables("SELECT COUNT(*) AS n FROM called_by")).toEqual([{ n: 4 }]);
    for (let i = 0; i < 8; i++) await s.alarm();
    expect((await history()).state).toBe("ready");
  });

  it("catches up with records stored by code from before it", async () => {
    await s.outcome(record());
    store();
    expect((await history()).state).toBe("filling");
    await s.alarm();
    at(Date.now() + 1);
    expect(await history()).toEqual(ready(19, 10));
  });
});

describe("a copy is cut and read as before", () => {
  it("cuts the inputs to the stations called, with the scores", async () => {
    s.estimates = [{ h: 0.5, basis: "own" }, { h: 0.5, basis: "own" }];
    await s.score({ targets: ["Q0DA/P", "Q0DB"] });
    at(Date.now() + 60_000);
    await s.outcome(record({ call: "Q0OP", t: T0 + 30 }));
    at(Date.now() + 9 * DAY);
    await s.alarm();
    const { note } = await s.lastCopy();
    expect(note.cut).toBe(true);
    expect(note.scores.map((x) => x.call)).toEqual(["Q0DA/P"]);
    expect(Object.keys(note.inputs!.of)).toEqual(["Q0DA"]);
    expect(inputsOf(note.scores[0]!, note.inputs!).slice(0, 2)).toEqual([0, 0]);
  });

  // The owner's call of 2026-12-19: the operator gets everything about their own calls and
  // scores, without figures built from other people's.
  it("gives the operator's copy what is stored but the history of other operators' calls, cut or not, and leaves the stored copy as it was", async () => {
    const spots = { ops_snr_med: -3.5, ops_near1500_snr: -4, ops_near1500_n: Math.log1p(7), dx_heard_me30: 1, dx_heard_me_snr: -9, dxs_snr_med: null, dxs_n30: Math.log1p(12) };
    s.windowInputs = async (q: { targets: string[] }) => ({ state: "ready", row: T0 * 1000, at: T0, inputs: q.targets.map(() => spots) });
    s.estimates = [{ h: 0.1234567890123456, basis: "own" }, null];
    await s.outcome(record());
    at(Date.now() + 1);
    await s.score({ targets: [{ call: "Q0DA/P", snr: -7 }, "Q0DB"], app: 'nexus "inputs":{' });
    // A copy from before the inputs were kept, spaced as nothing here writes it: given byte for byte.
    const before = '{"call": "Q0OP", "band":"20m","mode":"FT8","app":"\\"inputs\\":","scores":[ {"call":"Q0DA","p":null,"h":0.10} ]}';
    s.db.prepare("INSERT INTO score_rows (at, note) VALUES (?, ?)").all(Date.now(), before);
    const stored = () => tables("SELECT id, at, note FROM score_rows ORDER BY id") as { id: number; at: number; note: string }[];
    const exported = async () => (await s.call("GET", "/v0/export/scores?call=Q0OP")).text;
    const head = (cut: string, scores: string) => `{"call":"Q0OP","band":"20m","mode":"FT8","app":"nexus \\"inputs\\":{","scores":[${scores}],"inputs":{"at":${T0},"row":${T0 * 1000},"window":"ready","of":{${cut}}}`;
    const own = "[-3.5,-4,7,1,-9,null,12]";
    const da = '{"call":"Q0DA/P","p":null,"show":false,"h":0.1234567890123456,"basis":"own","snr":-7,"version":0}';
    const db = '{"call":"Q0DB","p":null,"show":false,"h":null,"basis":null,"version":0}';
    const held = stored();
    expect(JSON.parse(held[0]!.note).inputs).toMatchObject({ history: "ready", of: { Q0DA: [-3.5, -4, 7, 1, -9, null, 12, 1, 1, 1], Q0DB: [-3.5, -4, 7, 1, -9, null, 12, 0, 0, 0] } });
    expect(await exported()).toBe(
      `{"scores":[{"id":1,"at":${held[0]!.at},"note":${head(`"Q0DA":${own},"Q0DB":${own}`, `${da},${db}`)}}},{"id":2,"at":${held[1]!.at},"note":${before}}],"next":null}`);
    expect(stored()).toEqual(held);
    // Past eight days, cut to the station called.
    at(Date.now() + 60_000);
    await s.outcome(record({ call: "Q0OP", t: T0 + 30 }));
    at(Date.now() + 9 * DAY);
    await s.alarm();
    const cut = stored();
    expect(JSON.parse(cut[0]!.note).inputs.of).toEqual({ Q0DA: [-3.5, -4, 7, 1, -9, null, 12, 1, 1, 1] });
    expect(await exported()).toContain(`"note":${head(`"Q0DA":${own}`, da)},"cut":true}}`);
    expect(stored()).toEqual(cut);
    // GET /v0/scores, the owner's for grading, gives the copy whole.
    expect((await s.copies())[0]!.note).toEqual(JSON.parse(cut[0]!.note));
  });

  it("holds no inputs while it matches calls to copies", async () => {
    await s.score({});
    at(Date.now() + 60_000);
    const r = record({ call: "Q0OP", t: T0 + 30 });
    await s.outcome(r);
    const notes = (s.outcomes as unknown as { notesFor(c: unknown[]): { note: object }[] }).notesFor([{ record: r }]);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.note).not.toHaveProperty("inputs");
  });

  it("leaves the server starting as it did on a database from before", () => {
    const db = s.db;
    db.prepare("DROP TABLE called_rows").all();
    db.prepare("DROP TABLE called_to").all();
    expect(() => new Outcomes(ctxOver(db) as never, {} as never)).not.toThrow();
  });
});
