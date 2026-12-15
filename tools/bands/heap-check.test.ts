// The bands-now runs that fill a fresh store, GET /v0/reach's step included, fit the memory a Worker has: heap-check.mjs
// runs them in workerd under a 64 MB heap cap, here on a made-up capture whose quarters are
// as big in memory as the busiest of the real capture's (about 168,000 station and cell
// pairs a quarter, some 10 MB each once tallied). A run that held every quarter it touched
// ran out of memory by its third run under this cap.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, expect, it } from "vitest";

const Q = 900_000, H = 4 * Q;
const FIRST = Date.UTC(2026, 11, 6, 16, 30);
const RUNS = 4;
const BOUND_MB = 64;
const BANDS = ["80m", "40m", "30m", "20m", "17m", "15m", "10m"];
const FIELDS = 30 * 40;
/** Distinct stations a side a cell a quarter, out of a cell's 2x as many; neighbouring quarters share half. */
const PER_QUARTER = 10;
const call = (cell: number, side: string, k: number) => `Q0${cell.toString(36).toUpperCase()}${side}${String.fromCharCode(65 + k)}`;
const grid = (lonIx: number, latIx: number) => `${String.fromCharCode(65 + lonIx)}${String.fromCharCode(65 + latIx)}55`;

/** Four rows for the quarter ending at `end`, every four minutes, each with a quarter of its spots. */
function quarterRows(dir: string, end: number) {
  const qi = end / Q;
  const rows: string[][] = [[], [], [], []];
  for (let b = 0; b < BANDS.length; b++) {
    for (let f = 0; f < FIELDS; f++) {
      const cell = b * FIELDS + f;
      const from = f % 30, to = Math.floor(f / 30);
      const senderGrid = grid(from % 15, Math.floor(from / 15)), receiverGrid = grid(to % 18, 6 + Math.floor(to / 18));
      for (let k = 0; k < PER_QUARTER; k++) {
        const j = (k + qi * (PER_QUARTER / 2)) % (2 * PER_QUARTER);
        rows[k % 4]!.push(JSON.stringify({ band: BANDS[b], mode: "FT8", senderCall: call(cell, "S", j), receiverCall: call(cell, "R", j), senderGrid, receiverGrid }));
      }
    }
  }
  rows.forEach((spots, i) => writeFileSync(join(dir, `${end - Q + 30_000 + i * 240_000}.gz`), gzipSync(spots.join("\n"), { level: 1 })));
}

const dir = mkdtempSync(join(tmpdir(), "heap-check-capture-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it(`fills a fresh store from the busiest capture under a ${BOUND_MB} MB heap, run after run`, () => {
  // The quarters these runs read: their own and the two hours before, and yesterday's three hours.
  const last = FIRST + (RUNS - 1) * Q;
  for (let e = FIRST - 11 * Q; e <= last; e += Q) quarterRows(dir, e);
  for (let e = FIRST - 25 * H + Q; e <= last - 22 * H; e += Q) quarterRows(dir, e);
  const r = spawnSync(process.execPath, ["tools/bands/heap-check.mjs", ".", dir, new Date(FIRST).toISOString(), String(RUNS), String(BOUND_MB)], { encoding: "utf8" });
  expect(r.status, r.stdout + r.stderr).toBe(0);
  expect(r.stdout.match(/^run \d+ .* reach \d+ KB \{"cells":\d+,"next":\d+\}$/gm), r.stdout).toHaveLength(RUNS);
}, 240_000);
