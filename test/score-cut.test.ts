// Decision 78: a kept score copy is cut to the station called, and lives as long as its
// record. Through the routes and the hourly alarm, against a real SQLite.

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
const { analyse, matchCalls } = await import("../src/gate0");

// Node has no crypto.subtle.timingSafeEqual; the Workers runtime does.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const DAY = 86_400_000;
const HOUR = 3_600_000;
const TOKEN = "owner-token";
let outcomes: InstanceType<typeof Outcomes>;
let env: Env;
let updates: number;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_800_000_000_000);
  const db = new DatabaseSync(":memory:");
  updates = 0;
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      if (/^\s*UPDATE score_rows/.test(query)) updates++;
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const ctx = {
    storage: { sql, transactionSync: <T>(f: () => T) => f(), sync: async () => {}, getAlarm: async () => null, setAlarm: async () => {} },
    blockConcurrencyWhile: (f: () => Promise<void>) => f(),
  };
  outcomes = new Outcomes(ctx as never, { ARCHIVE: { put: async () => {} } /* a removal also writes the report cards' withheld list (test/cards-withheld.test.ts) */ } as never);
  env = {
    OUTCOMES: { getByName: () => outcomes },
    HEARD: { getByName: () => ({ setHistoryAside: async () => 0, undoHistoryAside: async () => 0, setLiveAside: async () => 0, undoLiveAside: async () => 0, pastCallsOf: async () => ({ calls: 0 }), liveDecodesOf: async () => ({ files: 0, caughtUp: true }), historyPartsOf: async () => [] }) },
    BRIDGE: { getByName: () => ({ hearsYou: async () => [] }) },
    QUERY_TOKEN: TOKEN,
  } as unknown as Env;
});

afterEach(() => vi.useRealTimers());

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const nowS = () => Math.floor(Date.now() / 1000);
const call = (method: string, path: string, body?: unknown) =>
  worker.fetch(
    new Request(`https://api.example${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
  );
const json = async (r: Response) => {
  expect(r.status).toBe(200);
  return r.json() as Promise<any>;
};
const scores = async () => json(await call("GET", "/v0/scores"));

const TARGETS = ["QA1XYZ", "K1ABC", "QL1AA", "QK2BB"];

/** A score copy for `op` now, with an estimate (and its inputs) for every target. */
async function copy(op: string, targets = TARGETS) {
  const { request } = await outcomes.admitScore({ v: 1, call: op, grid: "EN52", band: "20m", mode: "FT8", targets, keep: true }, "203.0.113.7");
  await outcomes.answerScore(request!, targets.map((_, i) => ({ h: 0.1 * (i + 1), basis: i % 2 ? "area" : "own", x: [i, -i] })));
}

/** A call record by `op` to `dx`, `afterS` seconds after now. */
async function called(op: string, dx: string, afterS = 30, ok = true) {
  const r = {
    v: 1, kind: "call", call: op, app: "osn-companion/0.2.3", t: nowS() + afterS, band: "20m", mode: "FT8",
    me: "EN52", dx, snr: -14, snrAge: 30, ntx: 4, init: "me", p: null, shown: null, ok, logged: ok,
  };
  expect((await outcomes.addOutcomes([r], "203.0.113.7")).accepted).toBe(1);
}

describe("the hourly sweep cuts a kept copy", () => {
  it("to the station called, once the copy is past eight days", async () => {
    await copy("W9XYZ");
    await called("W9XYZ", "K1ABC");
    const [before] = await scores();
    later(8 * DAY + HOUR);
    await outcomes.alarm();
    const [after] = await scores();
    expect(after).toEqual({ ...before, note: { ...before.note, cut: true, scores: [before.note.scores[1]], inputs: { ...before.note.inputs, of: { K1ABC: before.note.inputs.of.K1ABC } } } });
    // The kept entry keeps its own fields, inputs and shown/hidden included.
    expect(after.note.scores[0]).toEqual({ call: "K1ABC", p: null, show: false, h: 0.2, basis: "area", x: [1, -1], version: 0 });
  });

  it("to both stations when two calls follow inside the window", async () => {
    await copy("W9XYZ");
    await called("W9XYZ", "QK2BB", 20);
    await called("W9XYZ", "QA1XYZ", 90);
    later(8 * DAY + HOUR);
    await outcomes.alarm();
    expect((await scores())[0].note.scores.map((s: any) => s.call)).toEqual(["QA1XYZ", "QK2BB"]);
  });

  it("matching a portable or prefixed call to the station, as the Gate 0 analysis does", async () => {
    await copy("W9XYZ", ["QA1XYZ", "K1ABC/P"]);
    await called("W9XYZ", "K1ABC");
    later(8 * DAY + HOUR);
    await outcomes.alarm();
    expect((await scores())[0].note.scores.map((s: any) => s.call)).toEqual(["K1ABC/P"]);
  });

  it("to an empty list when the station called was not scored", async () => {
    await copy("W9XYZ");
    await called("W9XYZ", "QL3CC");
    later(8 * DAY + HOUR);
    await outcomes.alarm();
    const kept = await scores();
    expect(kept).toHaveLength(1);
    expect(kept[0].note).toMatchObject({ call: "W9XYZ", cut: true, scores: [] });
  });

  it("but not while the copy is younger than eight days", async () => {
    await copy("W9XYZ");
    await called("W9XYZ", "K1ABC");
    const before = await scores();
    later(8 * DAY - HOUR);
    await outcomes.alarm();
    expect(await scores()).toEqual(before);
  });

  it("and still deletes an old copy no call followed", async () => {
    await copy("W9XYZ");
    await called("W9XYZ", "K1ABC");
    later(HOUR);
    await copy("W9XYZ");
    later(8 * DAY + 60_000);
    await outcomes.alarm();
    const left = await scores();
    expect(left).toHaveLength(1);
    expect(left[0].note.scores.map((s: any) => s.call)).toEqual(["K1ABC"]);
  });

  it("once: a later sweep neither changes nor rewrites a cut copy", async () => {
    await copy("W9XYZ");
    await called("W9XYZ", "K1ABC");
    later(8 * DAY + HOUR);
    await outcomes.alarm();
    const once = await scores();
    const n = updates;
    expect(n).toBeGreaterThan(0);
    later(HOUR);
    await outcomes.alarm();
    expect(await scores()).toEqual(once);
    expect(updates).toBe(n);
  });
});

describe("a cut copy lives as long as its record", () => {
  it("is hidden when its callsign is set aside, and deleted with the record 30 days later", async () => {
    await copy("W9XYZ");
    await called("W9XYZ", "K1ABC");
    await copy("Q2DEF");
    await called("Q2DEF", "QL1AA");
    later(8 * DAY + HOUR);
    await outcomes.alarm();
    expect((await scores()).map((s: any) => s.note.call)).toEqual(["W9XYZ", "Q2DEF"]);

    await json(await call("POST", "/v0/removal", { call: "W9XYZ" }));
    expect((await scores()).map((s: any) => s.note.call)).toEqual(["Q2DEF"]);
    later(30 * DAY + HOUR);
    await outcomes.alarm();
    // Undo brings nothing back: the record and its copy are both gone.
    expect(await json(await call("DELETE", "/v0/removal", { call: "W9XYZ" }))).toEqual({ outcomes: 0, stations: 0, scores: 0, counted: 0, history: 0, live: 0 });
    expect((await scores()).map((s: any) => s.note.call)).toEqual(["Q2DEF"]);
  });
});

describe("the Gate 0 analysis", () => {
  it("gives the same answer before and after the cut", async () => {
    const ops = ["W9XYZ", "Q2DEF", "Q0GHI"];
    for (const [k, op] of ops.entries()) {
      await copy(op);
      await called(op, TARGETS[k]!, 30, k !== 1);
      // A newer copy without the station: the analysis falls back to the older one.
      await called(op, "QK2BB", 100);
      later(60_000);
      await copy(op, ["QA1XYZ", "QL1AA"]);
      await called(op, "QL1AA", 20, false);
      // The station called was not scored.
      await called(op, "QL3CC", 40);
      later(HOUR);
    }
    const read = async () => [await json(await call("GET", "/v0/outcomes")), await scores()] as const;
    const [outsBefore, notesBefore] = await read();
    later(8 * DAY);
    await outcomes.alarm();
    const [outsAfter, notesAfter] = await read();
    expect(outsAfter).toEqual(outsBefore);
    expect(notesAfter.every((n: any) => n.note.cut)).toBe(true);
    expect(notesAfter.flatMap((n: any) => n.note.scores).length).toBeLessThan(notesBefore.flatMap((n: any) => n.note.scores).length);

    const m = matchCalls(outsBefore, notesBefore);
    expect(m.matched.length).toBe(9);
    expect(m.noNote).toBe(3);
    expect(matchCalls(outsAfter, notesAfter)).toEqual(m);
    expect(analyse(outsAfter, notesAfter)).toEqual(analyse(outsBefore, notesBefore));
  });
});

// Decision 117: the dB a request sent is kept with its entry and goes exactly as the entry does.
describe("the dB sent with a score request", () => {
  const ask = (targets: unknown[]) => ({ v: 1, call: "W9XYZ", grid: "EN52", band: "20m", mode: "FT8", targets, keep: true });
  const MIXED = [{ call: "QA1XYZ", snr: -12 }, { call: "K1ABC", snr: 3 }, "QL1AA", { call: "QK2BB", snr: -20 }];

  it("is kept with each entry, cut with the rest at eight days, and the called station's stays", async () => {
    await json(await call("POST", "/v0/score", ask(MIXED)));
    expect((await scores())[0].note.scores.map((s: any) => [s.call, s.snr])).toEqual([["QA1XYZ", -12], ["K1ABC", 3], ["QL1AA", undefined], ["QK2BB", -20]]);
    await called("W9XYZ", "K1ABC");
    later(8 * DAY + HOUR);
    await outcomes.alarm();
    const [after] = await scores();
    expect(after.note.scores).toEqual([{ call: "K1ABC", p: null, show: false, h: null, basis: null, snr: 3, version: 0 }]);
    expect(JSON.stringify(after)).not.toMatch(/-12|-20/);
  });

  it("goes with the whole copy when no call followed", async () => {
    await json(await call("POST", "/v0/score", ask(MIXED)));
    later(8 * DAY + HOUR);
    await outcomes.alarm();
    expect(await scores()).toEqual([]);
  });

  it("is set aside with its copy on a removal, and deleted with it 30 days later", async () => {
    await json(await call("POST", "/v0/score", ask(MIXED)));
    await called("W9XYZ", "K1ABC");
    expect((await json(await call("GET", "/v0/export/scores?call=W9XYZ"))).scores[0].note.scores[1].snr).toBe(3);
    await json(await call("POST", "/v0/removal", { call: "W9XYZ" }));
    expect(await scores()).toEqual([]);
    later(30 * DAY + HOUR);
    await outcomes.alarm();
    expect(await json(await call("GET", "/v0/export?call=W9XYZ"))).toEqual({ call: "W9XYZ", outcomes: { rows: 0, read: "/v0/export/outcomes?call=W9XYZ" }, stations: [], scores: { rows: 0, read: "/v0/export/scores?call=W9XYZ" }, pastCalls: { calls: 0, read: "/v0/export/past-calls?call=W9XYZ" }, decodes: { files: 0, caughtUp: true, read: "/v0/export/decodes?call=W9XYZ" }, history: [] });
    expect(await json(await call("DELETE", "/v0/removal", { call: "W9XYZ" }))).toEqual({ outcomes: 0, stations: 0, scores: 0, counted: 0, history: 0, live: 0 });
  });

  it("leaves a request without one answered and kept byte for byte as before", async () => {
    const r = await call("POST", "/v0/score", ask(["QA1XYZ", "K1ABC"]));
    expect(await r.text()).toBe(
      `{"v":1,"asOf":${nowS()},"ttl":120,"me":null,"scores":[{"call":"QA1XYZ","p":null,"show":false},{"call":"K1ABC","p":null,"show":false}],` +
      `"attribution":"Data from the Open Spotting Network (openspotting.org). Data from PSK Reporter by Philip Gladstone. Live spots from mqtt.pskreporter.info by Tom Fanning M0LTE."}`,
    );
    const r2 = await call("POST", "/v0/score", ask([{ call: "QA1XYZ", snr: -12 }, { call: "K1ABC", snr: 3 }]));
    expect(await r2.text()).toBe(await (await call("POST", "/v0/score", ask(["QA1XYZ", "K1ABC"]))).text());
    expect(JSON.stringify((await scores())[0].note)).toBe(
      '{"call":"W9XYZ","band":"20m","mode":"FT8","scores":[{"call":"QA1XYZ","p":null,"show":false,"h":null,"basis":null,"version":0},{"call":"K1ABC","p":null,"show":false,"h":null,"basis":null,"version":0}],' +
      // Decision 154: the inputs beside the scores; this bridge gives none.
      '"inputs":{"at":null,"row":null,"window":"failed","history":"ready","of":{"QA1XYZ":[null,null,null,null,null,null,null,0,0,0],"K1ABC":[null,null,null,null,null,null,null,0,0,0]}}}',
    );
  });

  it("never reaches the bridge", async () => {
    const asked: unknown[] = [];
    env = { ...env, BRIDGE: { getByName: () => ({ hearsYou: async (q: unknown) => (asked.push(q), []), windowInputs: async (q: unknown) => void asked.push(q) }) } } as unknown as Env;
    await json(await call("POST", "/v0/score", ask(MIXED)));
    // `timing` is the request's log id and send time (src/timing.ts): nothing of the operator's.
    expect(asked).toEqual([{
      call: "W9XYZ", grid: "EN52", band: "20m", mode: "FT8", targets: ["QA1XYZ", "K1ABC", "QL1AA", "QK2BB"],
      timing: { id: expect.stringMatching(/^[0-9a-f]{8}$/), sentAt: expect.any(Number) },
    }, { call: "W9XYZ", band: "20m", mode: "FT8", targets: ["QA1XYZ", "K1ABC", "QL1AA", "QK2BB"] }]);
  });
});
