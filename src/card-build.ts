// The station report card's assembly (decisions 161 and 170), run by the daily job
// (tools/build-cards.mjs) on train 1's fit (src/station-model.ts). Pure code: no file, no
// network. For each station, mode and band it puts together the card's parts, applies
// decision 170's minimums and the daily checks (a part whose check failed, or had too few to
// judge, is withheld on every card with its reason), compares the station with its area (its
// field's middle station, decision 170 (2)), and lays the cards out in shards. A station
// withheld on request keeps counting in its area's figures (decision 170 (6)).
// The area tables carry no callsign (the open dataset holds only those, decision 170 (7)).
import { EARLY, EARLY_CLASSES, EARLY_SEED, PROVISIONAL_RECEIVERS, SECTORS, SHARDS, TEXT, earlyClass, earlyPm, shardOf, type AtOtherEnd, type BandCard, type EarlyCases, type EarlyFigure, type EarlyKind, type Shard, type StoredStation } from "./card-shape";
import type { FrozenJson } from "./frozen";
import type { ProvisionalDoc } from "./provisional";
import { station } from "./stats";
import { BANDS, MINIMUMS, PASSES, PM_CLASSES, POOL_RUNS, Paths, cardParts, fit, km, pathMeans, profiles, type Check, type Hours, type StationModel, type Tally } from "./station-model";

const NB = BANDS.length;
const r1 = (x: number) => Math.round(x * 10) / 10;
const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** A daily check as the run publishes it. */
export interface CheckResult {
  figure: number | null;
  n: number;
  pass: boolean;
  why?: string;
}
type Coverage = CheckResult & { plusMinus: Record<string, number | null> };
/** The daily checks a card's parts depend on, for one mode. */
export interface CardChecks {
  nextDay: CheckResult;
  coverage: { sending: Coverage; hearing: Coverage; balance: Coverage };
  direction: CheckResult;
  dayNight: CheckResult;
  /** The balance's mutual-pair check (decision 208). */
  balance: CheckResult;
}
const PARTS = ["sending", "hearing", "balance", "direction", "pattern", "dayNight", "worstHours", "reach", "middleHalf", "weekly"] as const;
type Part = (typeof PARTS)[number];
/** Which daily checks must pass for each part to be shown. Reach is counted, not modelled, so no check holds it back. */
export const GATES: Record<Part, string[]> = {
  sending: ["nextDay", "coverage.sending"],
  hearing: ["nextDay", "coverage.hearing"],
  balance: ["nextDay", "coverage.sending", "coverage.hearing", "coverage.balance", "balance"],
  direction: ["direction"],
  pattern: ["direction"],
  dayNight: ["dayNight"],
  worstHours: ["dayNight"],
  reach: [],
  middleHalf: ["nextDay"],
  weekly: ["nextDay"],
};
/** Why a part's checks hold it back, or undefined when they all passed. */
function gateWhy(part: Part, checks: CardChecks | null): string | undefined {
  for (const path of GATES[part]) {
    const c = path.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], checks) as CheckResult | undefined;
    if (!c) return TEXT.unchecked;
    if (!c.pass) return c.why === TEXT.tooFew ? TEXT.tooFew : TEXT.failed;
  }
  return undefined;
}

interface Sum {
  sum: number;
  n: number;
}
/** One station-band's inputs: sending and hearing already in dB against its area's middle station. */
export interface BandInput {
  sending: { value: number; n: number };
  hearing: { value: number; n: number };
  sectors: Sum[];
  day: Sum;
  night: Sum;
  hours: Sum[];
  /** The area's stations with a sending figure. */
  areaStations: number;
  reach: { receivers: number; far: number };
  areaReach: { receivers: number; far: number };
  middleHalf: { sending: [number, number] | null; hearing: [number, number] | null };
  /** This run's end: its point in the weekly series. */
  asOf: number;
  /** Up to 25 earlier runs' figures as their cards showed them, a week apart, oldest first. */
  weekly: { to: number; sending: number | null; hearing: number | null }[];
}

/** The ± for a figure of `n` pair-hours, from the coverage check's measured classes. */
function plusMinus(c: Coverage | undefined, n: number): number | null {
  let k: string | null = null;
  for (const min of PM_CLASSES) if (n >= min) k = `${min}+`;
  return k === null ? null : (c?.plusMinus[k] ?? null);
}

/**
 * One station-band's card: decision 170's minimums, then the daily checks, each withheld part
 * with its reason. The weekly series holds only figures a card showed: this run's point is this
 * card's sending and hearing as shown, earlier points are as their own runs showed them, and a
 * column whose figure this run's checks hold back is held back in every week.
 */
export function bandCard(x: BandInput, checks: CardChecks | null): BandCard {
  const noPm: Record<string, string> = {};
  const figure = (which: "sending" | "hearing") => {
    const { value, n } = x[which];
    if (n < MINIMUMS[which]) return null;
    const pm = plusMinus(checks?.coverage[which], n);
    if (pm === null) return (noPm[which] = TEXT.noPlusMinus), null;
    return gateWhy(which, checks) ? null : { db: r1(value), pm, pairHours: n };
  };
  const sending = figure("sending"), hearing = figure("hearing");
  // The balance's ± is its own, measured as the figures' are, by the fewer of its two figures' pair-hours.
  const balancePm = plusMinus(checks?.coverage.balance, Math.min(x.sending.n, x.hearing.n));
  const column = (k: "sending" | "hearing", v: number | null) => (gateWhy(k, checks) ? null : v);
  const weeks = [...x.weekly, { to: x.asOf, sending: sending?.db ?? null, hearing: hearing?.db ?? null }]
    .map((w) => ({ to: w.to, sending: column("sending", w.sending), hearing: column("hearing", w.hearing) }))
    .filter((w) => w.sending !== null || w.hearing !== null);
  const p = cardParts({ ...x, weeks: weeks.map((w) => w.sending ?? w.hearing!) });
  const why: Record<string, string> = { ...p.why, ...noPm };
  if (p.balance !== null && balancePm === null) why.balance = TEXT.noPlusMinus;
  const last = weeks.at(-1), before = weeks.at(-2);
  const changed = (k: "sending" | "hearing") => last?.[k] != null && before?.[k] != null && Math.abs(last[k]! - before[k]!) >= 3;
  const card: BandCard = {
    sending,
    hearing,
    balance: p.balance === null || balancePm === null ? null : { db: r1(p.balance), pm: balancePm },
    direction: p.direction === null ? null : { db: p.direction.map((v) => (v === null ? null : r1(v))) },
    pattern: p.pattern === null || p.pattern === "no clear pattern" ? p.pattern : { best: SECTORS[p.pattern.best]!, worst: SECTORS[p.pattern.worst]!, spread: r1(p.pattern.spread) },
    dayNight: p.dayNight === null ? null : { db: r1(p.dayNight) },
    worstHours: p.worstHours === null ? null : { worst: p.worstHours.worst, swing: r1(p.worstHours.swing) },
    reach: p.reach ? { ...x.reach, area: x.areaReach } : null,
    middleHalf: p.middleHalf ? { sending: x.middleHalf.sending, hearing: x.middleHalf.hearing } : null,
    weekly: p.weekly ? { weeks, changed: { sending: changed("sending"), hearing: changed("hearing") } } : null,
    why,
  };
  for (const part of PARTS) {
    const held = gateWhy(part, checks);
    if (held) (card[part] = null), (why[part] = held);
  }
  // A balance needs both figures as shown.
  if (card.balance !== null && (card.sending === null || card.hearing === null)) (card.balance = null), (why.balance = why.sending ?? why.hearing!);
  return card;
}

/** A receiver this far away or more counts as far. */
export const FAR_KM = 3000;

/** A set of whole numbers below 2^53, open addressing: a week's sender-receiver pairs outgrow a Set. */
class NumberSet {
  private t = new Float64Array(1 << 12);
  private n = 0;
  add(key: number): boolean {
    if (this.n * 2 >= this.t.length) this.grow();
    return this.put(this.t, key + 1);
  }
  private put(t: Float64Array, v: number): boolean {
    const mask = t.length - 1;
    let h = Math.imul((v >>> 0) ^ Math.imul(Math.floor(v / 4294967296), 0x9e3779b1), 0x85ebca6b);
    h ^= h >>> 13;
    for (let i = (h >>> 0) & mask; ; i = (i + 1) & mask) {
      if (t[i] === v) return false;
      if (t[i] === 0) return (t[i] = v), this.n++, true;
    }
  }
  private grow() {
    const old = this.t;
    this.t = new Float64Array(old.length * 2);
    this.n = 0;
    for (const v of old) if (v !== 0) this.put(this.t, v);
  }
}

/**
 * One pass over the card window for what the fit does not give: each station's field (the one
 * it was seen in most), each receiver-band's leftover by UTC hour of day (receiver-bands with a
 * hearing figure only), and each sender-band's reach: distinct receivers, and those 3,000 km
 * or more away. With `early`, also what an early figure asks of each sender-band with too few
 * pair-hours for a full figure, over the pair-hours its offset rests on.
 */
export function cardPass(hours: Hours, m: StationModel, early = false) {
  const K = m.calls.length * NB;
  const slot = new Int32Array(K).fill(-1);
  let slots = 0;
  for (let k = 0; k < K; k++) if (m.hearingN[k]! >= MINIMUMS.hearing) slot[k] = slots++;
  const hourly = { slot, sum: new Float64Array(slots * 24), n: new Uint32Array(slots * 24) };
  const votes = new Map<number, number>();
  const receivers = new Uint32Array(K), far = new Uint32Array(K), pairs = new NumberSet(), paths = new Paths();
  /** By sender-band: its distinct receivers and their fields, and the summed distance to them, km. */
  const sparse = new Map<number, { receivers: number[]; fields: number[]; km: number }>();
  if (early) for (let k = 0; k < K; k++) if (m.sendingN[k]! >= EARLY.receivers && m.sendingN[k]! < MINIMUMS.sending) sparse.set(k, { receivers: [], fields: [], km: 0 });
  const vote = (st: number, grid: number) => {
    const key = st * 324 + Math.floor(grid / 100);
    votes.set(key, (votes.get(key) ?? 0) + 1);
  };
  hours((t) => {
    const g = t.calls.map((c) => m.index.get(c) ?? -1);
    for (let i = 0; i < t.band.length; i++) {
      const s = g[t.sender[i]!]!, r = g[t.receiver[i]!]!;
      if (s >= 0) vote(s, t.senderGrid[i]!);
      if (r >= 0) vote(r, t.receiverGrid[i]!);
      if (s < 0 || r < 0) continue;
      const sb = s * NB + t.band[i]!;
      if (pairs.add(sb * m.calls.length + r)) {
        receivers[sb]!++;
        if (km(t.senderGrid[i]!, t.receiverGrid[i]!) >= FAR_KM) far[sb]!++;
      }
    }
    const p = paths.part(t, m.index, 10, false), mean = pathMeans(p, m.sending, m.hearing, false);
    const hod = Math.floor((t.hour % 86400) / 3600);
    for (let i = 0; i < p.n; i++) {
      const r = p.ri[i]!, s = p.si[i]!;
      const e = early ? sparse.get(s) : undefined;
      if (e) {
        const f = Math.floor(p.rg[i]! / 100);
        if (!e.receivers.includes(r)) e.receivers.push(r);
        if (!e.fields.includes(f)) e.fields.push(f);
        e.km += km(p.sg[i]!, p.rg[i]!);
      }
      if (r < 0 || slot[r]! < 0) continue;
      const j = slot[r]! * 24 + hod;
      hourly.sum[j]! += p.y[i]! - mean[p.cell[i]!]! - (s < 0 ? 0 : m.sending[s]!) - m.hearing[r]!;
      hourly.n[j]!++;
    }
  });
  const field = new Int16Array(m.calls.length).fill(-1), best = new Uint32Array(m.calls.length);
  for (const [key, n] of votes) {
    const st = Math.floor(key / 324), f = key % 324;
    if (n > best[st]! || (n === best[st]! && f < field[st]!)) (best[st] = n), (field[st] = f);
  }
  return { field, hourly, receivers, far, sparse };
}

const fieldName = (f: number) => String.fromCharCode(65 + Math.floor(f / 18), 65 + (f % 18));
const middleOf = (sorted: number[]) => sorted[Math.floor(sorted.length / 2)]!;
const at = (sorted: number[], q: number) => sorted[Math.round(q * (sorted.length - 1))]!;

/** One area's table: a field on a band, in one mode. No callsign. */
export interface AreaRow {
  mode: string;
  band: string;
  field: string;
  /** Stations with a figure; the middle half against the middle station, dB. */
  sending: { stations: number; low: number | null; high: number | null };
  hearing: { stations: number; low: number | null; high: number | null };
  /** The middle station's reach (stations with a sending figure). */
  reach: { receivers: number | null; far: number | null };
}
interface Area {
  sending: number[];
  hearing: number[];
  receivers: number[];
  far: number[];
}
const range = (v: number[]): [number, number] => [r1(at(v, 0.25) - middleOf(v)), r1(at(v, 0.75) - middleOf(v))];

/** A run's sending and hearing per station-band, in dB against the area's middle station. */
export interface WeekFigures {
  asOf: number;
  /** Every figure over its minimum (null under it), whatever the checks said: the WSPR check's input. */
  figures: Record<string, Record<string, [number | null, number | null]>>;
  /** The figures as the cards showed them (null where held back): the weekly series' history. */
  shown: Record<string, Record<string, [number | null, number | null]>>;
  /** Every early figure of the run, shown or held back (FT8): the run 7 days later judges them. */
  early?: EarlyKept;
}
/** An early figure as it is kept: dB, its printed range, its receivers. */
type KeptFigure = [number, number, number];
/** Kept early figures by station and band: f from the cron (the first day), d from the daily run. */
export type EarlyKept = Record<string, Record<string, { f?: KeptFigure; d?: KeptFigure }>>;
export interface ModeInput {
  mode: string;
  /** The card window's hours, the last 168. */
  hours: Hours;
  /** The fit of those hours, when the caller has it already. */
  model?: StationModel;
  checks: CardChecks | null;
  atOtherEnd: AtOtherEnd | null;
  /** Why there is no at-other-end line, when there is none. */
  atOtherEndWhy?: string;
  /** Earlier runs' figures, a week apart, newest first. */
  history: WeekFigures[];
  /** The cron's figures as the run read them, for the first day's early ones. */
  firstDay?: ProvisionalDoc | null;
  /** The early figures' judged cases of the runs before, newest first. */
  earlyRuns?: EarlyTallies[];
}
/** One class's judged cases of one run; `own` once it has had enough live cases, in this run or before. */
export interface EarlyTally extends EarlyCases {
  own?: true;
}
/** By kind, then class (EARLY_CLASSES). */
export type EarlyTallies = Record<EarlyKind, [EarlyTally, EarlyTally]>;
/** The early check's floors: the mean difference at most, dB, and the share inside the printed range at least. */
export const EARLY_FLOORS = { mean: 2.5, inside: 0.75 } as const;
/** A class's check as it is published: figure (the mean difference, dB), inside and n are live cases only. */
export interface EarlyCheck {
  figure: number | null;
  inside: number | null;
  n: number;
  pass: boolean;
  runs: number;
  why?: string;
  /** The study's cases, only while they and not the live ones decide `pass`. */
  seed?: { figure: number; inside: number; n: number; days: [string, string] };
}
export type EarlyChecks = Record<EarlyKind, Record<(typeof EARLY_CLASSES)[number], EarlyCheck>>;
const KINDS = ["firstDay", "daily"] as const;

/**
 * The early figures of the run 7 days before against this run's full figures (over their minimum,
 * whatever the checks said) of the same station-bands: one with no full figure now is not judged. A
 * daily figure shares no day with it; a first-day one can hold the first reports after midnight,
 * which are of the full figure's first day (FIRST_DAY_UNTIL_S). Figures held back are judged too; a
 * station withheld by now is not.
 */
export function judgeEarly(kept: EarlyKept | undefined, figures: WeekFigures["figures"], withheld: Set<string>): EarlyTallies {
  const none = (): EarlyTally => ({ sum: 0, inside: 0, n: 0 });
  const out: EarlyTallies = { firstDay: [none(), none()], daily: [none(), none()] };
  for (const [call, bands] of Object.entries(kept ?? {})) {
    if (withheld.has(call)) continue;
    for (const [band, { f, d }] of Object.entries(bands)) {
      const full = figures[call]?.[band]?.[0];
      if (full === null || full === undefined) continue;
      for (const [kind, x] of [["firstDay", f], ["daily", d]] as const) {
        if (!x) continue;
        const [db, pm, receivers] = x, t = out[kind][earlyClass(receivers)], off = r1(Math.abs(db - full));
        t.sum = r1(t.sum + off);
        t.n++;
        if (off <= pm) t.inside++;
      }
    }
  }
  return out;
}
/** This run's cases with the runs' before while short of enough: as the other checks pool (POOL_RUNS). */
function poolEarly(today: EarlyTally, earlier: EarlyTally[]) {
  let { sum, inside, n } = today, runs = 1;
  if (n < PROVISIONAL_MIN) for (const t of earlier.slice(0, POOL_RUNS - 1)) (sum += t.sum), (inside += t.inside), (n += t.n), runs++;
  return { sum, inside, n, runs, own: n >= PROVISIONAL_MIN || earlier.some((t) => t.own) };
}
/**
 * One class's check. Its own live cases decide once there have been PROVISIONAL_MIN of them, and
 * from then on: `own` is handed from run to run, so a class that later runs short is too few to
 * judge, not back on the seed. Only when no run file of the days before is left (a week without a
 * run) is `own` lost, and the seed decides again. Until then the seed's cases alone decide, by the
 * same marks. The two are never added together.
 */
export function earlyCheck(today: EarlyTally, earlier: EarlyTally[], seed: EarlyCases): EarlyCheck {
  const live = poolEarly(today, earlier), by = live.own ? live : seed;
  const r2 = (x: number) => Math.round(x * 100) / 100;
  const few = by.n < PROVISIONAL_MIN, pass = !few && by.sum / by.n <= EARLY_FLOORS.mean && by.inside / by.n >= EARLY_FLOORS.inside;
  return {
    figure: live.n ? r2(live.sum / live.n) : null,
    inside: live.n ? r3(live.inside / live.n) : null,
    n: live.n,
    pass,
    runs: live.runs,
    ...(!pass && { why: few ? TEXT.tooFew : TEXT.failed }),
    ...(!live.own && { seed: { figure: r2(seed.sum / seed.n), inside: r3(seed.inside / seed.n), n: seed.n, days: EARLY_SEED.days } }),
  };
}
/**
 * How long after the day's end the cron's figures may have been read and still be the day's own:
 * later they hold too much of the week they are judged by. The run reads them within the hour; its
 * last fallback starts after 05:25Z.
 */
const FIRST_DAY_UNTIL_S = 6 * 3600;
/**
 * The first day's early figures, shown or held back, from the cron's file. None from a file that
 * counted nothing of the day, was read long after it, or was made with this very run's offsets (a
 * day built again): that one holds the next day's newcomers.
 */
function firstDayFigures(doc: ProvisionalDoc | null | undefined, asOf: number): [string, string, KeptFigure][] {
  if (!doc || !(doc.asOf > asOf - 86400) || doc.asOf > asOf + FIRST_DAY_UNTIL_S || !(doc.run! < asOf)) return [];
  const out: [string, string, KeptFigure][] = [];
  for (const [call, st] of Object.entries(doc.stations))
    if (st !== "withheld") for (const [band, e] of Object.entries(st[EARLY.mode] ?? {})) if (e.early && e.db !== null) out.push([call, band, [e.db, e.early.pm, e.receivers]]);
  return out;
}

/**
 * The cards of a run: every station of every mode, in all 4,096 shards (a shard with no
 * station is written too, so a station that drops out is gone), its parts by mode and band in
 * BANDS order. `withheld` names stations removed on request (any form of their call): their
 * card is withheld and holds nothing, and their figures still count in their areas.
 */
export function buildCards(modes: ModeInput[], o: { asOf: number; withheld: Iterable<string> }) {
  const withheld = new Set([...o.withheld].map((c) => station(c)));
  const stations = new Map<string, StoredStation>();
  const figures: Record<string, WeekFigures> = {};
  const frozen: Record<string, FrozenJson> = {};
  const areas: AreaRow[] = [];
  /** The early figures' judged cases of this run and their checks, for the modes that have them. */
  const early: Record<string, { tallies: EarlyTallies; checks: EarlyChecks }> = {};
  for (const mi of modes) {
    const m = mi.model ?? fit(mi.hours);
    const isEarly = mi.mode === EARLY.mode;
    const pass = cardPass(mi.hours, m, isEarly), prof = profiles(mi.hours, m);
    const byArea = new Map<number, Area>();
    const area = (k: number) => byArea.get((k % NB) * 324 + pass.field[Math.floor(k / NB)]!);
    for (let k = 0; k < m.calls.length * NB; k++) {
      const f = pass.field[Math.floor(k / NB)]!;
      if (f < 0 || (!m.sendingN[k] && !m.hearingN[k])) continue;
      const key = (k % NB) * 324 + f;
      let a = byArea.get(key);
      if (!a) byArea.set(key, (a = { sending: [], hearing: [], receivers: [], far: [] }));
      if (m.sendingN[k]! >= MINIMUMS.sending) a.sending.push(m.sending[k]!), a.receivers.push(pass.receivers[k]!), a.far.push(pass.far[k]!);
      if (m.hearingN[k]! >= MINIMUMS.hearing) a.hearing.push(m.hearing[k]!);
    }
    for (const a of byArea.values()) for (const v of [a.sending, a.hearing, a.receivers, a.far]) v.sort((x, y) => x - y);
    // Keys are band x 324 + field, and fields number in alphabetical order: by band, then field.
    for (const [key, a] of [...byArea].sort(([x], [y]) => x - y)) {
      const mid = (v: number[]) => (v.length ? range(v) : [null, null]);
      const [sl, sh] = mid(a.sending), [hl, hh] = mid(a.hearing);
      areas.push({
        mode: mi.mode, band: BANDS[Math.floor(key / 324)]!, field: fieldName(key % 324),
        sending: { stations: a.sending.length, low: sl, high: sh },
        hearing: { stations: a.hearing.length, low: hl, high: hh },
        reach: { receivers: a.receivers.length ? middleOf(a.receivers) : null, far: a.far.length ? middleOf(a.far) : null },
      });
    }

    const week: WeekFigures = { asOf: o.asOf, figures: {}, shown: {} };
    const daily: [string, string, EarlyFigure][] = [];
    const order = m.calls.map((_, i) => i).sort((x, y) => (m.calls[x]! < m.calls[y]! ? -1 : 1));
    for (const i of order) {
      const call = m.calls[i]!;
      const cards: Record<string, BandCard> = {};
      for (let b = 0; b < NB; b++) {
        const k = i * NB + b;
        if (!m.sendingN[k] && !m.hearingN[k]) continue;
        const a = area(k);
        const rel = (v: number, all: number[] | undefined) => (all?.length ? v - middleOf(all) : 0);
        const sending = { value: rel(m.sending[k]!, a?.sending), n: m.sendingN[k]! };
        const hearing = { value: rel(m.hearing[k]!, a?.hearing), n: m.hearingN[k]! };
        const s = sending.n >= MINIMUMS.sending ? r1(sending.value) : null, h = hearing.n >= MINIMUMS.hearing ? r1(hearing.value) : null;
        if (s !== null || h !== null) (week.figures[call] ??= {})[BANDS[b]!] = [s, h];
        const e = pass.sparse.get(k);
        if (e && e.receivers.length >= EARLY.receivers && e.fields.length >= EARLY.fields && (a?.sending.length ?? 0) >= EARLY.areaStations && !withheld.has(call))
          daily.push([call, BANDS[b]!, { db: r1(sending.value), pm: earlyPm("daily", e.receivers.length, BANDS[b]!, e.km / sending.n), pairHours: sending.n, receivers: e.receivers.length }]);
        const past = mi.history.slice(0, 25).reverse().map((w) => ({ to: w.asOf, sending: w.shown?.[call]?.[BANDS[b]!]?.[0] ?? null, hearing: w.shown?.[call]?.[BANDS[b]!]?.[1] ?? null }));
        const slot = pass.hourly.slot[k]!;
        const card = (cards[BANDS[b]!] = bandCard(
          {
            sending,
            hearing,
            sectors: Array.from({ length: 8 }, (_, j) => ({ sum: prof.sector.sum[k * 8 + j]!, n: prof.sector.n[k * 8 + j]! })),
            day: { sum: prof.dayNight.sum[k * 2]!, n: prof.dayNight.n[k * 2]! },
            night: { sum: prof.dayNight.sum[k * 2 + 1]!, n: prof.dayNight.n[k * 2 + 1]! },
            hours: Array.from({ length: 24 }, (_, j) => (slot < 0 ? { sum: 0, n: 0 } : { sum: pass.hourly.sum[slot * 24 + j]!, n: pass.hourly.n[slot * 24 + j]! })),
            areaStations: a?.sending.length ?? 0,
            reach: { receivers: pass.receivers[k]!, far: pass.far[k]! },
            areaReach: { receivers: a?.receivers.length ? middleOf(a.receivers) : 0, far: a?.far.length ? middleOf(a.far) : 0 },
            middleHalf: {
              sending: a && a.sending.length >= MINIMUMS.middleHalfArea ? range(a.sending) : null,
              hearing: a && a.hearing.length >= MINIMUMS.middleHalfArea ? range(a.hearing) : null,
            },
            asOf: o.asOf,
            weekly: past,
          },
          mi.checks,
        ));
        if (card.sending || card.hearing) (week.shown[call] ??= {})[BANDS[b]!] = [card.sending?.db ?? null, card.hearing?.db ?? null];
      }
      // Full or thin by the minimums alone: a failing check holds figures back, it does not make a station thin.
      const st = stations.get(call) ?? { status: "thin" as const, modes: {} };
      if (week.figures[call]) st.status = "full";
      st.modes![mi.mode] = cards;
      stations.set(call, st);
    }
    figures[mi.mode] = week;
    frozen[mi.mode] = freeze(mi, m, byArea, o.asOf, withheld);
    if (!isEarly) continue;
    // Early figures: all are kept for the run 7 days later; a class is shown only while its check passes.
    const kept: EarlyKept = (week.early = {});
    for (const [call, band, x] of daily) ((kept[call] ??= {})[band] ??= {}).d = [x.db, x.pm, x.receivers];
    for (const [call, band, x] of firstDayFigures(mi.firstDay, o.asOf)) if (!withheld.has(call)) ((kept[call] ??= {})[band] ??= {}).f = x;
    const tallies = judgeEarly(mi.history.find((w) => w.asOf === o.asOf - 7 * 86400)?.early, week.figures, withheld);
    const runs = mi.earlyRuns ?? [];
    const check = (kind: EarlyKind, c: 0 | 1) => earlyCheck(tallies[kind][c], runs.map((t) => t[kind][c]), EARLY_SEED[kind][c]);
    const checks = Object.fromEntries(KINDS.map((kind) => [kind, { [EARLY_CLASSES[0]]: check(kind, 0), [EARLY_CLASSES[1]]: check(kind, 1) }])) as EarlyChecks;
    for (const kind of KINDS) for (const c of [0, 1] as const) if (poolEarly(tallies[kind][c], runs.map((t) => t[kind][c])).own) tallies[kind][c].own = true;
    early[mi.mode] = { tallies, checks };
    // The same formula makes the full figures: when the next-day check holds those back, these too.
    const nextDay = frozen[mi.mode]!.held;
    const held = (kind: EarlyKind, c: 0 | 1) => nextDay ?? checks[kind][EARLY_CLASSES[c]].why ?? null;
    for (const [call, band, x] of daily) if (held("daily", earlyClass(x.receivers)) === null) (stations.get(call)!.early ??= {})[band] = x;
    const few = [...byArea].filter(([, a]) => a.sending.length > 0 && a.sending.length < EARLY.areaStations).map(([key]) => key).sort((x, y) => x - y);
    frozen[mi.mode]!.early = { held: [held("firstDay", 0), held("firstDay", 1)], few };
  }

  const shards = new Map<string, Shard>();
  const models = Object.fromEntries(modes.map((mi) => [mi.mode, mi.atOtherEnd ? { atOtherEnd: mi.atOtherEnd } : { atOtherEnd: null, why: mi.atOtherEndWhy ?? TEXT.notMeasured }]));
  for (let i = 0; i < SHARDS; i++) {
    const shard = i.toString(16).padStart(3, "0");
    shards.set(shard, { v: 1, asOf: o.asOf, shard, models, stations: {} });
  }
  const counts = { stations: 0, full: 0, thin: 0, withheld: 0 };
  for (const call of [...stations.keys()].sort()) {
    let st = stations.get(call)!;
    if (withheld.has(call)) st = { status: "withheld" };
    counts.stations++;
    counts[st.status]++;
    shards.get(shardOf(call))!.stations[call] = st;
  }
  return { shards, figures, areas, counts, frozen, early };
}

/**
 * The offsets the 15-minute cron applies to newcomers' spots (src/provisional.ts): every
 * station-band's sending and hearing offsets, each area's middle station, the stations removed
 * on request, and why the next-day check holds sending figures back, if it does.
 */
function freeze(mi: ModeInput, m: StationModel, byArea: Map<number, Area>, asOf: number, withheld: Set<string>): FrozenJson {
  const offsets: number[] = [], middle: number[] = [];
  for (let k = 0; k < m.calls.length * NB; k++) if (m.sendingN[k] || m.hearingN[k]) offsets.push(k, r3(m.sending[k]!), r3(m.hearing[k]!));
  for (const [key, a] of [...byArea].sort(([x], [y]) => x - y)) if (a.sending.length) middle.push(key, r3(middleOf(a.sending)));
  const c = mi.checks?.nextDay;
  const held = !c ? TEXT.unchecked : c.pass ? null : c.why === TEXT.tooFew ? TEXT.tooFew : TEXT.failed;
  return { v: 1, mode: mi.mode, asOf, held, calls: m.calls, offsets, middle, withheld: [...withheld].sort() };
}

/** A provisional check's judged items: the sum of |provisional figure - daily figure|, and how many. */
export interface ErrorTally {
  sum: number;
  n: number;
}
/** The provisional check's floors, the mean difference in dB, at 10-29 and at 30+ receivers (the design's section 4). */
export const PROVISIONAL_FLOORS = [2.5, 2.0] as const;
/** Judged items the provisional check needs, pooling daily runs as the other checks do (decision 174). */
export const PROVISIONAL_MIN = 100;

/**
 * The provisional check's items for one mode (the design's section 4): each provisional figure
 * the cron held when the run read them, against the daily figure (sending, over its minimum) for the
 * same station-band once the day is fitted, by receivers, 10-29 and 30+. Under 30 none is counted,
 * so those are never shown: such a figure is shown only as an early one, with its range, from 15
 * receivers (EARLY). Figures held back are judged too: that is how a held-back figure earns its showing. A file that counted nothing
 * from `since` (the judged day's start, Unix seconds) is not judged: the run before judged it.
 */
export function judgeProvisional(doc: ProvisionalDoc | null, mode: string, figures: WeekFigures["figures"], since: number): [ErrorTally, ErrorTally] {
  const t: [ErrorTally, ErrorTally] = [{ sum: 0, n: 0 }, { sum: 0, n: 0 }];
  if (!doc || !(doc.asOf > since)) return t;
  for (const [call, st] of Object.entries(doc.stations)) {
    if (st === "withheld") continue;
    for (const [band, e] of Object.entries(st[mode] ?? {})) {
      const full = figures[call]?.[band]?.[0];
      if (e.db === null || e.receivers < PROVISIONAL_RECEIVERS[1] || full === null || full === undefined) continue;
      const k = t[1];
      k.sum += Math.abs(e.db - full);
      k.n++;
    }
  }
  return t;
}
/**
 * The provisional check over its items: short today, it adds the earlier daily runs' items (up
 * to POOL_RUNS runs in all); still short, too few to judge. The figure is the mean difference, dB.
 */
export function provisionalCheck(today: ErrorTally, earlier: ErrorTally[], floor: number): { figure: number | null; n: number; pass: boolean; runs: number; why?: string } {
  let { sum, n } = today, runs = 1;
  if (n < PROVISIONAL_MIN) for (const t of earlier.slice(0, POOL_RUNS - 1)) (sum += t.sum), (n += t.n), runs++;
  const figure = n ? Math.round((sum / n) * 100) / 100 : null;
  return n < PROVISIONAL_MIN ? { figure, n, pass: false, runs, why: TEXT.tooFew } : { figure, n, pass: sum / n <= floor, runs };
}

/** Pair-hours a station-band needs for its part in the at-other-end line. */
const LINE_MIN = MINIMUMS.sending;
/** Judged pairs the at-other-end check needs, as the direction check does. */
export const AT_OTHER_END_MIN = 100;
/**
 * Every pair of stations that heard each other in the same hour on a band, as rows for the
 * at-other-end line: the report at the other end (y), the report here (snr), the sending gap
 * and, where both have a hearing figure, the hearing gap; then the two stations' places in the model.
 */
function eachPair(hours: Hours, m: StationModel, visit: (y: number, snr: number, sg: number, hg: number | null, me: number, them: number) => void) {
  hours((t) => {
    const g = t.calls.map((c) => m.index.get(c) ?? -1);
    const rows = new Map<number, number>();
    const n = t.calls.length;
    for (let i = 0; i < t.band.length; i++) rows.set((t.sender[i]! * n + t.receiver[i]!) * 16 + t.band[i]!, t.snrSum[i]! / t.count[i]!);
    for (let i = 0; i < t.band.length; i++) {
      const me = g[t.sender[i]!]!, them = g[t.receiver[i]!]!, b = t.band[i]!;
      if (me < 0 || them < 0) continue;
      const snr = rows.get((t.receiver[i]! * n + t.sender[i]!) * 16 + b);
      if (snr === undefined) continue;
      const a = me * NB + b, o = them * NB + b;
      if (m.sendingN[a]! < LINE_MIN || m.sendingN[o]! < LINE_MIN) continue;
      const both = m.hearingN[a]! >= LINE_MIN && m.hearingN[o]! >= LINE_MIN;
      visit(t.snrSum[i]! / t.count[i]!, snr, m.sending[a]! - m.sending[o]!, both ? m.hearing[o]! - m.hearing[a]! : null, me, them);
    }
  });
}
/** Two balances this far apart or more make a pair the balance check judges. */
export const BALANCE_CLEAR = 3;
/**
 * The balance's mutual-pair check (decision 208): of the pairs of stations that heard each
 * other in the same hour on a band on the judged hours, both with a balance (sending less
 * hearing, 50+ pair-hours each) differing by BALANCE_CLEAR dB or more, the share where the
 * station with the higher balance was heard the better of the two. Each pair counts once an
 * hour. With equal paths both ways the two reports differ by exactly the two balances, so a
 * balance that means nothing holds about half the time; floor 65%. The offsets are the
 * model's own, before the area's middle station is taken off.
 */
export function checkBalance(hours: Hours, m: StationModel): Check & Tally {
  let n = 0, held = 0;
  eachPair(hours, m, (y, snr, sg, hg, me, them) => {
    if (hg === null || me > them) return;
    const expected = sg + hg;
    if (Math.abs(expected) < BALANCE_CLEAR) return;
    n++;
    if (Math.sign(y - snr) === Math.sign(expected)) held++;
  });
  return { figure: n ? held / n : null, n, held, pass: n > 0 && PASSES.balance(held / n) };
}

/** Least squares by the normal equations, solved by elimination. */
function solve(xtx: number[][], xty: number[]): number[] | null {
  const n = xty.length, a = xtx.map((row, i) => [...row, xty[i]!]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r]![c]!) > Math.abs(a[p]![c]!)) p = r;
    if (Math.abs(a[p]![c]!) < 1e-9) return null;
    [a[c], a[p]] = [a[p]!, a[c]!];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = a[r]![c]! / a[c]![c]!;
      for (let k = c; k <= n; k++) a[r]![k]! -= f * a[c]![k]!;
    }
  }
  return a.map((row, i) => row[n]! / row[i]!);
}
/**
 * The at-other-end line (the design's section 3), fitted on the fit window's pairs with the
 * window's own offsets: the full line on pairs where both have a hearing figure, the plain
 * line (without hearing) on every pair. Errors are filled in by judgeAtOtherEnd.
 */
export function fitAtOtherEnd(hours: Hours, m: StationModel): AtOtherEnd | null {
  const full = { xtx: [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]], xty: [0, 0, 0, 0] };
  const plain = { xtx: [[0, 0, 0], [0, 0, 0], [0, 0, 0]], xty: [0, 0, 0] };
  const add = (acc: { xtx: number[][]; xty: number[] }, x: number[], y: number) => {
    for (let i = 0; i < x.length; i++) {
      acc.xty[i]! += x[i]! * y;
      for (let j = 0; j < x.length; j++) acc.xtx[i]![j]! += x[i]! * x[j]!;
    }
  };
  eachPair(hours, m, (y, snr, sg, hg) => {
    add(plain, [1, snr, sg], y);
    if (hg !== null) add(full, [1, snr, sg, hg], y);
  });
  const f = solve(full.xtx, full.xty), p = solve(plain.xtx, plain.xty);
  if (!f || !p) return null;
  const k = (x: number) => Math.round(x * 1000) / 1000;
  return {
    full: { c: k(f[0]!), snr: k(f[1]!), sending: k(f[2]!), hearing: k(f[3]!), error: 0 },
    plain: { c: k(p[0]!), snr: k(p[1]!), sending: k(p[2]!), error: 0 },
  };
}
/**
 * Judges the line on later hours with the same offsets: its mean error against "the same
 * report both ways" (the report here taken as the report there). The check passes when the full line
 * beats it on 100+ pairs. Returns the line with its judged errors.
 */
export function judgeAtOtherEnd(hours: Hours, m: StationModel, line: AtOtherEnd): { line: AtOtherEnd; check: CheckResult & { before: number | null; after: number | null } } {
  let n = 0, before = 0, after = 0, np = 0, plainErr = 0;
  const { full: f, plain: p } = line;
  eachPair(hours, m, (y, snr, sg, hg) => {
    np++;
    plainErr += Math.abs(y - (p.c + p.snr * snr + p.sending * sg));
    if (hg === null) return;
    n++;
    before += Math.abs(y - snr);
    after += Math.abs(y - (f.c + f.snr * snr + f.sending * sg + f.hearing * hg));
  });
  const figure = n && before ? r3((before - after) / before) : null;
  const check = { figure, n, pass: n >= AT_OTHER_END_MIN && after < before, before: n ? r3(before / n) : null, after: n ? r3(after / n) : null, ...(n < AT_OTHER_END_MIN && { why: TEXT.tooFew }) };
  return { line: { full: { ...f, error: n ? r1(after / n) : 0 }, plain: { ...p, error: np ? r1(plainErr / np) : 0 } }, check };
}

/** WSPR bands as wspr.live numbers them (MHz), to the card's bands. */
const WSPR_BANDS: Record<number, string> = { 1: "160m", 3: "80m", 5: "60m", 7: "40m", 10: "30m", 14: "20m", 18: "17m", 21: "15m", 24: "12m", 28: "10m", 50: "6m" };
/** One row of a day's per-receiver WSPR summary: a receiver, a band and the field of the senders it heard. */
export interface WsprRow {
  day: string;
  band: number;
  call: string;
  loc4: string;
  txf: string;
  n: number;
  senders: number;
  snrPerDbm: number;
}
/** The monthly WSPR hearing check's output: no callsign, its own licence (decision 172). */
export interface WsprCheck {
  v: 1;
  licence: "CC BY-NC 4.0";
  source: string;
  mode: "FT8";
  days: [string, string];
  matched: number;
  sameSide: number | null;
  clear: { n: number; sameSide: number | null };
}
const median = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b), h = s.length >> 1;
  return s.length % 2 ? s[h]! : (s[h - 1]! + s[h]!) / 2;
};
/**
 * The WSPR hearing check (the owner's call of 2026-12-13): of the stations with an FT8 hearing
 * figure and a WSPR receiving figure on the same band, the share that both put on the same side
 * of their area's middle, overall and where both are 2+ dB from it. The WSPR figure is the
 * receiver's power-adjusted report less the median of its peers the same day, band, field and
 * sender field (groups of 3+), weighted by senders up to 10, averaged by station-band; it needs
 * 5 such rows. `hearing` is the FT8 figures by "call|band" (50+ pair-hours), dB against the
 * area's middle station. Published on the checks page only, never on a card.
 */
export function wsprHearingCheck(rows: WsprRow[], hearing: Map<string, number>, days: { from: string; to: string }): WsprCheck {
  const groups = new Map<string, WsprRow[]>();
  for (const r of rows) {
    const field = r.loc4.slice(0, 2).toUpperCase();
    if (r.day < days.from || r.day > days.to || !WSPR_BANDS[r.band] || !/^[A-R]{2}$/.test(field)) continue;
    const key = `${r.day}|${r.band}|${field}|${r.txf}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const by = new Map<string, { w: number; sum: number; rows: number }>();
  for (const g of groups.values()) {
    if (g.length < 3) continue;
    const mid = median(g.map((r) => r.snrPerDbm));
    for (const r of g) {
      const key = `${station(r.call)}|${WSPR_BANDS[r.band]}`, w = Math.min(r.senders, 10);
      const e = by.get(key) ?? { w: 0, sum: 0, rows: 0 };
      e.w += w;
      e.sum += (r.snrPerDbm - mid) * w;
      e.rows++;
      by.set(key, e);
    }
  }
  let matched = 0, same = 0, clear = 0, clearSame = 0;
  for (const [key, e] of by) {
    const h = hearing.get(key);
    if (h === undefined || e.rows < 5 || !e.w) continue;
    const w = e.sum / e.w;
    matched++;
    if (Math.sign(h) === Math.sign(w)) same++;
    if (Math.abs(h) >= 2 && Math.abs(w) >= 2) (clear++, Math.sign(h) === Math.sign(w) && clearSame++);
  }
  return {
    v: 1, licence: "CC BY-NC 4.0", source: TEXT.wsprSource, mode: "FT8", days: [days.from, days.to],
    matched, sameSide: matched ? r3(same / matched) : null, clear: { n: clear, sameSide: clear ? r3(clearSame / clear) : null },
  };
}

/** One row of a day's RBN summary: a station, a band, its own prefix and the other end's (RBN's de_pfx, dx_pfx). */
export interface RbnRow {
  day: string;
  band: string;
  call: string;
  pfx: string;
  otherPfx: string;
  /** Spots behind the row. */
  n: number;
  /** Distinct stations at the other end: senders a skimmer heard, or skimmers that heard a sender. */
  others: number;
  /** The median of the row's spots, dB as RBN gives it. */
  dbMed: number;
}
/** One side of the RBN check: shares only, never a dB (skimmers' bandwidths and settings differ). */
export interface RbnSide {
  matched: number;
  sameSide: number | null;
  clear: { n: number; sameSide: number | null };
  /** The share put in the same third by both, of the matched station-bands. */
  tercile: number | null;
}
/** The monthly RBN check's output: no callsign, RBN's credit, no licence claimed (DRAFT). */
export interface RbnCheck {
  v: 1;
  terms: string;
  source: string;
  credit: string;
  mode: "FT8";
  days: [string, string];
  hearing: RbnSide;
  sending: RbnSide;
}
/**
 * A station-band's RBN figure: each row's median less the median of its peers the same day,
 * band, own prefix and other end's prefix (groups of 3+), weighted by the stations at the other
 * end up to 10, averaged; it needs 5 such rows. As the WSPR check, with RBN's prefixes for fields.
 */
function rbnFigures(rows: RbnRow[], days: { from: string; to: string }): Map<string, number> {
  const groups = new Map<string, RbnRow[]>();
  for (const r of rows) {
    if (r.day < days.from || r.day > days.to || !(BANDS as readonly string[]).includes(r.band) || !r.pfx || !r.otherPfx) continue;
    const key = `${r.day}|${r.band}|${r.pfx}|${r.otherPfx}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const by = new Map<string, { w: number; sum: number; rows: number }>();
  for (const g of groups.values()) {
    if (g.length < 3) continue;
    const mid = median(g.map((r) => r.dbMed));
    for (const r of g) {
      const key = `${station(r.call)}|${r.band}`, w = Math.min(r.others, 10);
      const e = by.get(key) ?? { w: 0, sum: 0, rows: 0 };
      e.w += w;
      e.sum += (r.dbMed - mid) * w;
      e.rows++;
      by.set(key, e);
    }
  }
  const out = new Map<string, number>();
  for (const [key, e] of by) if (e.rows >= 5 && e.w) out.set(key, e.sum / e.w);
  return out;
}
/** Thirds by rank, ties in the order given: 0, 1 or 2 for each value. */
function thirds(v: number[]): number[] {
  const t = new Array<number>(v.length);
  v.map((x, i) => [x, i] as const).sort((a, b) => a[0] - b[0]).forEach(([, i], rank) => (t[i] = Math.floor((3 * rank) / v.length)));
  return t;
}
function rbnSide(rbn: Map<string, number>, ft8: Map<string, number>): RbnSide {
  const pairs: [number, number][] = [];
  for (const [key, r] of rbn) {
    const f = ft8.get(key);
    if (f !== undefined) pairs.push([f, r]);
  }
  let same = 0, clear = 0, clearSame = 0;
  for (const [f, r] of pairs) {
    if (Math.sign(f) === Math.sign(r)) same++;
    if (Math.abs(f) >= 2 && Math.abs(r) >= 2) (clear++, Math.sign(f) === Math.sign(r) && clearSame++);
  }
  const n = pairs.length, a = thirds(pairs.map((p) => p[0])), b = thirds(pairs.map((p) => p[1]));
  return {
    matched: n, sameSide: n ? r3(same / n) : null, clear: { n: clear, sameSide: clear ? r3(clearSame / clear) : null },
    tercile: n >= 3 ? r3(a.filter((t, i) => t === b[i]).length / n) : null,
  };
}
/**
 * The RBN station check (DRAFT; made only while the daily run's switch is on): of the stations
 * with an FT8 figure and an RBN figure on the same band, the share both put on the same side of
 * their area's middle, overall and where both are 2+ dB from it, and the share both put in the
 * same third. Hearing is a skimmer's figure against the station's FT8 hearing figure; sending
 * is a spotted station's against its FT8 sending figure. `ft8` holds the figures by "call|band"
 * (over their minimums), dB against the area's middle station. Direction only: no dB is given,
 * since an RBN dB is SNR in the skimmer's own bandwidth. On the public checks page only, never on a card.
 */
export function rbnStationCheck(receivers: RbnRow[], senders: RbnRow[], ft8: { hearing: Map<string, number>; sending: Map<string, number> }, days: { from: string; to: string }): RbnCheck {
  return {
    v: 1, terms: TEXT.rbnTerms, source: TEXT.rbnSource, credit: TEXT.rbnCredit, mode: "FT8", days: [days.from, days.to],
    hearing: rbnSide(rbnFigures(receivers, days), ft8.hearing),
    sending: rbnSide(rbnFigures(senders, days), ft8.sending),
  };
}
