// The provisional figures' memory in the cron (src/provisional.ts, src/frozen.ts). It lives with
// the tools because it measures the heap with Node's own collector: the Worker's typecheck has
// no Node types. Every callsign here is made up (Q prefix).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { frozenKey } from "../src/card-shape";
import { LIMITS, STATE_KEY, frozenText, openProvisional } from "../src/provisional";

/** Early figures on, and every area on the short list: the longest header a run can write. */
const EARLY_HEADER = { held: [null, null] as [null, null], few: Array.from({ length: 11 * 324 }, (_, k) => k) };

describe("fix 3: the frozen offsets are small in the cron's isolate", () => {
  // The cron runs in the Worker's 128 MB scheduled isolate. Offsets for 150,000 stations x 3
  // bands in each mode, as large as a busy week's: what opening them keeps in memory, measured
  // with the collector run before and after.
  it("150,000 stations x 3 bands in each mode: at most 20 MB kept once opened", async () => {
    v8.setFlagsFromString("--expose-gc");
    const gc = vm.runInNewContext("gc") as () => void;
    let seed = 5;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const files = new Map<string, Uint8Array>();
    for (const mode of ["FT8", "FT4"]) {
      const calls = Array.from({ length: 150_000 }, (_, i) => `Q${i % 10}${mode === "FT8" ? "F" : "G"}${i}`).sort();
      const offsets: number[] = [];
      for (let i = 0; i < calls.length; i++) for (const band of [3, 5, 7]) offsets.push(i * 11 + band, Math.round((rnd() * 12 - 6) * 1000) / 1000, Math.round((rnd() * 10 - 5) * 1000) / 1000);
      const middle: number[] = [];
      for (let k = 0; k < 11 * 324; k++) if (rnd() < 0.4) middle.push(k, 0.5);
      files.set(frozenKey(mode), new TextEncoder().encode(frozenText({ v: 1, mode, asOf: 1, held: null, provisionalHeld: [null, null], ...(mode === "FT8" && { early: EARLY_HEADER }), calls, offsets, middle, withheld: [] })));
    }
    const bucket = {
      async get(key: string) {
        const bytes = files.get(key);
        // A copy, as a body fetched from the bucket is.
        return bytes ? { arrayBuffer: async () => bytes.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(bytes)) } : null;
      },
      async put() {},
    };
    const used = () => (gc(), gc(), process.memoryUsage().heapUsed + process.memoryUsage().arrayBuffers);
    const before = used();
    const prov = await openProvisional(bucket, Date.UTC(2026, 11, 14));
    const kept = used() - before;
    expect(prov).not.toBeNull();
    expect(kept).toBeLessThan(20e6);
  }, 60_000);
});

describe("the cron's memory with every station a newcomer", () => {
  // The whole cron in workerd (tools/bands/heap-check.mjs with a cards dir): the bands run, then
  // the provisional figures, under the bands run's own heap cap. Every station heard is a
  // newcomer: the frozen offsets name 150,000 others. Each quarter is as big as the busiest of
  // the real capture's (626,424 spots on 4 Dec 2026): 4,000 senders, 150 receivers each, in
  // rows every 30 s. The state starts at its limits (src/provisional.ts, LIMITS), and the first
  // run catches up an hour of quarters, the most one run counts.
  const BOUND_MB = 64, STATE_MB = 28, RUNS = 2;
  const Q = 900_000, FIRST = Date.UTC(2026, 11, 6, 16, 30);
  const SENDERS = 4_000, HEARD_BY = 150, ROWS = 30;
  const dir = mkdtempSync(join(tmpdir(), "prov-heap-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it(`fits a ${BOUND_MB} MB heap, run after run, and keeps a state of at most ${STATE_MB} MB`, async () => {
    const capture = join(dir, "capture"), cards = join(dir, "cards");
    mkdirSync(capture);
    mkdirSync(cards);
    const bands = ["20m", "40m", "15m"], letters = "ABCDEFGHIJKLMNOPQR";
    // Stations near in number share a field, 60 fields in all: a sender's receivers are in a few.
    const grid = (i: number) => {
      const f = Math.floor(i / 70) % 60;
      return `${letters[6 + (f % 6)]}${letters[4 + Math.floor(f / 6)]}${i % 10}${Math.floor(i / 10) % 10}`;
    };
    // The quarters the two runs read: the bands run's own five, and the hour the first catches up.
    for (let end = FIRST - 4 * Q; end <= FIRST + (RUNS - 1) * Q; end += Q) {
      const qi = end / Q;
      for (let row = 0; row < ROWS; row++) {
        const at = end - Q + 15_000 + row * 30_000, rx = Math.floor(at / 1000) - 5, lines: string[] = [];
        for (let s = row; s < SENDERS; s += ROWS)
          for (let k = 0; k < HEARD_BY; k++) {
            const r = (s + k + qi * 50) % 3_000;
            lines.push(`{"band":"${bands[s % 3]}","mode":"FT8","rxTime":${rx},"snrDb":${((s + k) % 41) - 25},"senderCall":"Q7S${s}","receiverCall":"Q6R${r}","senderGrid":"${grid(s)}","receiverGrid":"${grid(r)}"}`);
          }
        writeFileSync(join(capture, `${at}.gz`), gzipSync(lines.join("\n"), { level: 1 }));
      }
    }
    // Frozen offsets as large as a busy week's, naming none of these stations.
    for (const mode of ["FT8", "FT4"]) {
      const calls = Array.from({ length: 150_000 }, (_, i) => `Q${i % 10}${mode === "FT8" ? "F" : "G"}${i}`).sort();
      const offsets: number[] = [];
      for (let i = 0; i < calls.length; i++) for (const band of [3, 5, 7]) offsets.push(i * 11 + band, 1.25, -0.5);
      const middle = Array.from({ length: 11 * 324 }, (_, k) => [k, 0.5]).flat();
      writeFileSync(join(cards, encodeURIComponent(frozenKey(mode))), frozenText({ v: 1, mode, asOf: 1, held: null, provisionalHeld: [null, null], ...(mode === "FT8" && { early: EARLY_HEADER }), calls, offsets, middle, withheld: [] }));
    }
    // A state at its limits, each number as long as a real one: newcomers of 10 characters, all
    // but a thousand with their share of the receivers, and those thousand with the open reports.
    const through = FIRST - 5 * Q, hour = Math.floor((through / 1000 - 1) / 3600) * 3600;
    const LOUD = 1_000, quiet = LIMITS.newcomers - LOUD, per = Math.floor(LIMITS.receivers / quiet);
    const name = (i: number) => `Q8N${String(i).padStart(7, "0")}`;
    const calls: Record<string, unknown> = {};
    for (let i = 0; i < quiet; i++) calls[name(i)] = { f: { [i % 324]: 3 }, b: { "20m": { sum: -12.345678901234567, n: per, r: Array.from({ length: per }, (_, k) => 3_000_000_000 + i * per + k), f: [100, 200, 300], km: 1_234_567, k: 1_000 } }, last: hour };
    for (let i = quiet; i < LIMITS.newcomers; i++) calls[name(i)] = { f: { [i % 324]: 3 }, b: {}, last: hour };
    const reports: (string | number)[] = [];
    for (let i = 0; i < LIMITS.reports; i++) reports.push(name(quiet + (i % LOUD)), 5, 3_500_000_000 + i, -7.123456789012345, 5 * 324 * 324 + (i % 1000));
    const cells = Array.from({ length: 1000 }, (_, i) => [5 * 324 * 324 + i, -4000.123456789012, 500]).flat();
    const state = { v: 1, through, closedBefore: hour, modes: { FT8: { calls, open: { [hour]: { cells, reports } } } } };
    writeFileSync(join(cards, encodeURIComponent(STATE_KEY)), JSON.stringify(state));

    const r = spawnSync(process.execPath, ["tools/bands/heap-check.mjs", ".", capture, new Date(FIRST).toISOString(), String(RUNS), String(BOUND_MB), cards], { encoding: "utf8" });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const runs = [...r.stdout.matchAll(/^run \d+ .* state ([\d.]+) MB \{"cells":\d+,"next":\d+\}$/gm)];
    expect(runs, r.stdout).toHaveLength(RUNS);
    for (const m of runs) expect(Number(m[1]), r.stdout).toBeLessThanOrEqual(STATE_MB);
  }, 300_000);
});
