// The DXCC runs fit the memory a Worker has: heap-check.mjs runs them in workerd under a 64 MB
// heap cap. First from a fresh bucket on a made-up capture whose quarters are busier than the
// busiest of the real capture's (about 90,000 sender and key pairs a quarter, 18,000 keys,
// against the real busiest hour's 168,000 pairs and 18,000 keys); then the hourly step over a
// bucket holding 7 days of made-up hours with 132,000 known cells (the real capture's most
// was 103,000).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, expect, it } from "vitest";

const Q = 900_000, H = 4 * Q, DAY = 24 * H;
const FIRST = Date.UTC(2026, 11, 6, 16, 0);
const BOUND_MB = 64;
const BANDS = ["80m", "40m", "30m", "20m", "17m", "15m", "10m"];
const FIELDS = 60, ENTITIES = 43, PER_KEY = 5;
const grid = (f: number) => `${String.fromCharCode(65 + (f % 18))}${String.fromCharCode(65 + Math.floor(f / 18) + 4)}55`;

/** Four rows for the quarter ending at `end`, every four minutes; neighbouring quarters share half their senders. */
function quarterRows(dir: string, end: number) {
  const qi = end / Q;
  const rows: string[][] = [[], [], [], []];
  for (let f = 0; f < FIELDS; f++) {
    for (let b = 0; b < BANDS.length; b++) {
      for (let e = 1; e <= ENTITIES; e++) {
        for (let k = 0; k < PER_KEY; k++) {
          const j = (k + qi * 3 + f) % (2 * PER_KEY);
          rows[k % 4]!.push(JSON.stringify({ band: BANDS[b], mode: "FT8", senderCall: `Q0${e}S${j}`, receiverCall: `Q0R${f}B${b}K${k % 3}`, receiverGrid: grid(f), senderGrid: "", senderDxcc: e }));
        }
      }
    }
  }
  rows.forEach((spots, i) => writeFileSync(join(dir, `${end - Q + 30_000 + i * 240_000}.gz`), gzipSync(spots.join("\n"), { level: 1 })));
}

const dir = mkdtempSync(join(tmpdir(), "dxcc-heap-check-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const check = (capture: string, first: number, runs: number, hours?: string, env: Record<string, string> = {}) =>
  spawnSync(process.execPath, ["tools/dxcc/heap-check.mjs", ".", capture, new Date(first).toISOString(), String(runs), String(BOUND_MB), ...(hours ? [hours] : [])], { encoding: "utf8", env: { ...process.env, ...env } });

it(`tallies the busiest quarters from a fresh bucket under a ${BOUND_MB} MB heap, run after run`, () => {
  const capture = join(dir, "capture");
  mkdirSync(capture);
  // The runs' own quarters, the first run's hour and the hour each later run builds.
  for (let e = FIRST - 8 * H; e <= FIRST + 2 * Q; e += Q) quarterRows(capture, e);
  const r = check(capture, FIRST, 3);
  expect(r.status, r.stdout + r.stderr).toBe(0);
  expect([...r.stdout.matchAll(/^run \d+ .*"quarters":(\d+),/gm)].map((m) => m[1]), r.stdout).toEqual(["4", "5", "5"]);
}, 240_000);

it(`rebuilds the busiest hours one after another under a ${BOUND_MB} MB heap, and the next run takes them all in`, () => {
  const r = check(join(dir, "capture"), FIRST, 2, undefined, { REBUILD: "1" });
  expect(r.status, r.stdout + r.stderr).toBe(0);
  const made = Number(/^rebuild .* made (\d+) ok$/m.exec(r.stdout)?.[1]);
  expect(made, r.stdout).toBeGreaterThanOrEqual(5);
  expect(Number(/^run 2 .*"made":(\d+),/m.exec(r.stdout)?.[1]), r.stdout).toBeGreaterThanOrEqual(made);
}, 240_000);

it(`makes the hour's figures from 7 days of hours with 132,000 known cells under a ${BOUND_MB} MB heap`, () => {
  const capture = join(dir, "capture-1"), hours = join(dir, "hours");
  mkdirSync(capture);
  mkdirSync(hours);
  quarterRows(capture, FIRST);
  // 132,000 keys: 200 fields x 11 bands x 60 entities, each heard every other hour.
  const keys: number[] = [];
  for (let f = 0; f < 200; f++) for (let b = 0; b < 11; b++) for (let e = 1; e <= 60; e++) keys.push((f * 16 + b) * 1024 + e);
  for (let end = FIRST - 8 * DAY; end <= FIRST; end += H) {
    const odd = (end / H) % 2;
    const n: number[] = [], g = new Map<number, number>(), ga = new Map<number, number>(), fa = new Map<number, number>(), rc = new Map<number, number>();
    keys.forEach((k, i) => {
      if (i % 2 !== odd) return;
      const f = Math.floor(k / 16384), b = Math.floor(k / 1024) % 16, e = k % 1024, c = 1 + (i % 9);
      n.push(k, c);
      g.set(b * 1024 + e, (g.get(b * 1024 + e) ?? 0) + c);
      ga.set(e, (ga.get(e) ?? 0) + c);
      fa.set(f * 1024 + e, (fa.get(f * 1024 + e) ?? 0) + c);
      rc.set(f * 16 + b, 20);
    });
    writeFileSync(join(hours, `${end}.json`), JSON.stringify({ v: 1, end, measured: true, n, r: [...rc].flat(), g: [...g].flat(), ga: [...ga].flat(), fa: [...fa].flat() }));
  }
  const r = check(capture, FIRST, 1, hours);
  expect(r.status, r.stdout + r.stderr).toBe(0);
  expect(r.stdout, r.stdout).toMatch(/seeded \d+ hours, 132000 known cells/);
  expect(r.stdout.match(/^run 1 .*"asOf":\d+/m), r.stdout).not.toBeNull();
}, 240_000);
