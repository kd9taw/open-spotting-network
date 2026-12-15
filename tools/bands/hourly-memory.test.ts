// The hourly jobs' memory guard: both crons' runs (heap-check.mjs here and in tools/dxcc), with
// every model held, on a made-up hour about 1.5 times as heavy as the real capture's busiest,
// run to completion under a 112 MB heap cap (a Worker's isolate has 128 MB in all); a run that
// runs out of memory fails. What it needs today is in tools/bands/README.md. The runs are in
// steady state (STEADY=1): the bucket holds what a server that ran all along holds, so the
// bands runs load every window and give every cell a next figure, and the DXCC run on the
// clock hour makes the hour's chances.
//
// The made-up hour copies the real busiest hour's shape (quarters ending 2026-12-06 15:45Z to
// 16:30Z), measured once from the capture as counts only: REAL below. Callsigns are made up
// (Q0 prefix). Four quarters, one per quarter of the clock hour, in rows of 20,000 spots (the
// bridge's most a row), so every quarter the runs read is as heavy as these.
import { spawnSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, expect, it } from "vitest";

const Q = 900_000, H = 4 * Q;
const BOUND_MB = 112;
const BANDS = ["160m", "80m", "60m", "40m", "30m", "20m", "17m", "15m", "12m", "10m", "6m"];

/**
 * The real busiest hour, counted as src/bands.ts (FT8, both locators: cells are band, sender
 * field, receiver field) and src/dxcc.ts (keys are receiver field, band, sender entity) count
 * it: the busiest of its four quarters, and the hour. Reports are every spot in a quarter.
 */
const REAL = {
  quarter: { reports: 597_230, senders: 4_509, receivers: 5_756, cells: 8_358, senderCells: 64_182, receiverCells: 106_680, dxKeys: 11_591, senderKeys: 71_865 },
  hour: { senders: 7_405, receivers: 6_999, cells: 12_383, senderCells: 151_659, receiverCells: 194_862, dxKeys: 17_889, senderKeys: 168_473 },
};
/** Reports by band over the real hour, as shares. */
const SHARE = [20_821, 83_747, 19_493, 398_441, 123_336, 595_356, 181_765, 370_683, 111_598, 270_599, 1_299];

// The made-up hour's sizes: stations in all and a quarter, fields, and how they meet.
const SENDERS = 11_170, Q_SENDERS = 6_850, RECEIVERS = 10_560, Q_RECEIVERS = 8_700;
const S_FIELDS = 160, R_FIELDS = 156;
/**
 * A sender field's bands; the receiver fields a sender field reaches on a band in a quarter; of
 * them, each sender's; the receivers that hear a sender in each, out of the first SPREAD + PER
 * of the field's on that band.
 */
const FIELD_BANDS = 4, LIST = 22, PICKS = 16, PER = 9, SPREAD = 20;
/** Of the receiver fields a sender field reaches, how many change from one quarter to the next. */
const ROT = 4;
/** Senders who keep their band all hour. */
const STABLE = 0.85;
const ROW_SPOTS = 20_000;
/** Rows each made-up quarter is stored in. */
const rows: number[] = [];

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const total = SHARE.reduce((a, b) => a + b);
const cum: number[] = [];
SHARE.reduce((a, b, i) => (cum[i] = a + b / total), 0);
const pickBand = (u: number) => cum.findIndex((c) => u < c);
const fieldName = (f: number) => String.fromCharCode(65 + Math.floor(f / 18), 65 + (f % 18));
// The fields: first those of the cells the bands model knows (src/bands-model.json), most cells
// first, as the real busiest hour's fields are; then others, to make up the count.
const modelCells: number[] = JSON.parse(readFileSync("src/bands-model.json", "utf8")).cells;
const knownTo = new Map<number, number[]>();
const fromCount = new Map<number, number>(), toCount = new Map<number, number>();
for (const c of modelCells) {
  const b = Math.floor(c / (324 * 324)), from = Math.floor(c / 324) % 324, to = c % 324;
  fromCount.set(from, (fromCount.get(from) ?? 0) + 1);
  toCount.set(to, (toCount.get(to) ?? 0) + 1);
  (knownTo.get(from * 16 + b) ?? knownTo.set(from * 16 + b, []).get(from * 16 + b)!).push(to);
}
const fieldList = (counts: Map<number, number>, n: number, stride: number) => {
  const out = [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([f]) => f).slice(0, n);
  for (let f = 0; out.length < n; f = (f + stride) % 324) if (!out.includes(f)) out.push(f);
  return out;
};
const S_LIST = fieldList(fromCount, S_FIELDS, 7), R_LIST = fieldList(toCount, R_FIELDS, 11);
/** Sender `s`'s place in S_LIST: most senders in the model's fields, as in the real hour, where the other fields' cells are too thin to be open. */
const KNOWN_FIELDS = fromCount.size, IN_KNOWN = 0.88;
const sIndex = (s: number) => (rng(7e6 + s)() < IN_KNOWN ? s % KNOWN_FIELDS : KNOWN_FIELDS + (s % (S_FIELDS - KNOWN_FIELDS)));
const sField = (s: number) => S_LIST[sIndex(s)]!;
const rFieldOf: number[] = [], rBands: number[][] = [];
for (let r = 0; r < RECEIVERS; r++) {
  const g = rng(1e6 + r);
  rFieldOf.push(R_LIST[Math.floor(g() * R_FIELDS)]!);
  const bs = new Set<number>();
  while (bs.size < 2) bs.add(pickBand(g()));
  rBands.push([...bs]);
}
/** A sender's entity: one a field, and a second for half the senders of two fields in three. */
const sEntity = (s: number) => {
  const i = sIndex(s);
  return 1 + (i % 3 !== 0 && Math.floor(s / S_FIELDS) % 2 ? S_FIELDS + i : i);
};
/** A sender field's bands: in the model's fields, those it knows the most cells on. */
const fieldBands = S_LIST.map((f, i) => {
  const g = rng(6e6 + i), known = [...knownTo].filter(([k]) => Math.floor(k / 16) === f).sort((a, b) => b[1].length - a[1].length).map(([k]) => k % 16);
  const bs = new Set<number>(known.slice(0, FIELD_BANDS));
  while (bs.size < FIELD_BANDS) bs.add(pickBand(g()));
  return [...bs];
});
const longLists = new Map<number, number[]>();
/**
 * The receiver fields sender field `f` reaches on band `b` in quarter `v`: a window on a longer
 * list, whose first make cells the model knows, where it knows any.
 */
function reached(f: number, b: number, v: number): number[] {
  const k = f * 16 + b;
  let l = longLists.get(k);
  if (!l) {
    const g = rng(3e6 + k);
    l = (knownTo.get(k) ?? []).filter((rf) => R_LIST.includes(rf)).slice(0, LIST);
    while (l.length < LIST + 4 * ROT) {
      const rf = R_LIST[Math.floor(g() * R_FIELDS)]!;
      if (!l.includes(rf)) l.push(rf);
    }
    longLists.set(k, l);
  }
  return l.slice(v * ROT, v * ROT + LIST);
}

/** Quarter `v` of the hour (0 to 3): every spot as sender, receiver, band, receiver field. */
function quarterSpots(v: number, emit: (s: number, r: number, b: number, rf: number) => void) {
  const shiftS = Math.round((SENDERS - Q_SENDERS) / 3), shiftR = Math.round((RECEIVERS - Q_RECEIVERS) / 3);
  const heard = new Map<number, number[]>();
  for (let i = 0; i < Q_RECEIVERS; i++) {
    const r = (v * shiftR + i) % RECEIVERS;
    for (const b of rBands[r]!) {
      const k = rFieldOf[r]! * 16 + b;
      (heard.get(k) ?? heard.set(k, []).get(k)!).push(r);
    }
  }
  for (let i = 0; i < Q_SENDERS; i++) {
    const s = (v * shiftS + i) % SENDERS;
    const stable = rng(4e6 + s)() < STABLE;
    const g = rng(5e6 + s * 8 + (stable ? 0 : v + 1));
    const bs = fieldBands[sIndex(s)]!, b = bs[Math.floor(g() * bs.length)]!, l = reached(sField(s), b, v);
    const fs = new Set<number>();
    while (fs.size < PICKS) fs.add(l[Math.floor(g() * l.length)]!);
    for (const rf of fs) {
      const rs = heard.get(rf * 16 + b) ?? [];
      const start = Math.floor(g() * Math.min(rs.length, SPREAD));
      for (let k = 0; k < Math.min(PER, rs.length); k++) emit(s, rs[(start + k) % rs.length]!, b, rf);
    }
  }
}

const tally = () => ({ reports: 0, senders: new Set<number>(), receivers: new Set<number>(), cells: new Set<number>(), senderCells: new Set<number>(), receiverCells: new Set<number>(), dxKeys: new Set<number>(), senderKeys: new Set<number>() });
type Tally = ReturnType<typeof tally>;
/** Counted as REAL is: stations and cells from FT8 alone, keys from FT8 and FT4. */
function count(t: Tally, s: number, r: number, b: number, rf: number, ft8: boolean) {
  const cell = (b * 324 + sField(s)) * 324 + rf, key = (rf * 16 + b) * 1024 + sEntity(s);
  t.reports++;
  if (ft8) {
    t.senders.add(s);
    t.receivers.add(r);
    t.cells.add(cell);
    t.senderCells.add(s * 2e6 + cell);
    t.receiverCells.add(r * 2e6 + cell);
  }
  t.dxKeys.add(key);
  t.senderKeys.add(s * 1e7 + key);
}
const sizes = (t: Tally) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, typeof v === "number" ? v : v.size])) as Record<string, number>;

const sCall = (s: number) => `Q0S${s.toString(36).toUpperCase()}`, rCall = (r: number) => `Q0R${r.toString(36).toUpperCase()}`;
/** One of 11 squares in field `f`, so about 1.5 times the real hour's squares on each side. */
const square = (f: number, n: number) => `${fieldName(f)}${n % 11 % 10}${Math.floor((n % 11) / 10)}`;

const dir = mkdtempSync(join(tmpdir(), "hourly-memory-"));
const quarters = join(dir, "quarters"), capture = join(dir, "capture");
const made = { quarters: [] as Record<string, number>[], hour: {} as Record<string, number> };
// The runs: bands from 16:30Z (the real busiest hour's end), DXCC from 16:00Z, both on 6 Dec.
const BANDS_FIRST = Date.UTC(2026, 11, 6, 16, 30), BANDS_RUNS = 3;
const DXCC_FIRST = Date.UTC(2026, 11, 6, 16, 0), DXCC_RUNS = 2;

beforeAll(() => {
  mkdirSync(quarters);
  mkdirSync(capture);
  const hour = tally();
  for (let v = 0; v < 4; v++) {
    const t = tally(), lines: string[] = [];
    quarterSpots(v, (s, r, b, rf) => {
      const n = lines.length, ft8 = n % 13 !== 0;
      count(t, s, r, b, rf, ft8);
      count(hour, s, r, b, rf, ft8);
      const sf = sField(s), hz = [1840, 3573, 5357, 7074, 10136, 14074, 18100, 21074, 24915, 28074, 50313][b]! * 1000 + (s * 37) % 3000;
      lines.push(JSON.stringify({
        sq: 75_000_000_000 + v * 1e6 + n, freqHz: hz, band: BANDS[b], mode: ft8 ? "FT8" : "FT4", snrDb: -24 + (n % 30), rxTime: 1796570000 + v * 900,
        senderCall: sCall(s), senderGrid: square(sf, s), senderDxcc: sEntity(s), receiverCall: rCall(r), receiverGrid: `${square(rf, r)}AB`, receiverDxcc: 291, txTime: 1796570000 + v * 900,
      }));
    });
    made.quarters.push(sizes(t));
    // In rows of 20,000 spots, the last fewer; a run reads them in the order they were stored.
    rows.push(Math.ceil(lines.length / ROW_SPOTS));
    for (let i = 0; i < rows[v]!; i++) writeFileSync(join(quarters, `${v}-${i}.gz`), gzipSync(lines.slice(i * ROW_SPOTS, (i + 1) * ROW_SPOTS).join("\n"), { level: 1 }));
  }
  made.hour = sizes(hour);
  // Every quarter from 26 hours before the first run to after the last: the clock hour's quarter
  // v is made-up quarter v, linked, not copied.
  for (let end = DXCC_FIRST - 26 * H; end <= BANDS_FIRST + BANDS_RUNS * Q; end += Q) {
    const v = ((end - Q) / Q) % 4;
    for (let i = 0; i < rows[v]!; i++) linkSync(join(quarters, `${v}-${i}.gz`), join(capture, `${end - Q + 10_000 + i * 15_000}.gz`));
  }
}, 240_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("the made-up hour is about 1.5 times the real busiest hour, by stations, cells and spots", () => {
  for (const [k, real] of Object.entries(REAL.quarter)) expect(Math.max(...made.quarters.map((q) => q[k]!)), k).toBeGreaterThanOrEqual(1.5 * real);
  for (const [k, real] of Object.entries(REAL.hour)) expect(made.hour[k], k).toBeGreaterThanOrEqual(1.5 * real);
});

const check = (tool: string, first: number, runs: number) =>
  // DXCC: 5 renumbered copies of the hour, so about 1.5 times the cells the real server knew
  // over 7 days (103,162 on 13 Dec) are known.
  spawnSync(process.execPath, [tool, ".", capture, new Date(first).toISOString(), String(runs), String(BOUND_MB)], { encoding: "utf8", env: { ...process.env, HOLD_MODELS: "1", STEADY: "1", STEADY_VARIANTS: "5" } });

it(`the bands runs, every model held, complete under a ${BOUND_MB} MB heap cap`, () => {
  const r = check("tools/bands/heap-check.mjs", BANDS_FIRST, BANDS_RUNS);
  expect(r.status, r.stdout + r.stderr).toBe(0);
  // Every cell has a next figure: the model ran for each.
  const docs = [...r.stdout.matchAll(/^run \d+ .* reach \d+ KB \{"cells":(\d+),"next":(\d+)\}$/gm)];
  expect(docs, r.stdout).toHaveLength(BANDS_RUNS);
  for (const [, cells, next] of docs) expect(Number(next), r.stdout).toBe(Number(cells));
}, 300_000);

it(`the DXCC runs, every model held, complete under a ${BOUND_MB} MB heap cap`, () => {
  const r = check("tools/dxcc/heap-check.mjs", DXCC_FIRST, DXCC_RUNS);
  expect(r.status, r.stdout + r.stderr).toBe(0);
  // The first run, on the clock hour, makes the hour and its chances.
  expect(r.stdout, r.stdout).toMatch(/^run 1 .*"made":1,"asOf":\d+,"chances":[1-9]\d*\}$/m);
  expect(r.stdout.match(/^run \d+ /gm), r.stdout).toHaveLength(DXCC_RUNS);
}, 300_000);
