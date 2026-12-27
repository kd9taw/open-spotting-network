// The station report card's provisional figures (decision 170 (4); the design's section 2,
// step 3). A newcomer, a station the last daily run never saw, gets a sending figure once 10+
// receivers have heard it, before its first daily card. The 15-minute cron runs this after the
// bands run has stored bands/now.json, never before it or inside it: it reads again from the
// capture each quarter the bands run now holds complete and this has not counted (an hour of
// them at most, should runs have failed or been missed), and keeps its files in the cards'
// bucket (the CARDS binding) beside the daily run's frozen offsets (src/frozen.ts). The model is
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
// A figure is held back until the daily run has judged provisional figures against its own
// (the design's section 4): "not yet checked" before that, and its result after, by receivers,
// 10-29 and 30+. The figure is kept in the private file all the same, for the daily run to judge.
// An FT8 figure from 15 receivers in 3 areas is also an early figure (src/card-shape.ts, EARLY):
// the same dB with a measured range, shown while the early figures' own check passes.
// Nothing here is served whole: a card reads one station from it (src/cards.ts).
import type { SpotLike } from "./bands";
import { quarterRows, type Capture } from "./bands-now";
import { EARLY, PROVISIONAL_RECEIVERS, TEXT, earlyClass, earlyPm, frozenKey } from "./card-shape";
import { offsetOf, readFrozen, stationOf, type Frozen } from "./frozen";
import { putThrice } from "./r2-retry";
import { station } from "./stats";
import { BANDS, CALL, MODES, gridCode, km, type SpotRow } from "./station-model";

export { frozenText, readFrozen, type FrozenHeader, type FrozenJson } from "./frozen";

/** The figures a card reads: one station at a time, never listed. */
export const PROVISIONAL_KEY = "cards/v1/provisional.json";
/** What the cron carries from one run to the next: each newcomer's sums and the open hours. */
export const STATE_KEY = "cards/v1/provisional-state.json";
/** Receivers a newcomer needs for a figure (decision 170 (4)). */
export const RECEIVERS = PROVISIONAL_RECEIVERS[0];
/** Quarters one run counts at most: an hour, should runs have failed or been missed. */
const CATCH_UP = 4;
/** As the fit: pair-hours of 0 dB each offset is shrunk with, and the reports a path needs in an hour to take part. */
const SHRINK = 5, MIN_CELL = 10;
/** A newcomer not heard for this long is dropped, should the daily run stop. */
const KEEP_S = 8 * 86400;
/**
 * What the state keeps at most, both modes together: newcomers, the receivers their closed
 * pair-hours have counted (each newcomer-band's distinct receivers), and newcomer reports of
 * open hours. Over a limit, the newcomers heard by most receivers are kept whole and the rest
 * dropped (a count in the log), so a kept figure is always the one it would be with no limit,
 * and a dropped newcomer has none. One run holds at most twice the reports and newcomers:
 * reaching that, it drops to the limits at once. On the capture of 11-13 Dec 2026 a day held at
 * most 9,200 newcomers, 700,000 receivers and 70,400 open reports before its daily run.
 */
export const LIMITS = { newcomers: 20_000, receivers: 1_500_000, reports: 150_000 };
export type Limits = typeof LIMITS;
const QUARTER_S = 900, QUARTER_MS = QUARTER_S * 1000;
const BAND_INDEX = new Map<string, number>(BANDS.map((b, i) => [b, i]));

/** The cards' bucket, as much of it as the provisional figures use. */
export interface CardsBucket {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; json<T>(): Promise<T> } | null>;
  put(key: string, value: string): Promise<unknown>;
}
/** The provisional check's result for a figure with r receivers: why it is held back, or null. */
function checkedWhy(f: Frozen, r: number): string | null {
  const c = f.header.provisionalHeld;
  if (!Array.isArray(c) || c.length !== 2) return TEXT.unchecked;
  return c[r >= PROVISIONAL_RECEIVERS[1] ? 1 : 0] ?? null;
}

/** One newcomer-band's closed pair-hours: the sum of their means, how many, and their receivers. */
interface BandAcc {
  sum: number;
  n: number;
  r: number[];
  /** For its early figure: its receivers' fields, as many as one needs. */
  f?: number[];
  /** The summed distance of its reports as they came, whole km, and how many. */
  km?: number;
  k?: number;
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
  /** dB against the area's middle station; null under 10 receivers or with no middle station. */
  db: number | null;
  pairHours: number;
  receivers: number;
  /** Why the figure is not shown: not enough data, or a check that holds it back. */
  why?: string;
  /** The same dB as an early figure: its range, and whether its check lets it be shown. */
  early?: { pm: number; show: boolean };
}
export interface ProvisionalDoc {
  v: 1;
  /** The end of the daily run whose offsets the early figures rest on, Unix seconds; absent without one. */
  run?: number;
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

/** An hour's pair-hours by newcomer and band: each receiver's [sum of what is left, reports, its field], from paths with 10+ reports. */
function pairsOf(h: Hour) {
  const out = new Map<string, Map<string, Map<number, [number, number, number]>>>();
  const R = h.reports;
  for (let i = 0; i + 4 < R.length; i += 5) {
    const c = h.cells.get(R[i + 4] as number);
    if (!c || c[1] < MIN_CELL) continue;
    const call = R[i] as string, band = BANDS[R[i + 1] as number]!, r = R[i + 2] as number;
    let byBand = out.get(call);
    if (!byBand) out.set(call, (byBand = new Map()));
    let byR = byBand.get(band);
    if (!byR) byBand.set(band, (byR = new Map()));
    const p = byR.get(r) ?? (byR.set(r, [0, 0, (R[i + 4] as number) % 324]), byR.get(r)!);
    p[0] += (R[i + 3] as number) - c[0] / c[1];
    p[1]++;
  }
  return out;
}

/**
 * A mode's frozen offsets, with its areas' middle stations and its removals at hand, and each
 * station this run has looked up (its index in the fit, or -1), so each is searched for once.
 */
type Offsets = Frozen & { middle: Map<number, number>; few: Set<number>; withheld: Set<string>; seen: Map<string, number> };
function offsets(f: Frozen): Offsets {
  const middle = new Map<number, number>(), m = f.header.middle;
  for (let i = 0; i + 1 < m.length; i += 2) middle.set(m[i]!, m[i + 1]!);
  return { ...f, middle, few: new Set(f.header.early?.few), withheld: new Set(f.header.withheld.map(station)), seen: new Map() };
}
/** A station's index in the fit, or undefined when the daily run never saw it. */
function find(f: Offsets, s: string): number | undefined {
  let i = f.seen.get(s);
  if (i === undefined) f.seen.set(s, (i = stationOf(f, s)));
  return i < 0 ? undefined : i;
}

/**
 * The provisional figures' part of the 15-minute cron, run after the bands run: counts each
 * quarter up to the one before `at`'s that it has not counted yet, an hour of them at most,
 * from the capture, and stores the state and the figures. Nothing when the daily run has left
 * no frozen offsets.
 */
export async function runProvisional(bucket: CardsBucket, capture: Capture, at: number, limits: Limits = LIMITS): Promise<void> {
  const last = Math.floor(at / QUARTER_MS) * QUARTER_MS - QUARTER_MS;
  const p = await openProvisional(bucket, last, limits);
  if (!p) return;
  for (const end of p.pending(last)) {
    const sink = p.quarter(end)!;
    await quarterRows(capture, end, (_, spots) => sink.add(spots));
    sink.done();
  }
  await p.save();
}

/**
 * This run's provisional figures, or null when the daily run has left no frozen offsets. Each
 * mode's file is read and indexed before the next is fetched, so only one is ever in memory as
 * bytes, and never as text or parsed JSON (src/frozen.ts).
 */
export async function openProvisional(bucket: CardsBucket, now: number, limits: Limits = LIMITS): Promise<Provisional | null> {
  const frozen = new Map<string, Offsets>();
  for (const mode of MODES) {
    const o = await bucket.get(frozenKey(mode));
    if (o) frozen.set(mode, offsets(readFrozen(new Uint8Array(await o.arrayBuffer()))));
  }
  if (!frozen.size) return null;
  const s = await bucket.get(STATE_KEY);
  const state: StateJson = s ? await s.json<StateJson>() : { v: 1, through: 0, closedBefore: 0, modes: {} };
  return new Provisional(bucket, frozen, state, now, limits);
}

export class Provisional {
  private bucket: CardsBucket;
  private frozen: Map<string, Offsets>;
  private state: StateJson;
  private hours = new Map<string, Map<number, Hour>>();
  /** Each call as given: its station, or null when that is no callsign. */
  private names = new Map<string, string | null>();
  private limits: Limits;
  /** What is held now against the limits, the most reports held this run, and newcomers dropped. */
  private held = { newcomers: 0, receivers: 0, reports: 0 };
  private peakReports = 0;
  private dropped = 0;

  constructor(bucket: CardsBucket, frozen: Map<string, Offsets>, state: StateJson, now: number, limits: Limits) {
    this.bucket = bucket;
    this.frozen = frozen;
    this.state = state;
    this.limits = limits;
    for (const [mode, m] of Object.entries(state.modes)) {
      this.hours.set(mode, new Map(Object.entries(m.open).map(([h, o]) => [Number(h), hourIn(o)])));
      const f = frozen.get(mode);
      if (!f) continue;
      // A station the daily run now covers has its card; a removal as of the daily run applies; a long-silent one goes.
      for (const [call, nc] of Object.entries(m.calls))
        if (stationOf(f, call) >= 0 || f.withheld.has(call) !== (nc === "withheld") || (nc !== "withheld" && nc.last < now / 1000 - KEEP_S)) delete m.calls[call];
    }
    this.count();
  }

  /** What the state holds against the limits, from scratch. */
  private count() {
    const held = { newcomers: 0, receivers: 0, reports: 0 };
    for (const m of Object.values(this.state.modes))
      for (const nc of Object.values(m.calls)) {
        if (nc === "withheld") continue;
        held.newcomers++;
        for (const acc of Object.values(nc.b)) held.receivers += acc.r.length;
      }
    for (const byHour of this.hours.values()) for (const h of byHour.values()) held.reports += h.reports.length / 5;
    this.held = held;
    this.peakReports = Math.max(this.peakReports, held.reports);
  }

  /**
   * Back within the limits: newcomers by how much they have been heard (receivers of closed
   * pair-hours, all bands, and reports of open hours), most first, each kept whole if it still
   * fits all three limits and dropped with its open reports if not.
   */
  private prune() {
    const open = new Map<string, number>();
    for (const [mode, byHour] of this.hours)
      for (const h of byHour.values())
        for (let i = 0; i < h.reports.length; i += 5) {
          const k = `${mode} ${h.reports[i] as string}`;
          open.set(k, (open.get(k) ?? 0) + 1);
        }
    const all: { mode: string; call: string; receivers: number; reports: number; rank: number }[] = [];
    for (const [mode, m] of Object.entries(this.state.modes))
      for (const [call, nc] of Object.entries(m.calls)) {
        if (nc === "withheld") continue;
        let receivers = 0;
        for (const acc of Object.values(nc.b)) receivers += acc.r.length;
        const reports = open.get(`${mode} ${call}`) ?? 0;
        all.push({ mode, call, receivers, reports, rank: receivers + reports });
      }
    all.sort((a, b) => b.rank - a.rank || (a.call < b.call ? -1 : a.call > b.call ? 1 : a.mode < b.mode ? -1 : 1));
    const L = this.limits;
    let n = 0, r = 0, o = 0;
    const drop = all.filter((x) => {
      if (n + 1 > L.newcomers || r + x.receivers > L.receivers || o + x.reports > L.reports) return true;
      n++, (r += x.receivers), (o += x.reports);
      return false;
    });
    if (!drop.length) return;
    this.dropped += drop.length;
    for (const x of drop) delete this.state.modes[x.mode]!.calls[x.call];
    for (const [mode, byHour] of this.hours) {
      const calls = this.state.modes[mode]?.calls ?? {};
      for (const h of byHour.values()) {
        const R = h.reports, kept: (string | number)[] = [];
        for (let j = 0; j + 4 < R.length; j += 5) if (typeof calls[R[j] as string] === "object") kept.push(R[j]!, R[j + 1]!, R[j + 2]!, R[j + 3]!, R[j + 4]!);
        h.reports = kept;
      }
    }
    this.count();
  }

  /** Within the limits: dropping the least heard when over one. */
  private within() {
    const L = this.limits, H = this.held;
    if (H.newcomers > L.newcomers || H.receivers > L.receivers || H.reports > L.reports) this.prune();
  }

  /**
   * The quarters, by their end, still to count through `last`: from the one after the last
   * counted, CATCH_UP (4, an hour) at most. That limit is the CPU ceiling: each quarter's pass
   * takes about 2 s on the busiest real quarter measured, so 4 is about 8 s, some 10 s at worst,
   * inside the cron's 30 s limit; older quarters are skipped.
   */
  pending(last: number): number[] {
    const from = Math.max(this.state.through ? this.state.through + QUARTER_MS : last, last - (CATCH_UP - 1) * QUARTER_MS);
    const ends: number[] = [];
    for (let end = from; end <= last; end += QUARTER_MS) ends.push(end);
    return ends;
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

  /** The sink for the quarter ending at `end`: its spots as they are read, then done; undefined when it was counted already. */
  quarter(end: number): { add(spots: SpotLike[]): void; done(): void } | undefined {
    if (end <= this.state.through) return undefined;
    const closed = this.state.closedBefore;
    return {
      add: (spots) => {
        for (const x of spots as Iterable<SpotRow>) this.add(x, closed, end);
      },
      done: () => {
        this.state.through = end;
        this.state.closedBefore = Math.max(closed, Math.floor((end / 1000 - QUARTER_S) / 3600) * 3600);
        this.close();
        this.within();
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
    const si = find(f, s), ri = find(f, r);
    const H = ri === undefined ? 0 : offsetOf(f, ri, b, f.H);
    const cell = (b * 324 + Math.floor(sg / 100)) * 324 + Math.floor(rg / 100);
    const hour = Math.floor(x.rxTime / 3600) * 3600;
    const m = (this.state.modes[x.mode] ??= { calls: {}, open: {} });
    let byHour = this.hours.get(x.mode);
    if (!byHour) this.hours.set(x.mode, (byHour = new Map()));
    let h = byHour.get(hour);
    if (!h) byHour.set(hour, (h = { cells: new Map(), reports: [] }));
    const c = h.cells.get(cell) ?? (h.cells.set(cell, [0, 0]), h.cells.get(cell)!);
    c[0] += snr - (si === undefined ? 0 : offsetOf(f, si, b, f.S)) - H;
    c[1]++;
    if (si !== undefined) return;
    if (f.withheld.has(s)) return void (m.calls[s] = "withheld");
    // One run holds at most twice the limits: there it drops back to them, least heard first.
    if (this.held.reports >= 2 * this.limits.reports || this.held.newcomers >= 2 * this.limits.newcomers) this.prune();
    let nc = m.calls[s];
    if (nc === "withheld") return;
    if (!nc) (m.calls[s] = nc = { f: {}, b: {}, last: hour }), this.held.newcomers++;
    nc.last = Math.max(nc.last, hour);
    const field = Math.floor(sg / 100);
    nc.f[field] = (nc.f[field] ?? 0) + 1;
    if (f.header.early) {
      const acc: BandAcc = (nc.b[x.band] ??= { sum: 0, n: 0, r: [] });
      acc.km = (acc.km ?? 0) + Math.round(km(sg, rg));
      acc.k = (acc.k ?? 0) + 1;
    }
    h.reports.push(s, b, hash(r), snr - H, cell);
    this.peakReports = Math.max(this.peakReports, ++this.held.reports);
  }

  /** Closed hours' pairs become pair-hours: each the mean of what is left of its reports. */
  private close() {
    for (const [mode, byHour] of this.hours)
      for (const [hour, h] of byHour) {
        if (hour + 3600 > this.state.closedBefore) continue;
        const calls = this.state.modes[mode]!.calls, early = this.frozen.get(mode)?.header.early;
        for (const [call, byBand] of pairsOf(h)) {
          const nc = calls[call];
          if (!nc || nc === "withheld") continue;
          for (const [band, byR] of byBand) {
            const acc: BandAcc = (nc.b[band] ??= { sum: 0, n: 0, r: [] });
            for (const [r, [sum, k, field]] of byR) {
              acc.sum += sum / k;
              acc.n++;
              if (!acc.r.includes(r)) acc.r.push(r), this.held.receivers++;
              if (early && (acc.f ??= []).length < EARLY.fields && !acc.f.includes(field)) acc.f.push(field);
            }
          }
        }
        this.held.reports -= h.reports.length / 5;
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
          const r: Set<number> = new Set(acc?.r ?? []), fields: Set<number> = new Set(acc?.f ?? []);
          for (const p of open) for (const [k, [s, w, a]] of p.get(call)?.get(band) ?? []) (sum += s / w), n++, r.add(k), fields.add(a);
          if (!n) continue;
          const area = BANDS.indexOf(band as never) * 324 + field, middle = f.middle.get(area);
          if (r.size < RECEIVERS || middle === undefined) {
            bands[band] = { db: null, pairHours: n, receivers: r.size, why: TEXT.notEnough };
            continue;
          }
          // Kept whether or not it is shown: the daily run judges it (src/card-build.ts, judgeProvisional).
          const why = f.header.held ?? checkedWhy(f, r.size);
          const e = f.header.early, isEarly = e && r.size >= EARLY.receivers && fields.size >= EARLY.fields && !f.few.has(area);
          const early = isEarly && { pm: earlyPm("firstDay", r.size, band, acc?.k ? acc.km! / acc.k : null), show: e.held[earlyClass(r.size)] === null };
          bands[band] = { db: r1(sum / (n + SHRINK) - middle), pairHours: n, receivers: r.size, ...(why && { why }), ...(early && { early }) };
        }
        if (Object.keys(bands).length) ((stations[call] ??= {}) as Record<string, Record<string, ProvisionalEntry>>)[mode] = bands;
      }
    }
    const run = this.frozen.get(EARLY.mode)?.header;
    return { v: 1, ...(run?.early && { run: run.asOf }), asOf: Math.floor(this.state.through / 1000), stations };
  }

  /**
   * Stores the sums and open hours for the next run, and the figures for the cards. The figures
   * are whole without the state: should only that fail, the next run counts these quarters again.
   */
  async save(): Promise<void> {
    if (!this.state.through) return;
    // Counts only: never a callsign.
    if (this.dropped) console.log(JSON.stringify({ msg: "provisional-limit", dropped: this.dropped, ...this.held, peakReports: this.peakReports }));
    for (const [mode, m] of Object.entries(this.state.modes)) m.open = Object.fromEntries([...(this.hours.get(mode) ?? [])].map(([h, o]) => [h, hourOut(o)]));
    const failed = await this.store(STATE_KEY, this.state).then(() => null, (reason: unknown) => ({ reason }));
    await this.store(PROVISIONAL_KEY, this.doc());
    if (failed) throw failed.reason;
  }

  /** A function of its own so the state's text, over 20 MB at most, is let go before the figures are made. */
  private async store(key: string, value: unknown): Promise<void> {
    const text = JSON.stringify(value);
    await putThrice(() => this.bucket.put(key, text));
  }
}
