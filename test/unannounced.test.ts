// With no score version announced, everything a request and its records lead to is byte for
// byte what main's code gave before version 1's score path was built: the replies, the kept
// copies, the owner's lists and exports, and the fingerprint chain. The bytes are in
// test/unannounced-golden.json, written by main's code at 7084a30 (WRITE_GOLDEN=1 rewrites it:
// never do that to make this test pass). Version 0 with a contact step set (CONTACT_CURVE)
// is played too, so its hidden share stays a half. Made-up Q0 callsigns only.
import { readFileSync, writeFileSync } from "node:fs";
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
const { Server } = await import("./inputs-server");
const C = { Outcomes, FeedBridge, worker };

const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
subtle.timingSafeEqual ??= (a, b) => {
  const [x, y] = [a, b].map((v) => new Uint8Array(v as ArrayBuffer)) as [Uint8Array, Uint8Array];
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

const GOLDEN = "test/unannounced-golden.json";
const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const T0 = 1_800_000_000; // seconds, on the hour
const HOUR = 3_600_000;
const at = (ms: number) => vi.setSystemTime(ms);

beforeEach(() => {
  vi.useFakeTimers({ now: T0 * 1000, toFake: ["Date"] });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  // The chain's salts, made the same on every run.
  (globalThis as { caches?: unknown }).caches = { default: { match: async () => undefined, put: async () => {} } };
  let n = 0;
  vi.spyOn(crypto, "getRandomValues").mockImplementation(((a: Uint8Array) => a.map(() => n++ % 251)) as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const record = (x: Record<string, unknown>) => ({
  v: 1, kind: "call", call: "Q0OB", app: "osn-companion/0.3.1", t: Math.floor(Date.now() / 1000) - 60, band: "20m", mode: "FT8", me: "FN31", dx: "Q0DA",
  snr: -5, snrAge: 10, ntx: 2, init: "me", p: null, shown: false, ok: true, logged: false, ...x,
});
const spot = (n: number) => ({ ops_snr_med: -3 - n, ops_near1500_snr: n % 2 ? null : -8, ops_near1500_n: Math.log1p(n), dx_heard_me30: n % 2, dx_heard_me_snr: n % 2 ? -11 : null, dxs_snr_med: n === 2 ? null : -4.5, dxs_n30: Math.log1p(10 + n) });

/** One scenario: other operators' calls, requests of every kind, the calls they lead to, the alarms; then everything read back. */
async function play(vars: Record<string, string>) {
  at(T0 * 1000);
  const s = new Server(C);
  s.restart(vars);
  const out: Record<string, string> = {};
  await s.alarm();
  for (let i = 0; i < 6; i++) await s.outcome(record({ call: `Q0O${"ABCDEF"[i]}`, dx: i % 2 ? "Q0DA" : "Q0DB", ok: i % 3 !== 0, t: T0 - 900 + i * 60 }));
  const targets = [{ call: "Q0DA", snr: -7 }, "Q0DB/P", { call: "Q0DC", snr: 3 }, "Q0DD", "Q0DE", { call: "Q0DF", snr: -20 }, "Q0DG", "Q0DH"];
  s.estimates = [{ h: 0.31, basis: "own" }, { h: 0.02, basis: "area" }, { h: 0.97, basis: "own" }, null, { h: 0.5, basis: "own" }, { h: 0.11, basis: "area" }, { h: 0.6, basis: "area" }, { h: 0.2, basis: "own" }];
  const ways: [string, unknown][] = [
    ["ready", async (q: { targets: string[] }) => ({ state: "ready", row: T0 * 1000 - 5000, at: T0 + 1, inputs: q.targets.map((_, n) => spot(n)) })],
    ["cold", async (q: { targets: string[] }) => ({ state: "cold", row: null, at: T0 + 2, inputs: q.targets.map(() => null) })],
    ["stale", async (q: { targets: string[] }) => ({ state: "stale", row: T0 * 1000 - 200_000, at: T0 + 3, inputs: q.targets.map(() => null) })],
    ["failed", async () => { throw new Error("no such method"); }],
  ];
  let k = 0;
  for (const [name, way] of ways) {
    s.windowInputs = way as never;
    for (const keep of [true, false]) {
      at(T0 * 1000 + 10_000 + k++ * 7_001);
      out[`reply ${name} ${keep}`] = await s.score({ call: "Q0OP", targets, keep, app: "nexus/1.30.0" });
    }
  }
  at(T0 * 1000 + 120_000);
  for (const [dx, ok] of [["Q0DA", true], ["Q0DB/P", false], ["Q0DC", true]] as const) await s.outcome(record({ call: "Q0OP", dx, ok, snr: -9, t: T0 + 70 }));
  for (let h = 1; h <= 3; h++) { at(T0 * 1000 + h * HOUR + 60_000); await s.alarm(); }
  for (const path of ["/v0/scores", "/v0/outcomes", "/v0/fingerprints", "/v0/export?call=Q0OP", "/v0/export/scores?call=Q0OP", "/v0/export/outcomes?call=Q0OP", "/v0/export/scores?call=Q0OB", "/v0/stats", "/v0/versions"]) {
    const r = await s.call("GET", path);
    out[path] = `${r.status} ${r.text}`;
  }
  return out;
}

describe("with no version announced", () => {
  it("gives main's bytes for every reply, copy, list, export and fingerprint, with and without version 0's contact step", async () => {
    const got = {
      learning: await play({}),
      contact: await play({ CONTACT_CURVE: JSON.stringify({ own: [0.2, 0.9], area: [-0.1, 0.8], snr: { own: [0.3, 0.9, 0.5], area: [0, 0.8, 0.4] } }) }),
    };
    if (env.WRITE_GOLDEN === "1") writeFileSync(GOLDEN, `${JSON.stringify(got, null, 1)}\n`);
    const want = JSON.parse(readFileSync(GOLDEN, "utf8")) as typeof got;
    expect(Object.keys(got.learning).sort()).toEqual(Object.keys(want.learning).sort());
    for (const run of ["learning", "contact"] as const) for (const [key, text] of Object.entries(want[run])) expect(got[run][key], `${run}: ${key}`).toBe(text);
    // The scenario reaches what it means to: shown and hidden scores, kept inputs, hashed hours.
    expect(want.contact["reply ready true"]).toContain('"show":true');
    expect(want.contact["reply ready true"]).toContain('"show":false');
    expect(want.learning["/v0/scores"]).toContain('"window":"ready"');
    expect(want.learning["/v0/fingerprints"]).toMatch(/"hash":"[0-9a-f]{64}"/);
  });
});
