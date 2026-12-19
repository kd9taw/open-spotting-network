// Score version 1 on the server, with a made-up version announced: from its start each request's
// p comes from the same 14 inputs its kept copy holds (decision 153's form 1), with no p where the
// window or the called stations' history is not ready (decision 154; the history's rule is
// decision 226 (c), under the version's hash), and a fifth of stations hidden (decision 159). Through the real routes and objects,
// against a real SQLite; the bridge's answers are put in by hand. Made-up Q0 callsigns only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import golden from "./score-form-golden.json";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { Outcomes } = await import("../src/outcomes");
const { FeedBridge } = await import("../src/feed-bridge");
const { default: worker } = await import("../src/index");
const { canonicalJson, sha256 } = await import("../src/fingerprints");
const { CURVES } = await import("../src/score-curves");
const { shows } = await import("../src/intake");
const { inputsOf } = await import("../src/score-inputs");
const { formP } = await import("../src/score-form");
const { Server } = await import("./inputs-server");
const C = { Outcomes, FeedBridge, worker };
type Form = import("../src/score-form").Form;

const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const T0 = 1_800_000_000; // 2027-01-15T08:00:00Z, in seconds
const S1 = Date.UTC(2027, 0, 23); // a 00:00 UTC more than seven days on
/** The golden fit's numbers, with decision 226 (c)'s rule: no p while the history cannot be read. */
const FORM = { ...golden.form, needsHistory: true } as unknown as Form;
const PARAMS = { cut: "2027-01-14T00:00:00Z", form: FORM, hearsYou: CURVES, baseline: { rate: 0.5061, snr: { a: 0.4344, b: 0.5533, none: 0.2 } } };
const at = (ms: number) => vi.setSystemTime(ms);
/** The running counts of calls to each station (decision 226), and what they are kept from. */
const COUNTS = /\bcalled_(by|counts|totals|counted|gone)\b/;
const realTimeout = setTimeout;
let s: InstanceType<typeof Server>;

beforeEach(() => {
  vi.useFakeTimers({ now: T0 * 1000, toFake: ["Date"] });
  vi.spyOn(console, "log").mockImplementation(() => {});
  s = new Server(C);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function announce(params: unknown = PARAMS, start = S1) {
  const r = await s.call("POST", "/v0/versions", { version: 1, start: new Date(start).toISOString().replace(".000Z", "Z"), hash: await sha256(canonicalJson(params)), params });
  expect(r.status, r.text).toBe(201);
}
type Row = (typeof golden.rows)[number];
/** The bridge's answer as it gives it: receivers as ln(1 + count). */
const spotsOf = (row: Row) => row.inputs.slice(4, 11).every((v) => v === null) ? null : {
  ops_snr_med: row.of[0], ops_near1500_snr: row.of[1], ops_near1500_n: row.of[2] === null ? null : Math.log1p(row.of[2]!),
  dx_heard_me30: row.of[3], dx_heard_me_snr: row.of[4], dxs_snr_med: row.of[5], dxs_n30: Math.log1p(row.of[6]!),
};
const ready = (rows: (Row | null)[]) => async () => ({ state: "ready", row: Date.now() - 4000, at: Math.floor(Date.now() / 1000), inputs: rows.map((r) => (r ? spotsOf(r) : null)) });
/** Records from another operator that give `dx` the row's history at `T` (ms): n calls, ok of them contacts, n10m in the 600 s before. */
async function history(dx: string, row: Row, T: number) {
  const [n, ok, n10m] = row.of.slice(7) as [number, number, number];
  for (let k = 0; k < n; k++) {
    await s.outcome({
      v: 1, kind: "call", call: "Q0OZ", app: "osn-companion/0.3.1", t: Math.floor(T / 1000) - (k < n10m ? 120 : 1200) - k, band: "20m", mode: "FT8", me: "FN31", dx,
      snr: -5, snrAge: 10, ntx: 2, init: "me", p: null, shown: false, ok: k < ok, logged: false,
    });
  }
}
const reply = (text: string) => JSON.parse(text) as { scores: { call: string; p: number | null; show: boolean }[] };
const DX = ["Q0DA", "Q0DB/P", "Q0DC", "Q0DD", "Q0DE", "Q0DF", "Q0DG", "Q0DH", "Q0DI", "Q0DJ"];
/** Golden rows a few records can give, the first with every spot input missing among them. */
const ROWS = [golden.rows.find((r) => r.inputs.slice(4, 11).every((v) => v === null) && r.of[7]! <= 9)!, ...golden.rows.filter((r) => r.of[7]! <= 9 && r.inputs[10] !== null)].slice(0, DX.length);

describe("from version 1's start, p is the form's", () => {
  it("gives the Python's p for the same inputs, and the copy gives it again", async () => {
    await announce();
    const T = S1 + 3_600_000;
    at(T - 60_000);
    for (const [i, row] of ROWS.entries()) await history(DX[i]!, row, T);
    at(T);
    s.estimates = ROWS.map((r) => ({ h: r.h, basis: r.basis as "own" | "area" }));
    s.windowInputs = ready(ROWS);
    const text = await s.score({ targets: ROWS.map((r, i) => (r.snr === null ? DX[i] : { call: DX[i], snr: r.snr })) });
    expect(reply(text).scores.map((x) => x.p)).toEqual(ROWS.map((r) => r.p));
    expect(ROWS.some((r) => r.snr === null) && ROWS.some((r) => r.snr !== null) && ROWS.some((r) => r.basis === "area")).toBe(true);
    const { note } = await s.lastCopy();
    expect(note.inputs).toMatchObject({ window: "ready", history: "ready" });
    for (const [i, entry] of note.scores.entries()) {
      expect(entry.version).toBe(1);
      expect(formP(FORM, inputsOf(entry, note.inputs!))).toBe(entry.p);
      expect(entry.p).toBe(ROWS[i]!.p);
      expect(entry).not.toHaveProperty("why");
    }
  });

  it("scores a request that keeps no copy from the same inputs, asking the bridge for them", async () => {
    await announce();
    at(S1 + 60_000);
    const asked = vi.fn(ready([ROWS[1]!]));
    s.windowInputs = asked;
    s.estimates = [{ h: ROWS[1]!.h, basis: ROWS[1]!.basis as "own" }];
    await history("Q0DA", ROWS[1]!, Date.now() + 1);
    at(Date.now() + 1);
    const kept = reply(await s.score({ targets: [ROWS[1]!.snr === null ? "Q0DA" : { call: "Q0DA", snr: ROWS[1]!.snr }] }));
    const unkept = reply(await s.score({ keep: false, targets: [ROWS[1]!.snr === null ? "Q0DA" : { call: "Q0DA", snr: ROWS[1]!.snr }] }));
    expect(asked).toHaveBeenCalledTimes(2);
    expect(unkept.scores[0]!.p).toBe(ROWS[1]!.p);
    expect(unkept).toEqual(kept);
    expect(await s.copies()).toHaveLength(1);
  });

  it("switches at the start's millisecond, and back to version 0 at a withdrawal's", async () => {
    await announce();
    s.estimates = [{ h: 0.4, basis: "own" }];
    s.windowInputs = ready([ROWS[1]!]);
    at(S1 - 1);
    expect(reply(await s.score({})).scores[0]!.p).toBeNull();
    at(S1);
    expect(reply(await s.score({})).scores[0]!.p).toEqual(expect.any(Number));
    const W = S1 + 86_400_000 + 1234;
    at(W - 1);
    expect(reply(await s.score({})).scores[0]!.p).toEqual(expect.any(Number));
    at(W);
    expect((await s.call("POST", "/v0/versions/withdraw", { version: 1 })).status).toBe(200);
    expect(reply(await s.score({})).scores[0]).toEqual({ call: "Q0DA", p: null, show: false });
    expect((await s.copies()).map((c) => [c.at, c.note.scores[0]!.version])).toEqual([[S1 - 1, 0], [S1, 1], [W - 1, 1], [W, 0]]);
  });
});

describe("no score where the inputs are not there", () => {
  beforeEach(async () => {
    await announce();
    at(S1 + 60_000);
    s.estimates = [{ h: 0.4, basis: "own" }, null];
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  const two = { targets: [{ call: "Q0DA", snr: -9 }, "Q0DB"] };
  async function why() {
    const r = reply(await s.score(two));
    const { note } = await s.lastCopy();
    expect(r.scores.map((x) => x.p)).toEqual(note.scores.map((x) => x.p));
    return note.scores.map((x) => [x.p === null ? null : "p", (x as { why?: string }).why ?? null]);
  }

  it("gives none while the window is cold, short, stale or busy, or the bridge did not answer, and the copy says why", async () => {
    for (const state of ["cold", "short", "stale", "busy"]) {
      s.windowInputs = async (q: { targets: string[] }) => ({ state, row: null, at: Math.floor(Date.now() / 1000), inputs: state === "busy" ? [] : q.targets.map(() => null) });
      expect(await why(), state).toEqual([[null, `window: ${state}`], [null, `window: ${state}`]]);
    }
    s.windowInputs = async () => { throw new Error("no such method"); };
    expect(await why()).toEqual([[null, "window: failed"], [null, "window: failed"]]);
  });

  it("gives none a second after the bridge said who hears the operator, when the inputs have not come", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ now: S1 + 60_000, toFake: ["Date", "setTimeout", "clearTimeout"] });
    s.windowInputs = () => new Promise(() => {});
    let done = false;
    const asked = why().then((w) => ((done = true), w));
    // Until the Worker has started its wait.
    for (let i = 0; i < 2_000 && vi.getTimerCount() === 0; i++) await new Promise((r) => realTimeout(r, 1));
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await asked).toEqual([[null, "window: failed"], [null, "window: failed"]]);
  });

  it("gives none while the called stations' history is filling or failed, as the version's numbers say (decision 226 (c))", async () => {
    s.windowInputs = ready([ROWS[1]!, null]);
    expect(await why()).toEqual([["p", null], [null, "no h"]]);
    s.hooks!.fault = (q) => { if (COUNTS.test(q) && /^\s*(INSERT|UPDATE|DELETE)/.test(q)) throw new Error("disk"); };
    await s.outcome({ v: 1, kind: "call", call: "Q0OZ", app: "osn-companion/0.3.1", t: Math.floor(Date.now() / 1000) - 30, band: "20m", mode: "FT8", me: "FN31", dx: "Q0DA", snr: -5, snrAge: 10, ntx: 2, init: "me", p: null, shown: false, ok: true, logged: false });
    expect(await why()).toEqual([[null, "history: filling"], [null, "history: filling"]]);
    s.hooks!.fault = undefined;
    await s.alarm();
    at(Date.now() + 1);
    expect(await why()).toEqual([["p", null], [null, "no h"]]);
    s.hooks!.fault = (q) => { if (COUNTS.test(q)) throw new Error("disk"); };
    expect(await why()).toEqual([[null, "history: failed"], [null, "history: failed"]]);
  });

  it("gives one from the fit's medians and flags while the history is filling or failed, under a version whose numbers say so", async () => {
    s = new Server(C);
    at(T0 * 1000);
    await announce({ ...PARAMS, form: { ...FORM, needsHistory: false } });
    at(S1 + 60_000);
    s.estimates = [{ h: 0.3, basis: "own" }, null];
    s.windowInputs = ready([ROWS[1]!, null]);
    s.hooks!.fault = (q) => { if (COUNTS.test(q)) throw new Error("disk"); };
    const r = reply(await s.score(two));
    const { note } = await s.lastCopy();
    expect(note.inputs!.history).toBe("failed");
    expect(note.inputs!.of.Q0DA!.slice(7)).toEqual([null, null, null]);
    expect(note.scores.map((x) => (x as { why?: string }).why ?? null)).toEqual([null, "no h"]);
    expect(r.scores[0]!.p).toBe(formP({ ...FORM, needsHistory: false }, inputsOf(note.scores[0]!, note.inputs!)));
    expect(typeof r.scores[0]!.p).toBe("number");
  });

  it("gives one from the fit's median and flag where a value is missing while the window is ready", async () => {
    s.windowInputs = ready([null, null]);
    s.estimates = [{ h: 0.4, basis: "own" }, { h: 0.2, basis: "area" }];
    const r = reply(await s.score({ targets: ["Q0DA", "Q0DB"] }));
    const { note } = await s.lastCopy();
    expect(note.inputs!.of.Q0DA!.slice(0, 7)).toEqual([null, null, null, null, null, null, null]);
    expect(r.scores.map((x) => x.p)).toEqual(note.scores.map((x) => formP(FORM, inputsOf(x, note.inputs!))));
    expect(r.scores.every((x) => typeof x.p === "number")).toBe(true);
  });
});

describe("the hidden share", () => {
  const stations = Array.from({ length: 200 }, (_, i) => `Q0${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}X`);

  it("is a fifth from version 1's start, and half before it under version 0's contact step", async () => {
    s.restart({ CONTACT_CURVE: JSON.stringify({ own: [0.2, 0.9], area: [-0.1, 0.8] }) });
    await announce();
    s.estimates = stations.map(() => ({ h: 0.4, basis: "own" }));
    s.windowInputs = async (q: { targets: string[] }) => ({ state: "ready", row: 1, at: Math.floor(Date.now() / 1000), inputs: q.targets.map(() => null) });
    const hidden = async () => reply(await s.score({ targets: stations })).scores.filter((x) => !x.show).map((x) => x.call);
    at(S1 - 1);
    const before = await hidden();
    at(S1);
    const after = await hidden();
    expect(before).toEqual(stations.filter((t) => !shows("Q0OP", t)));
    expect(after).toEqual(stations.filter((t) => !shows("Q0OP", t, 0.2)));
    expect(before.length / stations.length).toBeGreaterThan(0.4);
    expect(after.length / stations.length).toBeLessThan(0.3);
    // The same rule at a smaller share: every station hidden now was hidden before.
    expect(after.every((t) => before.includes(t))).toBe(true);
  });
});

describe("the database", () => {
  it("has no table, column or index that main's code does not make, after version 1 has scored", async () => {
    const play = async (announced: boolean) => {
      at(T0 * 1000);
      s = new Server(C);
      if (announced) await announce();
      at(S1 + 1000);
      s.estimates = [{ h: 0.4, basis: "own" }];
      s.windowInputs = ready([ROWS[1]!]);
      await s.score({});
      await s.alarm();
      expect((await s.copies())[0]!.note.scores[0]!.version).toBe(announced ? 1 : 0);
      return JSON.stringify(s.db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all());
    };
    expect(await play(true)).toBe(await play(false));
  });
});
