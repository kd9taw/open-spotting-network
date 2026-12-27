// The station report card's model (decisions 161 and 170). For one mode, every report is
//   report dB = the path's mean that hour (band, sender field, receiver field)
//             + the sender's offset on the band + the receiver's offset on the band,
// fitted by alternating least squares over pair-hours: one row per band, sender and receiver
// in a UTC hour, its dB the mean of that hour's reports. Only paths with 10+ pair-hours in
// the hour take part. An offset is shrunk toward 0 as if 5 pair-hours of 0 dB were added.
// Offsets are relative to the station's field: the path means take up whatever a whole
// field shares, so the card compares a station with its area, never with the world.
//
// Pure code: the hours come from a visitor the caller runs, one hour at a time, as often as
// the fit asks, and nothing of an hour is held after it. What a fit holds is two offsets and
// two counts per station-band, plus work arrays of the same size and fixed scratch.
// The daily job (tools/build-cards.mjs) reads the capture into hour tables with HourBuilder
// and fits the last 168 hours; the daily checks of decision 170 are computed here too.
import { station } from "./stats";

/** The bands a card is offered on, in this order in every table. */
export const BANDS = ["160m", "80m", "60m", "40m", "30m", "20m", "17m", "15m", "12m", "10m", "6m"] as const;
/** Each mode is its own fit, from its own hour tables (decision 170: FT8 and FT4 at once). */
export const MODES = ["FT8", "FT4"] as const;
const NB = BANDS.length;

/** A four-character locator as one number: field (0..323) x 100 + square (00..99). */
export function gridCode(grid: string): number | undefined {
  if (!/^[A-R]{2}[0-9]{2}/i.test(grid)) return undefined;
  const g = grid.toUpperCase();
  return ((g.charCodeAt(0) - 65) * 18 + g.charCodeAt(1) - 65) * 100 + (g.charCodeAt(2) - 48) * 10 + g.charCodeAt(3) - 48;
}
/** The centre of a square, degrees. */
export function centre(code: number) {
  const f = Math.floor(code / 100), d = code % 100;
  return { lat: (f % 18) * 10 - 90 + (d % 10) + 0.5, lon: Math.floor(f / 18) * 20 - 180 + Math.floor(d / 10) * 2 + 1 };
}
/** Distance between two squares' centres, km. */
export function km(a: number, b: number) {
  const p = centre(a), q = centre(b), r = Math.PI / 180;
  const h = Math.sin(((q.lat - p.lat) * r) / 2) ** 2 + Math.cos(p.lat * r) * Math.cos(q.lat * r) * Math.sin(((q.lon - p.lon) * r) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}
/** Bearing from one square's centre to another's, degrees from north, 0..360. */
export function bearing(from: number, to: number) {
  const a = centre(from), b = centre(to), r = Math.PI / 180;
  const p1 = a.lat * r, p2 = b.lat * r, dl = (b.lon - a.lon) * r;
  const az = Math.atan2(Math.sin(dl) * Math.cos(p2), Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl)) / r;
  return ((az % 360) + 360) % 360;
}
/** The sun's elevation at a square's centre at unix time t, degrees, by the capability study's simple formula. */
export function sunElevation(code: number, t: number) {
  const { lat, lon } = centre(code), r = Math.PI / 180;
  const year = Date.UTC(new Date(t * 1000).getUTCFullYear(), 0, 1) / 1000;
  const day = (t - year) / 86400 + 1;
  const dec = -23.44 * Math.cos((2 * Math.PI * (day + 10)) / 365.24) * r;
  const ha = ((((t % 86400) / 3600) - 12) * 15 + lon) * r;
  return Math.asin(Math.sin(lat * r) * Math.sin(dec) + Math.cos(lat * r) * Math.cos(dec) * Math.cos(ha)) / r;
}

/** A capture row, as the feed bridge stores it. */
export interface SpotRow {
  band: string;
  mode: string;
  senderCall: string;
  receiverCall: string;
  senderGrid?: string | null;
  receiverGrid?: string | null;
  snrDb?: number | null;
  rxTime: number;
}

/**
 * One UTC hour of one mode: a row per band, sender and receiver (stations by base call,
 * indexes into `calls`), with the sum and number of its reports and the grids of its first.
 */
export interface HourTable {
  hour: number;
  mode: string;
  calls: string[];
  band: Uint8Array;
  sender: Uint32Array;
  receiver: Uint32Array;
  snrSum: Int32Array;
  count: Uint16Array;
  senderGrid: Uint16Array;
  receiverGrid: Uint16Array;
}

export const CALL = /^[A-Z0-9/]+$/;
/**
 * Builds one hour table from capture rows. A row of another hour, mode or band, or without
 * both grids, both calls and a dB, is refused. So is, and counted in `refused`, a row whose
 * dB is not a whole number from -60 to +60 (`maxDb`), or whose station (after the station rule) is not
 * letters, digits and slashes (`call`): a receiver's call is free text from its reporting
 * program, and the stored table joins calls with "\n". (The project's rule drops a skimmer's
 * "-1"; the capability study's kept it.)
 */
export class HourBuilder {
  readonly hour: number;
  readonly mode: string;
  private identity: (call: string) => string;
  private maxDb: number;
  private call: RegExp;
  private ids = new Map<string, number>();
  private names: string[] = [];
  private rows = new Map<number, number>();
  private cols = { band: [] as number[], s: [] as number[], r: [] as number[], sum: [] as number[], n: [] as number[], sg: [] as number[], rg: [] as number[], first: [] as number[] };
  readonly refused = { call: 0, db: 0 };

  /**
   * `identity` names the station a call belongs to: by default the project's station rule.
   * `maxDb` bounds a report's size; the capability study's reproduction passes Infinity, as
   * the study kept every whole number, and a `call` pattern that also allows hyphens, as its
   * station kept a skimmer's "-1".
   */
  constructor(hour: number, mode: string, identity: (call: string) => string = station, maxDb = 60, call = CALL) {
    this.hour = hour;
    this.mode = mode;
    this.identity = identity;
    this.maxDb = maxDb;
    this.call = call;
  }

  private id(c: string) {
    let i = this.ids.get(c);
    if (i === undefined) this.ids.set(c, (i = this.names.push(c) - 1));
    return i;
  }

  add(x: SpotRow): boolean {
    if (x.mode !== this.mode || !(x.rxTime >= this.hour && x.rxTime < this.hour + 3600)) return false;
    const b = (BANDS as readonly string[]).indexOf(x.band);
    const snr = x.snrDb;
    if (b < 0 || typeof snr !== "number" || !x.senderCall || !x.receiverCall) return false;
    const sg = gridCode(x.senderGrid ?? ""), rg = gridCode(x.receiverGrid ?? "");
    if (sg === undefined || rg === undefined) return false;
    if (!Number.isInteger(snr) || Math.abs(snr) > this.maxDb) return this.refused.db++, false;
    const sc = this.identity(x.senderCall), rc = this.identity(x.receiverCall);
    if (!this.call.test(sc) || !this.call.test(rc)) return this.refused.call++, false;
    const s = this.id(sc), r = this.id(rc);
    const key = (s * 2 ** 21 + r) * 16 + b;
    const c = this.cols;
    const row = this.rows.get(key);
    if (row === undefined) {
      this.rows.set(key, c.band.length);
      c.band.push(b), c.s.push(s), c.r.push(r), c.sum.push(snr), c.n.push(1), c.sg.push(sg), c.rg.push(rg), c.first.push(x.rxTime);
      return true;
    }
    if (c.n[row]! >= 65535) return false;
    c.sum[row]! += snr;
    c.n[row]!++;
    if (x.rxTime < c.first[row]!) (c.first[row] = x.rxTime), (c.sg[row] = sg), (c.rg[row] = rg);
    return true;
  }

  /** The table: calls in alphabetical order, rows in order of sender, receiver and band. */
  table(): HourTable {
    const order = this.names.map((_, i) => i).sort((a, b) => (this.names[a]! < this.names[b]! ? -1 : 1));
    const rank = new Uint32Array(order.length);
    order.forEach((old, i) => (rank[old] = i));
    const c = this.cols, n = c.band.length;
    const rows = Array.from({ length: n }, (_, i) => i).sort((a, b) => rank[c.s[a]!]! - rank[c.s[b]!]! || rank[c.r[a]!]! - rank[c.r[b]!]! || c.band[a]! - c.band[b]!);
    const t: HourTable = {
      hour: this.hour,
      mode: this.mode,
      calls: order.map((i) => this.names[i]!),
      band: new Uint8Array(n),
      sender: new Uint32Array(n),
      receiver: new Uint32Array(n),
      snrSum: new Int32Array(n),
      count: new Uint16Array(n),
      senderGrid: new Uint16Array(n),
      receiverGrid: new Uint16Array(n),
    };
    rows.forEach((i, j) => {
      t.band[j] = c.band[i]!;
      t.sender[j] = rank[c.s[i]!]!;
      t.receiver[j] = rank[c.r[i]!]!;
      t.snrSum[j] = c.sum[i]!;
      t.count[j] = c.n[i]!;
      t.senderGrid[j] = c.sg[i]!;
      t.receiverGrid[j] = c.rg[i]!;
    });
    return t;
  }
}

// The stored form of an hour table, little-endian: "OSNP", version 1, mode index, 2 spare
// bytes, hour (u32), rows (u32), bytes of calls (u32); the calls joined by "\n" and padded
// to 4 bytes; then sender u32, receiver u32, snrSum i32, count u16, senderGrid u16,
// receiverGrid u16 and band u8, each for every row.
const MAGIC = 0x504e534f; // "OSNP"
export function encodeHour(t: HourTable): Uint8Array {
  const n = t.band.length;
  const calls = new TextEncoder().encode(t.calls.join("\n"));
  const pad = (calls.length + 3) & ~3;
  const bytes = new Uint8Array(20 + pad + n * 19);
  const v = new DataView(bytes.buffer);
  v.setUint32(0, MAGIC, true);
  v.setUint8(4, 1);
  v.setUint8(5, (MODES as readonly string[]).indexOf(t.mode));
  v.setUint32(8, t.hour, true);
  v.setUint32(12, n, true);
  v.setUint32(16, calls.length, true);
  bytes.set(calls, 20);
  let o = 20 + pad;
  for (const a of [t.sender, t.receiver, t.snrSum, t.count, t.senderGrid, t.receiverGrid, t.band]) {
    bytes.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), o);
    o += a.byteLength;
  }
  return bytes;
}
export function decodeHour(stored: Uint8Array): HourTable {
  const bytes = stored.slice();
  const v = new DataView(bytes.buffer);
  if (v.getUint32(0, true) !== MAGIC || v.getUint8(4) !== 1) throw new Error("not an hour table");
  const mode = MODES[v.getUint8(5)];
  if (!mode) throw new Error("hour table of an unknown mode");
  const n = v.getUint32(12, true), cl = v.getUint32(16, true);
  const text = new TextDecoder().decode(bytes.subarray(20, 20 + cl));
  let o = 20 + ((cl + 3) & ~3);
  const take = <T>(make: (b: ArrayBuffer, o: number, n: number) => T, size: number) => {
    const a = make(bytes.buffer, o, n);
    o += n * size;
    return a;
  };
  const sender = take((b, o, n) => new Uint32Array(b, o, n), 4);
  const receiver = take((b, o, n) => new Uint32Array(b, o, n), 4);
  const snrSum = take((b, o, n) => new Int32Array(b, o, n), 4);
  const count = take((b, o, n) => new Uint16Array(b, o, n), 2);
  const senderGrid = take((b, o, n) => new Uint16Array(b, o, n), 2);
  const receiverGrid = take((b, o, n) => new Uint16Array(b, o, n), 2);
  const band = take((b, o, n) => new Uint8Array(b, o, n), 1);
  const calls = text ? text.split("\n") : [];
  for (let i = 0; i < n; i++) if (sender[i]! >= calls.length || receiver[i]! >= calls.length) throw new Error("hour table row names a call it does not have");
  return { hour: v.getUint32(8, true), mode, calls, band, sender, receiver, snrSum, count, senderGrid, receiverGrid };
}

/** Runs `visit` on each hour table in turn, the same hours every time: the fit calls it once per pass. */
export type Hours = (visit: (t: HourTable) => void) => void;

/** Offsets and pair-hour counts, indexed by station x BANDS.length + band. */
export interface StationModel {
  calls: string[];
  index: Map<string, number>;
  sending: Float32Array;
  hearing: Float32Array;
  sendingN: Uint32Array;
  hearingN: Uint32Array;
}

export interface FitOptions {
  /** Rounds of the alternating fit (the study: 4). */
  iterations?: number;
  /** Pair-hours of 0 dB each offset is shrunk with (the study: 5). */
  shrink?: number;
  /** Pair-hours a path needs in an hour to take part (the study: 10). */
  minCell?: number;
}

const CELLS = NB * 324 * 324;
/** One hour's rows that take part: station-band indexes (-1 where the model has no such station), path, dB. */
export interface Part {
  n: number;
  si: Int32Array;
  ri: Int32Array;
  cell: Int32Array;
  cells: number;
  size: Float64Array;
  y: Float32Array;
  sg: Uint16Array;
  rg: Uint16Array;
}
/** Scratch for grouping an hour's rows by path, reused across hours. */
export class Paths {
  private count = new Int32Array(CELLS);
  private id = new Int32Array(CELLS).fill(-1);

  part(t: HourTable, index: Map<string, number>, minCell: number, grow: boolean): Part {
    const g = new Int32Array(t.calls.length);
    t.calls.forEach((c, i) => {
      let k = index.get(c);
      if (k === undefined && grow) index.set(c, (k = index.size));
      g[i] = k ?? -1;
    });
    const n0 = t.band.length;
    const key = new Int32Array(n0);
    for (let i = 0; i < n0; i++) {
      key[i] = (t.band[i]! * 324 + Math.floor(t.senderGrid[i]! / 100)) * 324 + Math.floor(t.receiverGrid[i]! / 100);
      this.count[key[i]!]!++;
    }
    let n = 0, cells = 0;
    for (let i = 0; i < n0; i++) if (this.count[key[i]!]! >= minCell) n++;
    const p: Part = { n, si: new Int32Array(n), ri: new Int32Array(n), cell: new Int32Array(n), cells: 0, size: new Float64Array(0), y: new Float32Array(n), sg: new Uint16Array(n), rg: new Uint16Array(n) };
    const sizes: number[] = [];
    for (let i = 0, j = 0; i < n0; i++) {
      const k = key[i]!;
      if (this.count[k]! < minCell) continue;
      if (this.id[k] === -1) (this.id[k] = cells++), sizes.push(this.count[k]!);
      const s = g[t.sender[i]!]!, r = g[t.receiver[i]!]!;
      p.si[j] = s < 0 ? -1 : s * NB + t.band[i]!;
      p.ri[j] = r < 0 ? -1 : r * NB + t.band[i]!;
      p.cell[j] = this.id[k]!;
      p.y[j] = Math.fround(t.snrSum[i]! / t.count[i]!);
      p.sg[j] = t.senderGrid[i]!;
      p.rg[j] = t.receiverGrid[i]!;
      j++;
    }
    for (let i = 0; i < n0; i++) (this.count[key[i]!] = 0), (this.id[key[i]!] = -1);
    p.cells = cells;
    p.size = Float64Array.from(sizes);
    return p;
  }
}

/** Each path's mean that hour of report less offsets (offsets of a station the model lacks are 0). */
export function pathMeans(p: Part, S: Float32Array, H: Float32Array, round: boolean) {
  const m = new Float64Array(p.cells);
  for (let i = 0; i < p.n; i++) m[p.cell[i]!]! += p.y[i]! - (p.si[i]! < 0 ? 0 : S[p.si[i]!]!) - (p.ri[i]! < 0 ? 0 : H[p.ri[i]!]!);
  for (let c = 0; c < p.cells; c++) m[c] = round ? Math.fround(m[c]! / p.size[c]!) : m[c]! / p.size[c]!;
  return m;
}

/** Fits the offsets over the hours `hours` visits. Makes 1 + 2 x iterations passes. */
export function fit(hours: Hours, o: FitOptions = {}): StationModel {
  const iterations = o.iterations ?? 4, shrink = o.shrink ?? 5, minCell = o.minCell ?? 10;
  const index = new Map<string, number>(), paths = new Paths();
  let nS = new Uint32Array(1 << 16), nH = new Uint32Array(1 << 16);
  hours((t) => {
    const p = paths.part(t, index, minCell, true);
    if (index.size * NB > nS.length) {
      const size = Math.max(nS.length * 2, index.size * NB);
      const a = new Uint32Array(size), b = new Uint32Array(size);
      a.set(nS), b.set(nH), (nS = a), (nH = b);
    }
    for (let i = 0; i < p.n; i++) nS[p.si[i]!]!++, nH[p.ri[i]!]!++;
  });
  const K = index.size * NB;
  const sendingN = nS.slice(0, K), hearingN = nH.slice(0, K);
  const S = new Float32Array(K), H = new Float32Array(K), before = new Float32Array(K), sum = new Float64Array(K);
  for (let it = 0; it < iterations; it++) {
    hours((t) => {
      const p = paths.part(t, index, minCell, false), m = pathMeans(p, S, H, true);
      for (let i = 0; i < p.n; i++) sum[p.si[i]!]! += p.y[i]! - m[p.cell[i]!]! - H[p.ri[i]!]!;
    });
    before.set(S);
    for (let j = 0; j < K; j++) S[j] = Math.fround(sum[j]! / (sendingN[j]! + shrink));
    sum.fill(0);
    hours((t) => {
      const p = paths.part(t, index, minCell, false), m = pathMeans(p, before, H, true);
      for (let i = 0; i < p.n; i++) sum[p.ri[i]!]! += p.y[i]! - m[p.cell[i]!]! - S[p.si[i]!]!;
    });
    for (let j = 0; j < K; j++) H[j] = Math.fround(sum[j]! / (hearingN[j]! + shrink));
    sum.fill(0);
  }
  return { calls: [...index.keys()], index, sending: S, hearing: H, sendingN, hearingN };
}

/** Summed absolute errors on later hours: with the path-hour mean alone, and with the frozen offsets. */
export interface Judged {
  rows: number;
  senders: number;
  before: number;
  after: number;
}
/**
 * Judges a model on later hours, as the study did: each path's mean that hour is taken from
 * those hours themselves, and only rows whose two stations had `minPairs`+ pair-hours (30)
 * in the fit count.
 */
export function judge(hours: Hours, m: StationModel, o: { minPairs?: number; minCell?: number } = {}): Judged {
  const minPairs = o.minPairs ?? 30, minCell = o.minCell ?? 10, paths = new Paths();
  const seen = new Uint8Array(m.calls.length);
  const out = { rows: 0, senders: 0, before: 0, after: 0 };
  hours((t) => {
    const p = paths.part(t, m.index, minCell, false);
    const plain = new Float64Array(p.cells);
    for (let i = 0; i < p.n; i++) plain[p.cell[i]!]! += p.y[i]!;
    for (let c = 0; c < p.cells; c++) plain[c] = plain[c]! / p.size[c]!;
    const fitted = pathMeans(p, m.sending, m.hearing, false);
    for (let i = 0; i < p.n; i++) {
      const s = p.si[i]!, r = p.ri[i]!;
      if (s < 0 || r < 0 || m.sendingN[s]! < minPairs || m.hearingN[r]! < minPairs) continue;
      const y = p.y[i]!, c = p.cell[i]!;
      out.rows++;
      out.before += Math.abs(y - plain[c]!);
      out.after += Math.abs(y - fitted[c]! - m.sending[s]! - m.hearing[r]!);
      const st = Math.floor(s / NB);
      if (!seen[st]) (seen[st] = 1), out.senders++;
    }
  });
  return out;
}

/** Sums and counts of what is left after the model, per bin. */
export interface Profile {
  sum: Float64Array;
  n: Uint32Array;
}
/**
 * What is left of each report after its path mean and both offsets, summed per sender-band
 * by the 8 sectors of bearing toward the receiver (rows whose two stations have `sectorMin`+
 * pair-hours), and per receiver-band by day and night at the receiver: the sun above 10
 * degrees or below -6 at the middle of the hour (receivers with `dayNightMin`+, 30; a sender
 * the model never saw counts, with an offset of 0, as in the study).
 */
export function profiles(hours: Hours, m: StationModel, o: { sectorMin?: number; dayNightMin?: number; minCell?: number } = {}) {
  const sectorMin = o.sectorMin ?? 0, dayNightMin = o.dayNightMin ?? 30, minCell = o.minCell ?? 10, paths = new Paths();
  const K = m.calls.length * NB;
  const sector: Profile = { sum: new Float64Array(K * 8), n: new Uint32Array(K * 8) };
  const dayNight: Profile = { sum: new Float64Array(K * 2), n: new Uint32Array(K * 2) };
  hours((t) => {
    const p = paths.part(t, m.index, minCell, false), mean = pathMeans(p, m.sending, m.hearing, false);
    const sectors = new Map<number, number>(), sun = new Map<number, number>();
    for (let i = 0; i < p.n; i++) {
      const s = p.si[i]!, r = p.ri[i]!;
      if (r < 0) continue;
      const left = p.y[i]! - mean[p.cell[i]!]! - (s < 0 ? 0 : m.sending[s]!) - m.hearing[r]!;
      if (s >= 0 && m.sendingN[s]! >= sectorMin && m.hearingN[r]! >= sectorMin) {
        const key = p.sg[i]! * 40000 + p.rg[i]!;
        let sec = sectors.get(key);
        if (sec === undefined) sectors.set(key, (sec = Math.floor(bearing(p.sg[i]!, p.rg[i]!) / 45)));
        sector.sum[s * 8 + sec]! += left;
        sector.n[s * 8 + sec]!++;
      }
      if (m.hearingN[r]! >= dayNightMin) {
        let el = sun.get(p.rg[i]!);
        if (el === undefined) sun.set(p.rg[i]!, (el = sunElevation(p.rg[i]!, t.hour + 1800)));
        const k = el > 10 ? 0 : el < -6 ? 1 : -1;
        if (k >= 0) (dayNight.sum[r * 2 + k]! += left), dayNight.n[r * 2 + k]!++;
      }
    }
  });
  return { sector, dayNight };
}

/** The floors of decision 170's daily checks: a part whose check falls below its floor is withheld on every card. */
export const FLOORS = { nextDayCut: 0.1, coverage: [0.75, 0.85] as const, direction: 0.8, dayNight: 0.8, balance: 0.65 };
/** Each pooled check's test of its floor. */
export const PASSES = {
  coverage: (f: number) => f >= FLOORS.coverage[0] && f <= FLOORS.coverage[1],
  direction: (f: number) => f >= FLOORS.direction,
  dayNight: (f: number) => f >= FLOORS.dayNight,
  balance: (f: number) => f >= FLOORS.balance,
};
/** A check's figure (null when nothing could be judged), how many it judged, and whether it passed its floor. */
export interface Check {
  figure: number | null;
  n: number;
  pass: boolean;
}
const check = (figure: number | null, n: number, pass: (f: number) => boolean): Check => ({ figure, n, pass: figure !== null && pass(figure) });
/** Judged items: how many were judged, and how many of them held. */
export interface Tally {
  held: number;
  n: number;
}
const share = (held: number, n: number, pass: (f: number) => boolean): Check & Tally => ({ figure: n ? held / n : null, n, held, pass: n > 0 && pass(held / n) });

/** The judged items each check needs (the owner, 2026-12-13); a thin check pools daily runs. */
export const MIN_JUDGED = { direction: 100, dayNight: 100, coverage: 250, balance: 100 };
/** Daily runs a thin check pools: today's and those before it. */
export const POOL_RUNS = 7;
/**
 * A check with its minimum of judged items applied. Short today, it adds the earlier daily
 * runs' own items (most recent first, up to POOL_RUNS runs in all); still short, it is
 * withheld, "too few to judge". `runs` is how many runs were counted.
 */
export function pooled(today: Tally, earlier: Tally[], min: number, pass: (f: number) => boolean): Check & Tally & { runs: number; why?: string } {
  let { held, n } = today, runs = 1;
  if (n < min) for (const t of earlier.slice(0, POOL_RUNS - 1)) (held += t.held), (n += t.n), runs++;
  const c = share(held, n, pass);
  return n < min ? { ...c, pass: false, runs, why: "too few to judge" } : { ...c, runs };
}

/** The share by which the offsets cut the error of the path-hour mean alone, on the next day; floor 10%. */
export const checkNextDay = (j: Judged): Check => check(j.rows && j.before ? (j.before - j.after) / j.before : null, j.rows, (f) => f >= FLOORS.nextDayCut);

/** A figure per station-band and its pair-hours. */
export interface Figures {
  value: ArrayLike<number>;
  n: ArrayLike<number>;
}
/** The pair-hour classes a ± is measured in: 50-99, 100-199, 200-499, 500+ (in the thinner window). */
export const PM_CLASSES = [50, 100, 200, 500];
const pmClass = (n: number) => {
  let c = -1;
  PM_CLASSES.forEach((min, i) => n >= min && (c = i));
  return c;
};
/** ± per class: the change from one window to the next that 8 in 10 station-bands stayed inside (null for an empty class). */
export function measurePlusMinus(a: Figures, b: Figures): (number | null)[] {
  const by: number[][] = PM_CLASSES.map(() => []);
  for (let k = 0; k < a.value.length; k++) {
    const c = pmClass(Math.min(a.n[k]!, b.n[k]!));
    if (c >= 0) by[c]!.push(Math.abs(b.value[k]! - a.value[k]!));
  }
  return by.map((d) => (d.length ? d.sort((x, y) => x - y)[Math.ceil(0.8 * d.length) - 1]! : null));
}
/** The share of station-bands whose figure stayed inside its ± from one window to the next; floor 75-85%. */
export function checkCoverage(a: Figures, b: Figures, pm: (number | null)[]): Check & Tally {
  let n = 0, inside = 0;
  for (let k = 0; k < a.value.length; k++) {
    const c = pmClass(Math.min(a.n[k]!, b.n[k]!)), w = c >= 0 ? pm[c] : null;
    if (w === null || w === undefined) continue;
    n++;
    if (Math.abs(b.value[k]! - a.value[k]!) <= w) inside++;
  }
  return share(inside, n, PASSES.coverage);
}

/**
 * Direction: of the sender-bands with a named pattern in the fit window (4+ sectors of 20+
 * pair-hours, 6+ dB from best to worst), the share whose best sector still beat the worst
 * on the judged days, both seen 10+ times there; floor 80%.
 */
export function checkDirection(fitted: Profile, judged: Profile): Check & Tally {
  let n = 0, held = 0;
  for (let k = 0; k * 8 < fitted.n.length; k++) {
    let best = -1, worst = -1, count = 0;
    const mean = (s: number) => fitted.sum[k * 8 + s]! / fitted.n[k * 8 + s]!;
    for (let s = 0; s < 8; s++) {
      if (fitted.n[k * 8 + s]! < MINIMUMS.sectorPairs) continue;
      count++;
      if (best < 0 || mean(s) > mean(best)) best = s;
      if (worst < 0 || mean(s) < mean(worst)) worst = s;
    }
    if (count < MINIMUMS.sectors || mean(best) - mean(worst) < MINIMUMS.patternSpread) continue;
    const nb = judged.n[k * 8 + best]!, nw = judged.n[k * 8 + worst]!;
    if (nb < 10 || nw < 10) continue;
    n++;
    if (judged.sum[k * 8 + best]! / nb - judged.sum[k * 8 + worst]! / nw > 0) held++;
  }
  return share(held, n, PASSES.direction);
}

/**
 * Day against night: of the receiver-bands 3+ dB worse by day or by night in the fit window
 * (100+ pair-hours in each, in both windows), the share still worse the same way on the
 * judged days; floor 80%.
 */
export function checkDayNight(fitted: Profile, judged: Profile): Check & Tally {
  let n = 0, held = 0;
  const diff = (p: Profile, k: number) => p.sum[k * 2]! / p.n[k * 2]! - p.sum[k * 2 + 1]! / p.n[k * 2 + 1]!;
  const enough = (p: Profile, k: number) => p.n[k * 2]! >= MINIMUMS.dayNightPairs && p.n[k * 2 + 1]! >= MINIMUMS.dayNightPairs;
  for (let k = 0; k * 2 < fitted.n.length; k++) {
    if (!enough(fitted, k) || !enough(judged, k)) continue;
    const d = diff(fitted, k);
    if (Math.abs(d) < 3) continue;
    n++;
    if (Math.sign(diff(judged, k)) === Math.sign(d)) held++;
  }
  return share(held, n, PASSES.dayNight);
}

/** Decision 170's minimums: below each, the part says "not enough data". */
export const MINIMUMS = { sending: 50, hearing: 50, sectorPairs: 20, sectors: 4, patternSpread: 6, dayNightPairs: 100, hourPairs: 20, hours: 12, hourSwing: 6, reachArea: 5, middleHalfArea: 20, weeks: 2 };
const NOT_ENOUGH = "not enough data";
interface Sum {
  sum: number;
  n: number;
}
export interface CardInput {
  sending: { value: number; n: number };
  hearing: { value: number; n: number };
  /** By the 8 sectors of bearing, from north. */
  sectors: Sum[];
  day: Sum;
  night: Sum;
  /** By UTC hour of day. */
  hours: Sum[];
  /** Stations of the area measured in the same hours. */
  areaStations: number;
  /** The weekly figures so far. */
  weeks: number[];
}
/** One station-band's parts with decision 170's minimums applied: a part below its minimum is null, its reason in `why`. */
export function cardParts(x: CardInput) {
  const why: Record<string, string> = {};
  const gate = <T>(part: string, ok: boolean, value: () => T): T | null => (ok ? value() : ((why[part] = NOT_ENOUGH), null));
  const sending = gate("sending", x.sending.n >= MINIMUMS.sending, () => x.sending.value);
  const hearing = gate("hearing", x.hearing.n >= MINIMUMS.hearing, () => x.hearing.value);
  const balance = gate("balance", sending !== null && hearing !== null, () => sending! - hearing!);
  const means = x.sectors.map((s) => (s.n >= MINIMUMS.sectorPairs ? s.sum / s.n : null));
  const measured = means.filter((v): v is number => v !== null);
  const direction = gate("direction", measured.length >= MINIMUMS.sectors, () => means);
  const pattern = gate("pattern", direction !== null, () => {
    const hi = Math.max(...measured), lo = Math.min(...measured);
    return hi - lo >= MINIMUMS.patternSpread ? { best: means.indexOf(hi), worst: means.indexOf(lo), spread: hi - lo } : ("no clear pattern" as const);
  });
  const dayNight = gate("dayNight", x.day.n >= MINIMUMS.dayNightPairs && x.night.n >= MINIMUMS.dayNightPairs, () => x.day.sum / x.day.n - x.night.sum / x.night.n);
  const hourly = x.hours.map((h) => (h.n >= MINIMUMS.hourPairs ? h.sum / h.n : null));
  const hoursSeen = hourly.filter((v): v is number => v !== null);
  const worstHours = gate("worstHours", hoursSeen.length >= MINIMUMS.hours, () => {
    const lo = Math.min(...hoursSeen), swing = Math.max(...hoursSeen) - lo;
    return swing >= MINIMUMS.hourSwing ? { worst: hourly.indexOf(lo), swing } : null;
  });
  if (worstHours === null && !why.worstHours) why.worstHours = `no swing of ${MINIMUMS.hourSwing} dB`;
  const reach = gate("reach", x.areaStations >= MINIMUMS.reachArea, () => true) ?? false;
  const middleHalf = gate("middleHalf", x.areaStations >= MINIMUMS.middleHalfArea, () => true) ?? false;
  const weekly = gate("weekly", x.weeks.length >= MINIMUMS.weeks, () => true) ?? false;
  return { sending, hearing, balance, direction, pattern, dayNight, worstHours, reach, middleHalf, weekly, why };
}
