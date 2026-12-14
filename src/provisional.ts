// The station report card's provisional figures (decision 170 (4); the design's section 2,
// step 3). A newcomer, a station the last daily run never saw, gets a sending figure once 10+
// receivers have heard it, before its first daily card. The 15-minute cron (src/bands-now.ts)
// hands each quarter it stores to this file once, spot by spot as it reads them. The model is
// the daily run's (src/station-model.ts): a report is its path's mean that hour + the
// sender's offset + the receiver's. Here nothing is fitted: the daily run's offsets are frozen,
// each path's mean that hour is taken over the hour's reports less those offsets (a newcomer's
// counting 0, as the model counts a station it lacks), and what is left of a newcomer's reports
// is added up by pair-hour, shrunk as the fit shrinks, and set against its area's middle station.
// Two differences from the daily fit keep the cron small: the path means are taken over
// reports, not pair-hours (PSK Reporter passes a receiver's report of a sender at most once in
// 20 minutes, so a pair-hour holds one to three), and the offsets are not refitted.
// Hearing and every other part wait for the daily card. FT8 and FT4, each from its own frozen
// offsets. A station removed on request, as of the daily run, gets no figure (decision 170 (6)).
// Nothing here is served whole: a card reads one station from it (src/cards.ts).
import type { Bucket, QuarterSink } from "./bands-now";
import { TEXT, frozenKey } from "./card-shape";
import { station } from "./stats";
import { BANDS, CALL, MODES, gridCode, type SpotRow } from "./station-model";

/** The figures a card reads: one station at a time, never listed. */
export const PROVISIONAL_KEY = "cards/v1/provisional.json";
/** What the cron carries from one run to the next: each newcomer's sums and the open hours. */
export const STATE_KEY = "cards/v1/provisional-state.json";
/** Receivers a newcomer needs for a figure (decision 170 (4)). */
export const RECEIVERS = 10;
/** As the fit: pair-hours of 0 dB each offset is shrunk with, and the reports a path needs in an hour to take part. */
const SHRINK = 5, MIN_CELL = 10;
/** A newcomer not heard for this long is dropped, should the daily run stop. */
const KEEP_S = 8 * 86400;
const NB = BANDS.length;
const QUARTER_S = 900;
const BAND_INDEX = new Map<string, number>(BANDS.map((b, i) => [b, i]));

/** The daily run's offsets for one mode (tools/build-cards.mjs writes it with the cards). */
export interface FrozenJson {
  v: 1;
  mode: string;
  /** The daily run's end, Unix seconds. */
  asOf: number;
  /** Why the run's next-day check holds sending figures back, or null when it passed. */
  held: string | null;
  /** Every station of the fit: those have a daily card. */
  calls: string[];
  /** [station-band (index in calls x 11 + band), sending dB, hearing dB, ...] where either was measured. */
  offsets: number[];
  /** [band x 324 + field, the area's middle station's sending dB, ...]. */
  middle: number[];
  /** Stations removed on request. */
  withheld: string[];
}
interface Frozen {
  index: Map<string, number>;
  S: Float32Array;
  H: Float32Array;
  middle: Map<number, number>;
  held: string | null;
  withheld: Set<string>;
}
function unfreeze(j: FrozenJson): Frozen {
  const K = j.calls.length * NB, S = new Float32Array(K), H = new Float32Array(K);
  for (let i = 0; i + 2 < j.offsets.length; i += 3) (S[j.offsets[i]!] = j.offsets[i + 1]!), (H[j.offsets[i]!] = j.offsets[i + 2]!);
  const middle = new Map<number, number>();
  for (let i = 0; i + 1 < j.middle.length; i += 2) middle.set(j.middle[i]!, j.middle[i + 1]!);
  return { index: new Map(j.calls.map((c, i) => [c, i])), S, H, middle, held: j.held, withheld: new Set(j.withheld.map(station)) };
}

/** One newcomer-band's closed pair-hours: the sum of their means, how many, and their receivers. */
interface BandAcc {
  sum: number;
  n: number;
  r: number[];
}
/** A newcomer: its field votes, its bands and the last hour it was heard. */
interface Newcomer {
  f: Record<string, number>;
  b: Record<string, BandAcc>;
  last: number;
}
/**
 * An hour not yet closed: each path's [cell, sum of reports less offsets, reports], and each
 * newcomer report [call, band, receiver, dB less the receiver's offset, cell].
 */
interface OpenHour {
  cells: number[];
  reports: (string | number)[];
}
interface ModeState {
  calls: Record<string, Newcomer | "withheld">;
  open: Record<string, OpenHour>;
}
interface StateJson {
  v: 1;
  /** The last quarter counted, its end in ms. */
  through: number;
  /** Hours before this (Unix seconds) are closed: their late reports are not counted, as the daily run counts none. */
  closedBefore: number;
  modes: Record<string, ModeState>;
}
/** One band of a provisional card. */
export interface ProvisionalEntry {
  db: number | null;
  pairHours: number;
  receivers: number;
  why?: string;
}
export interface ProvisionalDoc {
  v: 1;
  /** The end of the last quarter counted, Unix seconds. */
  asOf: number;
  stations: Record<string, "withheld" | Record<string, Record<string, ProvisionalEntry>>>;
}

/** FNV-1a: a receiver is kept as a number. */
function hash(s: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}
const r1 = (x: number) => Math.round(x * 10) / 10;

/** An open hour in memory: path sums by cell, and the newcomers' reports. */
interface Hour {
  cells: Map<number, [number, number]>;
  reports: (string | number)[];
}
const hourIn = (o: OpenHour): Hour => {
  const cells = new Map<number, [number, number]>();
  for (let i = 0; i + 2 < o.cells.length; i += 3) cells.set(o.cells[i]!, [o.cells[i + 1]!, o.cells[i + 2]!]);
  return { cells, reports: o.reports };
};
const hourOut = (h: Hour): OpenHour => ({ cells: [...h.cells].flatMap(([c, [s, n]]) => [c, s, n]), reports: h.reports });

/** An hour's pair-hours by newcomer and band: each receiver's [sum of what is left, reports], from paths with 10+ reports. */
function pairsOf(h: Hour) {
  const out = new Map<string, Map<string, Map<number, [number, number]>>>();
  const R = h.reports;
  for (let i = 0; i + 4 < R.length; i += 5) {
    const c = h.cells.get(R[i + 4] as number);
    if (!c || c[1] < MIN_CELL) continue;
    const call = R[i] as string, band = BANDS[R[i + 1] as number]!, r = R[i + 2] as number;
    let byBand = out.get(call);
    if (!byBand) out.set(call, (byBand = new Map()));
    let byR = byBand.get(band);
    if (!byR) byBand.set(band, (byR = new Map()));
    const p = byR.get(r) ?? (byR.set(r, [0, 0]), byR.get(r)!);
    p[0] += (R[i + 3] as number) - c[0] / c[1];
    p[1]++;
  }
  return out;
}

/**
 * This run's provisional figures, or null when the daily run has left no frozen offsets.
 * A failure inside a quarter is kept, never thrown into the bands run; `save` then throws it.
 */
export async function openProvisional(bucket: Bucket, now: number): Promise<Provisional | null> {
  const frozen = new Map<string, Frozen>();
  for (const mode of MODES) {
    const o = await bucket.get(frozenKey(mode));
    if (o) frozen.set(mode, unfreeze(await o.json<FrozenJson>()));
  }
  if (!frozen.size) return null;
  const s = await bucket.get(STATE_KEY);
  const state: StateJson = s ? await s.json<StateJson>() : { v: 1, through: 0, closedBefore: 0, modes: {} };
  return new Provisional(bucket, frozen, state, now);
}

export class Provisional {
  private bucket: Bucket;
  private frozen: Map<string, Frozen>;
  private state: StateJson;
  private hours = new Map<string, Map<number, Hour>>();
  /** Each call as given: its station, or null when that is no callsign. */
  private names = new Map<string, string | null>();
  private failed: unknown;

  constructor(bucket: Bucket, frozen: Map<string, Frozen>, state: StateJson, now: number) {
    this.bucket = bucket;
    this.frozen = frozen;
    this.state = state;
    for (const [mode, m] of Object.entries(state.modes)) {
      this.hours.set(mode, new Map(Object.entries(m.open).map(([h, o]) => [Number(h), hourIn(o)])));
      const f = frozen.get(mode);
      if (!f) continue;
      // A station the daily run now covers has its card; a removal as of the daily run applies; a long-silent one goes.
      for (const [call, nc] of Object.entries(m.calls))
        if (f.index.has(call) || f.withheld.has(call) !== (nc === "withheld") || (nc !== "withheld" && nc.last < now / 1000 - KEEP_S)) delete m.calls[call];
    }
  }

  private name(call: unknown): string | null {
    if (typeof call !== "string" || !call) return null;
    let n = this.names.get(call);
    if (n === undefined) {
      const s = station(call);
      this.names.set(call, (n = CALL.test(s) ? s : null));
    }
    return n;
  }

  /** The sink for a quarter the bands run stores, or undefined when it was counted already. */
  quarter(end: number): QuarterSink | undefined {
    if (end <= this.state.through) return undefined;
    const closed = this.state.closedBefore;
    return {
      add: (spots) => {
        if (this.failed) return;
        try {
          for (const x of spots as Iterable<SpotRow>) this.add(x, closed, end);
        } catch (e) {
          this.failed = e;
        }
      },
      done: () => {
        if (this.failed) return;
        try {
          this.state.through = end;
          this.state.closedBefore = Math.max(closed, Math.floor((end / 1000 - QUARTER_S) / 3600) * 3600);
          this.close();
        } catch (e) {
          this.failed = e;
        }
      },
    };
  }

  /** One spot, by the hour tables' rules (src/station-model.ts, HourBuilder): its path's sum, and a newcomer's report. */
  private add(x: SpotRow, closed: number, end: number) {
    const f = this.frozen.get(x.mode);
    if (!f || typeof x.rxTime !== "number" || x.rxTime < closed || x.rxTime * 1000 >= end + QUARTER_S * 1000) return;
    const b = BAND_INDEX.get(x.band), snr = x.snrDb;
    if (b === undefined || typeof snr !== "number" || !Number.isInteger(snr) || Math.abs(snr) > 60) return;
    const sg = gridCode(x.senderGrid ?? ""), rg = gridCode(x.receiverGrid ?? "");
    if (sg === undefined || rg === undefined) return;
    const s = this.name(x.senderCall), r = this.name(x.receiverCall);
    if (s === null || r === null) return;
    const si = f.index.get(s), ri = f.index.get(r);
    const H = ri === undefined ? 0 : f.H[ri * NB + b]!;
    const cell = (b * 324 + Math.floor(sg / 100)) * 324 + Math.floor(rg / 100);
    const hour = Math.floor(x.rxTime / 3600) * 3600;
    const m = (this.state.modes[x.mode] ??= { calls: {}, open: {} });
    let byHour = this.hours.get(x.mode);
    if (!byHour) this.hours.set(x.mode, (byHour = new Map()));
    let h = byHour.get(hour);
    if (!h) byHour.set(hour, (h = { cells: new Map(), reports: [] }));
    const c = h.cells.get(cell) ?? (h.cells.set(cell, [0, 0]), h.cells.get(cell)!);
    c[0] += snr - (si === undefined ? 0 : f.S[si * NB + b]!) - H;
    c[1]++;
    if (si !== undefined) return;
    if (f.withheld.has(s)) return void (m.calls[s] = "withheld");
    let nc = m.calls[s];
    if (nc === "withheld") return;
    if (!nc) m.calls[s] = nc = { f: {}, b: {}, last: hour };
    nc.last = Math.max(nc.last, hour);
    const field = Math.floor(sg / 100);
    nc.f[field] = (nc.f[field] ?? 0) + 1;
    h.reports.push(s, b, hash(r), snr - H, cell);
  }

  /** Closed hours' pairs become pair-hours: each the mean of what is left of its reports. */
  private close() {
    for (const [mode, byHour] of this.hours)
      for (const [hour, h] of byHour) {
        if (hour + 3600 > this.state.closedBefore) continue;
        const calls = this.state.modes[mode]!.calls;
        for (const [call, byBand] of pairsOf(h)) {
          const nc = calls[call];
          if (!nc || nc === "withheld") continue;
          for (const [band, byR] of byBand) {
            const acc = (nc.b[band] ??= { sum: 0, n: 0, r: [] });
            for (const [r, [sum, k]] of byR) {
              acc.sum += sum / k;
              acc.n++;
              if (!acc.r.includes(r)) acc.r.push(r);
            }
          }
        }
        byHour.delete(hour);
      }
  }

  /** Each newcomer's figures: closed pair-hours and those of open hours so far. */
  doc(): ProvisionalDoc {
    const stations: ProvisionalDoc["stations"] = {};
    for (const [mode, m] of Object.entries(this.state.modes)) {
      const f = this.frozen.get(mode);
      if (!f) continue;
      const open = [...(this.hours.get(mode)?.values() ?? [])].map(pairsOf);
      for (const call of Object.keys(m.calls).sort()) {
        const nc = m.calls[call]!;
        if (nc === "withheld") {
          stations[call] = "withheld";
          continue;
        }
        if (stations[call] === "withheld") continue;
        let field = -1, best = 0;
        for (const [k, v] of Object.entries(nc.f)) if (v > best || (v === best && Number(k) < field)) (best = v), (field = Number(k));
        const bands: Record<string, ProvisionalEntry> = {};
        for (const band of BANDS) {
          const acc: BandAcc | undefined = nc.b[band];
          let sum = acc?.sum ?? 0, n = acc?.n ?? 0;
          const r: Set<number> = new Set(acc?.r ?? []);
          for (const p of open) for (const [k, [s, w]] of p.get(call)?.get(band) ?? []) (sum += s / w), n++, r.add(k);
          if (!n) continue;
          const middle = f.middle.get(BANDS.indexOf(band as never) * 324 + field);
          const why = r.size < RECEIVERS || middle === undefined ? TEXT.notEnough : f.held;
          bands[band] = why ? { db: null, pairHours: n, receivers: r.size, why } : { db: r1(sum / (n + SHRINK) - middle!), pairHours: n, receivers: r.size };
        }
        if (Object.keys(bands).length) ((stations[call] ??= {}) as Record<string, Record<string, ProvisionalEntry>>)[mode] = bands;
      }
    }
    return { v: 1, asOf: Math.floor(this.state.through / 1000), stations };
  }

  /** Stores the sums and open hours for the next run, and the figures for the cards. */
  async save(): Promise<void> {
    if (this.failed) throw this.failed;
    if (!this.state.through) return;
    for (const [mode, m] of Object.entries(this.state.modes)) m.open = Object.fromEntries([...(this.hours.get(mode) ?? [])].map(([h, o]) => [h, hourOut(o)]));
    await this.bucket.put(STATE_KEY, JSON.stringify(this.state));
    await this.bucket.put(PROVISIONAL_KEY, JSON.stringify(this.doc()));
  }
}
