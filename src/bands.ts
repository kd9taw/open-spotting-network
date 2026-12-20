// Bands now (decision 155): which bands are open between two
// Maidenhead fields over the last 60 minutes, the chance each is open in the next 60, and
// how often it was open at this time on earlier days. Built from capture rows only, every
// 15 minutes. Open is decision 129's floor: FLOOR senders, FLOOR receivers, no station over
// DOMINANCE of the reports. Nothing here keeps or returns a callsign: stations are counted
// under a 32-bit hash, and only floor results and model chances leave this file.
//
// The same code serves the Worker's cron and the held-out check that replays the capture
// (tools/bands/replay.mjs), so what was checked is what runs.

import { DOMINANCE, FLOOR, station } from "./stats";

/** FT8 on these bands, in wavelength order: the bands of decision 129's pages. */
export const NOW_BANDS = ["160m", "80m", "60m", "40m", "30m", "20m", "17m", "15m", "12m", "10m", "6m"] as const;
export const QUARTER_MS = 900_000;
export const HOUR_MS = 4 * QUARTER_MS;
export const DAY_MS = 24 * HOUR_MS;
/** Earlier days used for `usual`. */
export const KEEP_DAYS = 28;
/**
 * Earlier days the model's days-open share (`clim`, `ndays`) reads: the model of 2026-12-11
 * was fitted and checked with at most this many, so more would feed it a share it never saw.
 * Raise it with a refit on longer capture.
 */
export const MODEL_DAYS = 6;
/**
 * A window with a hole longer than this between capture rows (or at either end) is not a
 * measure: spots heard in the hole are missing, so a closed band could be the hole. Rows
 * come every 30 s; the longest hole in the capture of 4 to 12 Dec was 190 s.
 */
export const MAX_GAP_MS = 300_000;
/**
 * A window any MAX_GAP_MS of which held fewer spots than this, all bands and modes as the bridge
 * counts its capture rows, is not a measure either: the feed was nearly silent, which reads as
 * closed bands as a hole does. PROPOSED, for the owner to pick (2026-12-20): in the capture of
 * 4 to 19 Dec 2026 the quietest 5 minutes of a window with no hole held 18,581 (4 Dec; 36,411
 * from the 5th on), the middle one 99,222; the windows ending 19:00 to 19:45Z on 17 Dec, after
 * the feed's outage, at most 291. Only those four trip it.
 */
export const QUIET_SPOTS = 5_000;

const FIELDS = 18 * 18;
const LOCATOR = /^[A-R]{2}[0-9]{2}/i;
const BAND_INDEX = new Map<string, number>(NOW_BANDS.map((b, i) => [b, i]));

/** 0 to 323: the longitude letter times 18 plus the latitude letter. */
export const fieldIndex = (code: string) => (code.charCodeAt(0) - 65) * 18 + (code.charCodeAt(1) - 65);
export const fieldCode = (f: number) => String.fromCharCode(65 + Math.floor(f / 18), 65 + (f % 18));
export const FIELD_CODE = /^[A-R]{2}$/;
/** One band and ordered pair of fields: sender's field, then receiver's. */
export const cellOf = (band: number, from: number, to: number) => (band * FIELDS + from) * FIELDS + to;
export const cellParts = (cell: number) => ({ band: Math.floor(cell / (FIELDS * FIELDS)), from: Math.floor(cell / FIELDS) % FIELDS, to: cell % FIELDS });

/** FNV-1a, 32 bits, of the station as decision 124 counts it (also the DXCC tally's, src/dxcc.ts). */
export function stationId(call: string): number {
  const s = station(call);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

export interface SpotLike {
  band: string;
  mode: string;
  senderCall: string;
  receiverCall: string;
  senderGrid: string;
  receiverGrid: string;
}

/** Reports by station on each side of one cell. */
interface Tally {
  s: Map<number, number>;
  r: Map<number, number>;
}

/** The capture rows stored in one quarter hour, [end - 15 min, end), tallied by cell; held as QuarterJson once whole. */
export interface Quarter {
  end: number;
  /** When each row was stored, ms. */
  rows: number[];
  /** Each row's spots as the bridge counts them; null once a row came without a count. */
  spots: number[] | null;
  cells: Map<number, Tally>;
}

export const newQuarter = (end: number): Quarter => ({ end, rows: [], spots: [], cells: new Map() });

/** Adds one capture row's spots, `n` of them in all as the bridge counts them. Only FT8 on NOW_BANDS with both locators is tallied. */
export function addRow(q: Quarter, at: number, spots: Iterable<SpotLike>, n?: number): void {
  q.rows.push(at);
  if (n === undefined) q.spots = null;
  else q.spots?.push(n);
  for (const s of spots) {
    if (s.mode !== "FT8") continue;
    const band = BAND_INDEX.get(s.band);
    if (band === undefined || !LOCATOR.test(s.senderGrid ?? "") || !LOCATOR.test(s.receiverGrid ?? "")) continue;
    if (typeof s.senderCall !== "string" || typeof s.receiverCall !== "string") continue;
    const cell = cellOf(band, fieldIndex(s.senderGrid.toUpperCase()), fieldIndex(s.receiverGrid.toUpperCase()));
    let t = q.cells.get(cell);
    if (!t) q.cells.set(cell, (t = { s: new Map(), r: new Map() }));
    bump(t.s, stationId(s.senderCall));
    bump(t.r, stationId(s.receiverCall));
  }
}
const bump = (m: Map<number, number>, k: number, n = 1) => void m.set(k, (m.get(k) ?? 0) + n);

/** One gzipped capture row (one JSON spot a line), as the bridge stores it. */
export async function rowSpots(data: Uint8Array): Promise<SpotLike[]> {
  const text = await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
  const out: SpotLike[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line) as SpotLike);
    } catch {
      // A malformed line is skipped, as the reload does.
    }
  }
  return out;
}

/** A whole quarter, as the bucket keeps it and as a run holds it: about half the memory of its Maps. */
export interface QuarterJson {
  end: number;
  rows: number[];
  /** Each row's spots, as `rows`; absent when a row came without a count, and in quarters stored before 2026-12-20. */
  spots?: number[];
  /** [cell, [station, reports, ...] as senders, [station, reports, ...] as receivers] */
  cells: [number, number[], number[]][];
}
const flat = (m: Map<number, number>) => [...m].flat();
const addFlat = (m: Map<number, number>, a: number[]) => {
  for (let i = 0; i + 1 < a.length; i += 2) bump(m, a[i]!, a[i + 1]!);
};
export const quarterToJson = (q: Quarter): QuarterJson => ({ end: q.end, rows: q.rows, ...(q.spots && { spots: q.spots }), cells: [...q.cells].map(([c, t]) => [c, flat(t.s), flat(t.r)]) });

/**
 * Whether the hour ending at `end`, from its four quarters' rows, is a measure: all four held, no
 * gap between rows (or at either end) over MAX_GAP_MS, and, when every quarter has its rows'
 * counts, no MAX_GAP_MS of it with under QUIET_SPOTS spots, so a quiet stretch between busy rows
 * is caught as a hole is.
 */
export function isMeasure(end: number, quarters: { end: number; rows: number[]; spots?: number[] }[]): boolean {
  const start = end - HOUR_MS;
  const ends = new Set(quarters.map((q) => q.end));
  if (![0, 1, 2, 3].every((k) => ends.has(end - k * QUARTER_MS))) return false;
  const counted = quarters.every((q) => q.spots?.length === q.rows.length);
  const rows = quarters.flatMap((q) => q.rows.map((at, i) => [at, counted ? q.spots![i]! : 0] as const)).sort((a, b) => a[0] - b[0]);
  let last = start;
  for (const [at] of [...rows, [end]]) {
    if (at - last > MAX_GAP_MS) return false;
    last = Math.max(last, at);
  }
  if (!counted) return true;
  // A row holds the spots that came before it was stored, so the spots of any 5 minutes inside the
  // hour are least just before a row is stored, or at the end: those of the rows in [t - MAX_GAP_MS, t),
  // for t each row's time, and the end's next millisecond.
  let i = 0, sum = 0;
  for (let j = 0; j <= rows.length; j++) {
    const t = j < rows.length ? rows[j]![0] : end + 1;
    while (i < j && rows[i]![0] < t - MAX_GAP_MS) sum -= rows[i++]![1];
    if (t - MAX_GAP_MS > start && sum < QUIET_SPOTS) return false;
    if (j < rows.length) sum += rows[j]![1];
  }
  return true;
}

/** One cell over a window: distinct senders and receivers, and whether it meets the floor. */
export interface Figure {
  s: number;
  r: number;
  open: boolean;
}
/** The 60 minutes ending at `end`. `measured` is false when a quarter is missing, or the capture has a hole or a nearly silent stretch (isMeasure). */
export interface Window {
  end: number;
  measured: boolean;
  cells: Map<number, Figure>;
}

/** Decision 129's floor on one side: FLOOR stations, none with more than DOMINANCE of the reports. */
function side(m: Map<number, number>, reports: number): boolean {
  if (m.size < FLOOR) return false;
  let top = 0;
  for (const n of m.values()) if (n > top) top = n;
  return top <= DOMINANCE * reports;
}

/** The window ending at `end` from its four quarters, in their stored form (unmeasured unless isMeasure). */
export function windowOf(end: number, quarters: (QuarterJson | undefined)[]): Window {
  const start = end - HOUR_MS;
  const held = quarters.filter((q): q is QuarterJson => q !== undefined && q.end > start && q.end <= end);
  // One cell is merged at a time, in the order the cells first appear, so no whole hour of
  // stations is held: where each quarter keeps each cell, and one pair of Maps used again.
  const at = held.map((q) => new Map(q.cells.map(([cell], i) => [cell, i])));
  const cells = new Map<number, Figure>();
  const s = new Map<number, number>(), r = new Map<number, number>();
  for (const q of held) {
    for (const [cell] of q.cells) {
      if (cells.has(cell)) continue;
      s.clear();
      r.clear();
      held.forEach((h, k) => {
        const i = at[k]!.get(cell);
        if (i === undefined) return;
        addFlat(s, h.cells[i]![1]);
        addFlat(r, h.cells[i]![2]);
      });
      let reports = 0;
      for (const n of s.values()) reports += n;
      cells.set(cell, { s: s.size, r: r.size, open: side(s, reports) && side(r, reports) });
    }
  }
  return { end, measured: isMeasure(end, held), cells };
}

export interface WindowJson {
  end: number;
  measured: boolean;
  /** cell, senders, receivers, open (1 or 0), repeated */
  cells: number[];
}
export const windowToJson = (w: Window): WindowJson => ({ end: w.end, measured: w.measured, cells: [...w.cells].flatMap(([c, f]) => [c, f.s, f.r, f.open ? 1 : 0]) });
export function windowFromJson(j: WindowJson): Window {
  const cells = new Map<number, Figure>();
  for (let i = 0; i + 3 < j.cells.length; i += 4) cells.set(j.cells[i]!, { s: j.cells[i + 1]!, r: j.cells[i + 2]!, open: j.cells[i + 3] === 1 });
  return { end: j.end, measured: j.measured, cells };
}
/**
 * A window's open cells alone, about a quarter of them, for the earlier days of which only
 * whether a cell was open is read. Never to be stored, nor read for figures: its closed cells
 * are missing.
 */
export function openCellsFromJson(j: WindowJson): Window {
  const cells = new Map<number, Figure>();
  for (let i = 0; i + 3 < j.cells.length; i += 4) if (j.cells[i + 3] === 1) cells.set(j.cells[i]!, { s: j.cells[i + 1]!, r: j.cells[i + 2]!, open: true });
  return { end: j.end, measured: j.measured, cells };
}

/** Distinct senders and receivers by cell in one quarter: the model's 15-minute inputs. */
export function quarterSides(q: QuarterJson): Map<number, [number, number]> {
  return new Map(q.cells.map(([c, s, r]) => [c, [s.length / 2, r.length / 2]]));
}

/** What the features read: windows and quarters by end time, undefined when not held. */
export interface History {
  window(end: number): Window | undefined;
  sides(end: number): Map<number, [number, number]> | undefined;
}

export const FEATURES = [
  "s0", "r0", "o0", "s1", "r1", "o1", "s2", "r2", "o2",
  "s15_0", "r15_0", "s15_1", "r15_1", "s15_2", "r15_2", "s15_3", "r15_3",
  "s_y", "r_y", "o_y", "s_yn", "r_yn", "o_yn", "s_yp", "r_yp", "o_yp",
  "clim", "ndays",
  "rev_s0", "rev_o0", "up_s0", "up_o0", "dn_s0", "dn_o0", "up_oy", "dn_oy",
  "fs0", "fr0", "fsy", "fry",
  "band", "dist", "ut", "lt_s", "lt_r", "lat_s", "lat_r",
] as const;

const mod24 = (h: number) => ((h % 24) + 24) % 24;
const lon = (f: number) => Math.floor(f / 18) * 20 - 170;
const lat = (f: number) => (f % 18) * 10 - 85;
const rad = (d: number) => (d * Math.PI) / 180;
function distance(a: number, b: number): number {
  const [p1, l1, p2, l2] = [rad(lat(a)), rad(lon(a)), rad(lat(b)), rad(lon(b))];
  const c = Math.sin(p1) * Math.sin(p2) + Math.cos(p1) * Math.cos(p2) * Math.cos(l1 - l2);
  return 6371 * Math.acos(Math.min(1, Math.max(-1, c)));
}

/** Per band and field, the most senders (as sender's field) and receivers (as receiver's field) of any cell. */
function fieldMax(w: Window | undefined) {
  const s = new Map<number, number>(), r = new Map<number, number>();
  for (const [cell, f] of w?.cells ?? []) {
    const { band, from, to } = cellParts(cell);
    const ks = band * FIELDS + from, kr = band * FIELDS + to;
    if (f.s > (s.get(ks) ?? 0)) s.set(ks, f.s);
    if (f.r > (r.get(kr) ?? 0)) r.set(kr, f.r);
  }
  return { s, r };
}

/**
 * Everything the model reads at the decision time `now` (a quarter end), for the window
 * [now, now + 60 min). Undefined windows read as zeros, as in the study; a window that is
 * not measured is left out of the days-open share, and so is an earlier day not held.
 * `held` is false while a window the model always had in its fit is not held: the last two
 * hours' and yesterday's three. Read as zeros, they say the band was dead (yesterday's would
 * pull an open band's chance from about 0.84 to 0.46), so there is no chance without them.
 */
export function snapshot(h: History, now: number) {
  const w = (back: number) => h.window(now - back);
  const sides = [3, 2, 1, 0].map((k) => h.sides(now - k * QUARTER_MS));
  const yesterday = now + HOUR_MS - DAY_MS;
  const earlier = (end: number, days: number) => {
    const out: Window[] = [];
    for (let k = 1; k <= days; k++) {
      const x = h.window(end - k * DAY_MS);
      if (x?.measured) out.push(x);
    }
    return out;
  };
  const w1 = w(HOUR_MS), w2 = w(2 * HOUR_MS);
  const wy = h.window(yesterday), wyn = h.window(yesterday + HOUR_MS), wyp = h.window(yesterday - HOUR_MS);
  return {
    now,
    w0: w(0), w1, w2, wy, wyn, wyp,
    held: [w1, w2, wy, wyn, wyp].every((x) => x !== undefined),
    sides,
    /** Earlier days' windows ending one hour from now: the model's days-open share. */
    ahead: earlier(now + HOUR_MS, MODEL_DAYS),
    /** Earlier days' windows ending now: `usual` in the reply. */
    same: earlier(now, KEEP_DAYS),
    max0: fieldMax(w(0)),
    maxy: fieldMax(h.window(yesterday)),
  };
}
export type Snapshot = ReturnType<typeof snapshot>;

export function features(x: Snapshot, cell: number): number[] {
  const { band, from, to } = cellParts(cell);
  const fig = (w: Window | undefined, c = cell) => w?.cells.get(c);
  const s = (w: Window | undefined, c = cell) => fig(w, c)?.s ?? 0;
  const r = (w: Window | undefined, c = cell) => fig(w, c)?.r ?? 0;
  const o = (w: Window | undefined, c = cell) => (fig(w, c)?.open ? 1 : 0);
  const rev = cellOf(band, to, from);
  const up = band + 1 < NOW_BANDS.length ? cellOf(band + 1, from, to) : -1;
  const dn = band > 0 ? cellOf(band - 1, from, to) : -1;
  const q = x.sides.flatMap((m) => m?.get(cell) ?? [0, 0]);
  const open = x.ahead.reduce((n, w) => n + o(w), 0);
  const ut = mod24(x.now / HOUR_MS + 0.5);
  return [
    s(x.w0), r(x.w0), o(x.w0), s(x.w1), r(x.w1), o(x.w1), s(x.w2), r(x.w2), o(x.w2),
    ...q,
    s(x.wy), r(x.wy), o(x.wy), s(x.wyn), r(x.wyn), o(x.wyn), s(x.wyp), r(x.wyp), o(x.wyp),
    x.ahead.length ? open / x.ahead.length : 0, x.ahead.length,
    s(x.w0, rev), o(x.w0, rev), s(x.w0, up), o(x.w0, up), s(x.w0, dn), o(x.w0, dn), o(x.wy, up), o(x.wy, dn),
    x.max0.s.get(band * FIELDS + from) ?? 0, x.max0.r.get(band * FIELDS + to) ?? 0,
    x.maxy.s.get(band * FIELDS + from) ?? 0, x.maxy.r.get(band * FIELDS + to) ?? 0,
    band, distance(from, to), ut, mod24(ut + lon(from) / 15), mod24(ut + lon(to) / 15), lat(from), lat(to),
  ];
}

/**
 * Gradient-boosted trees as tools/bands/convert.py writes them from LightGBM: per tree, for
 * each split node its feature, threshold and children (a negative child ~i is leaf i), and
 * the leaf values. A value at or below the threshold goes left. The chance is the logistic
 * of the summed leaves.
 */
export interface Tree {
  f: number[];
  t: number[];
  l: number[];
  r: number[];
  v: number[];
}
export interface Model {
  /** The feature names in order; must equal FEATURES. */
  features: string[];
  trees: Tree[];
  /** Cells open at least once in the fitting data, sorted. */
  cells: number[];
  /** The fit's cut, ISO time: fitted on windows ending before it. */
  cut: string;
}

export function chance(m: Pick<Model, "trees">, x: ArrayLike<number>): number {
  let sum = 0;
  for (const t of m.trees) {
    let i = 0;
    if (t.f.length === 0) {
      sum += t.v[0]!;
      continue;
    }
    for (;;) {
      const next = x[t.f[i]!]! <= t.t[i]! ? t.l[i]! : t.r[i]!;
      if (next < 0) {
        sum += t.v[~next]!;
        break;
      }
      i = next;
    }
  }
  return 1 / (1 + Math.exp(-sum));
}
