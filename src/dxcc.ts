// DXCC entities heard from a Maidenhead field, and the chance each is heard there in the next
// hour. Built from capture rows only, once an hour on the clock hour. An entity is the ADIF
// country number PSK Reporter's feed gives the sender; nothing here looks anything up from a
// callsign. Stations are counted under a 32-bit hash (decision 124's station rule, as
// src/bands.ts counts them); only counts by area and entity leave a quarter's tally, and only
// heard-or-not, chances and day counts leave this file for the reply.
//
// The same code serves the Worker's cron (src/dxcc-next.ts) and the fitting tools that
// replay the capture (tools/dxcc/), so the inputs the trees were fitted on are the ones the
// server computes.

import { DAY_MS, HOUR_MS, NOW_BANDS, fieldIndex, isMeasure, stationId, type Tree } from "./bands";

/** What is counted: FT8 and FT4 together, as the study measured (the owner's answer of 15 Dec). */
export const DXCC_MODES = ["FT8", "FT4"];
/**
 * The owner's answer of 15 Dec: names shipped as factual data; this credit kept as a note only.
 * The entity names in src/dxcc-entities.json are the ADIF 3.1.8 DXCC_Entity_Code enumeration,
 * from https://adif.org.uk/318/resources, read 2026-12-15 (tools/dxcc/entities.mjs). The
 * credit is sent in no reply; it is quoted in the DXCC reply schema's description.
 */
export const NAMES_CREDIT =
  "DXCC entity codes and names from the ADIF Specification 3.1.8 (adif.org), DXCC Entity Code Enumeration. DXCC is a programme of the American Radio Relay League (ARRL); the DXCC List is ARRL's.";
/** A band of an entity is listed when heard, or when its chance next hour is at least this. */
export const NEXT_FLOOR = 0.05;
/** A cell is known, and gets figures, when heard in the field in the hours ending in the last 168. */
export const KNOWN_HOURS = 168;
/** Earlier days the days-heard shares read (`share`, `nbshare`, `fashare`), as fitted. */
export const SHARE_DAYS = 7;
/** Earlier days `usual` and `days` read. */
export const USUAL_DAYS = 28;
/** `ga24` and `gb24` need at least this many of the last 24 hours measured. */
export const MIN_24 = 18;
/** Counts are capped here, as in the study. */
const CAP = 65535;

/** The inputs, in the trees' order: the study's V3 (F3 in its model.py). */
export const INPUTS = [
  "n1", "n2", "n3", "yd", "ydp", "ydn", "g1", "gyd", "ga1", "gayd", "r1", "band", "hod", "share", "nd", "tr", "gtr",
  "nb1", "nbyd", "nbshare", "fa1", "fashare",
  "ga24", "gb24",
] as const;

const BAND_INDEX = new Map<string, number>(NOW_BANDS.map((b, i) => [b, i]));
const FIELD = /^[A-R]{2}/i;

/** One receiver field, band and sender entity: (field * 16 + band) * 1024 + entity. */
export const keyOf = (field: number, band: number, entity: number) => (field * 16 + band) * 1024 + entity;
export const keyParts = (k: number) => ({ field: Math.floor(k / 16384), band: Math.floor(k / 1024) % 16, entity: k % 1024 });

/** The fields around one: longitude wraps, latitude stops at the poles. */
export function neighbours(f: number): number[] {
  const lon = Math.floor(f / 18), lat = f % 18;
  const out: number[] = [];
  for (const dl of [-1, 0, 1]) {
    for (const da of [-1, 0, 1]) {
      if ((dl === 0 && da === 0) || lat + da < 0 || lat + da > 17) continue;
      out.push(((lon + dl + 18) % 18) * 18 + lat + da);
    }
  }
  return out;
}

/** What GET /v0/dxcc/heard covers: the feed passes on one receiver's report of one station about once in 20 minutes, so a shorter window would miss stations still heard. */
export const HEARD_WINDOW_S = 25 * 60;
/** One entity on one band in a receiver field: when last heard (Unix seconds), and whether by more than one station. */
export interface EntityHeard {
  band: string;
  entity: number;
  last: number;
  several: boolean;
}
/**
 * Every field's entities heard in the last 25 minutes (src/dxcc-heard.ts), with the second the
 * reports run to and the second the record is whole from; or why there are none.
 */
export type HeardTally =
  | { state: "ready"; asOf: number; since: number; fields: Map<number, EntityHeard[]> }
  | { state: "cold" | "stale"; asOf: number | null };

export interface DxSpot {
  band: string;
  mode: string;
  senderCall: string;
  receiverCall: string;
  receiverGrid: string;
  senderDxcc: number;
}

/** One quarter hour's capture rows, [end - 15 min, end): stations by key, as hashes. */
export interface DxQuarter {
  end: number;
  /** When each row was stored, ms. */
  rows: number[];
  /** Each row's spots as the bridge counts them; null once a row came without a count. */
  spots: number[] | null;
  /** Senders by key (field, band, entity). */
  s: Map<number, Set<number>>;
  /** Receivers by field * 16 + band. */
  r: Map<number, Set<number>>;
}
export const newDxQuarter = (end: number): DxQuarter => ({ end, rows: [], spots: [], s: new Map(), r: new Map() });
const put = (m: Map<number, Set<number>>, k: number, v: number) => {
  const s = m.get(k);
  if (s) s.add(v);
  else m.set(k, new Set([v]));
};

/**
 * Adds one capture row's spots, `n` of them in all as the bridge counts them. Counted: FT8 or
 * FT4, on the 11 bands, a receiver locator, a sender entity 1 to 1023 and both callsigns. A spot
 * either of whose stations is on the removals list (`withheld`, station hashes) is not counted at all.
 */
export function addDxRow(q: DxQuarter, at: number, spots: Iterable<DxSpot>, withheld: ReadonlySet<number>, n?: number): void {
  q.rows.push(at);
  if (n === undefined) q.spots = null;
  else q.spots?.push(n);
  for (const x of spots) {
    if (x.mode !== "FT8" && x.mode !== "FT4") continue;
    const band = BAND_INDEX.get(x.band);
    if (band === undefined) continue;
    const e = x.senderDxcc;
    if (!Number.isInteger(e) || e < 1 || e > 1023) continue;
    if (typeof x.senderCall !== "string" || !x.senderCall || typeof x.receiverCall !== "string" || !x.receiverCall) continue;
    if (typeof x.receiverGrid !== "string" || !FIELD.test(x.receiverGrid)) continue;
    const s = stationId(x.senderCall), r = stationId(x.receiverCall);
    if (withheld.has(s) || withheld.has(r)) continue;
    const f = fieldIndex(x.receiverGrid.slice(0, 2).toUpperCase());
    put(q.s, keyOf(f, band, e), s);
    put(q.r, f * 16 + band, r);
  }
}

export interface DxQuarterJson {
  end: number;
  rows: number[];
  /** Each row's spots, as `rows`; absent when a row came without a count, and in quarters stored before 2026-12-20. */
  spots?: number[];
  /** [key, count, hash x count] repeated, senders then receivers. */
  s: number[];
  r: number[];
}
const flatSets = (m: Map<number, Set<number>>) => {
  const out: number[] = [];
  for (const [k, s] of m) out.push(k, s.size, ...s);
  return out;
};
export const dxQuarterToJson = (q: DxQuarter): DxQuarterJson => ({ end: q.end, rows: q.rows, ...(q.spots && { spots: q.spots }), s: flatSets(q.s), r: flatSets(q.r) });

/** One hour's counts: distinct stations, never a station. */
export interface Hour {
  end: number;
  measured: boolean;
  /** Distinct senders by key (field, band, entity). */
  n: Map<number, number>;
  /** Distinct receivers by field * 16 + band. */
  r: Map<number, number>;
  /** Distinct senders by band * 1024 + entity, over all fields. */
  g: Map<number, number>;
  /** Distinct senders by entity, over all fields and bands. */
  ga: Map<number, number>;
  /** Distinct senders by field * 1024 + entity, over all bands. */
  fa: Map<number, number>;
}

/**
 * Makes one hour from its four quarters, one at a time: `add` each (stored JSON), then
 * `done`. The hour is a measure by the rule bands/now uses (isMeasure): all four there, no gap
 * between capture rows over MAX_GAP_MS, no nearly silent stretch. Senders on the removals
 * list are dropped here too; a quarter does not keep which receiver heard a sender, so when
 * the list gains a station the cron drops its quarters and tallies them again (src/dxcc-next.ts).
 */
export function hourMaker(end: number, withheld: ReadonlySet<number>) {
  const s = new Map<number, Set<number>>(), r = new Map<number, Set<number>>();
  const rows: { end: number; rows: number[]; spots?: number[] }[] = [];
  const merge = (into: Map<number, Set<number>>, flat: number[]) => {
    for (let i = 0; i + 1 < flat.length; ) {
      const k = flat[i]!, c = flat[i + 1]!;
      for (let j = i + 2; j < i + 2 + c; j++) if (!withheld.has(flat[j]!)) put(into, k, flat[j]!);
      i += 2 + c;
    }
  };
  return {
    add(q: DxQuarterJson) {
      if (q.end <= end - HOUR_MS || q.end > end) return;
      rows.push({ end: q.end, rows: q.rows, ...(q.spots && { spots: q.spots }) });
      merge(s, q.s);
      merge(r, q.r);
    },
    done(): Hour {
      const h: Hour = { end, measured: false, n: new Map(), r: new Map(), g: new Map(), ga: new Map(), fa: new Map() };
      if (!isMeasure(end, rows)) return h;
      h.measured = true;
      const g = new Map<number, Set<number>>(), ga = new Map<number, Set<number>>(), fa = new Map<number, Set<number>>();
      for (const [k, set] of s) {
        if (!set.size) continue;
        const { field, band, entity } = keyParts(k);
        h.n.set(k, Math.min(set.size, CAP));
        for (const id of set) {
          put(g, band * 1024 + entity, id);
          put(ga, entity, id);
          put(fa, field * 1024 + entity, id);
        }
      }
      for (const [k, set] of r) if (set.size) h.r.set(k, Math.min(set.size, CAP));
      for (const [m, into] of [[g, h.g], [ga, h.ga], [fa, h.fa]] as const) for (const [k, set] of m) into.set(k, Math.min(set.size, CAP));
      return h;
    },
  };
}

export interface HourJson {
  v: 1;
  end: number;
  measured: boolean;
  /** [key, count] repeated. No station hash. */
  n: number[];
  r: number[];
  g: number[];
  ga: number[];
  fa: number[];
}
const flatCounts = (m: Map<number, number>) => [...m].flat();
const counts = (a: number[] | undefined) => {
  const m = new Map<number, number>();
  for (let i = 0; a && i + 1 < a.length; i += 2) m.set(a[i]!, a[i + 1]!);
  return m;
};
export const hourToJson = (h: Hour): HourJson => ({ v: 1, end: h.end, measured: h.measured, n: flatCounts(h.n), r: flatCounts(h.r), g: flatCounts(h.g), ga: flatCounts(h.ga), fa: flatCounts(h.fa) });
export const hourFromJson = (j: HourJson): Hour => ({ end: j.end, measured: j.measured, n: counts(j.n), r: counts(j.r), g: counts(j.g), ga: counts(j.ga), fa: counts(j.fa) });

/** Known cells: the last hour (hour index, ms / HOUR_MS) each key was heard. */
export function updateKnown(known: Map<number, number>, h: Hour): void {
  const at = h.end / HOUR_MS;
  for (const [k, c] of h.n) if (c > 0 && (known.get(k) ?? -Infinity) < at) known.set(k, at);
}
/** The keys heard in the hours ending in the KNOWN_HOURS up to `end`, sorted; older ones are dropped from `known`. */
export function knownKeys(known: Map<number, number>, end: number): number[] {
  const from = end / HOUR_MS - (KNOWN_HOURS - 1);
  const out: number[] = [];
  for (const [k, at] of known) {
    if (at < from) known.delete(k);
    else if (at <= end / HOUR_MS) out.push(k);
  }
  return out.sort((a, b) => a - b);
}

/** The hours (their ends) whose hours must be held and a measure for a chance, beside MIN_24 of the last 24. */
export const requiredHours = (end: number) => [end, end - HOUR_MS, end - 2 * HOUR_MS, end - 22 * HOUR_MS, end - 23 * HOUR_MS, end - 24 * HOUR_MS];
/**
 * Every hour the inputs for the hour after `end` read, in the order a cold start builds them:
 * the required ones first, the rest of the last day, then the earlier days' shares, the
 * oldest first, as it is the first to leave the capture.
 */
export function inputHours(end: number): number[] {
  const out = requiredHours(end);
  for (let k = 3; k <= 21; k++) out.push(end - k * HOUR_MS);
  for (let k = SHARE_DAYS; k >= 2; k--) out.push(end + HOUR_MS - k * DAY_MS);
  return out;
}
/** The hours `usual` and `days` read: the hour ending at this time on each earlier day. */
export const usualHours = (end: number) => Array.from({ length: USUAL_DAYS }, (_, i) => end - (i + 1) * DAY_MS);

/** Every cell's figures for the hour after `end`. */
export interface Table {
  end: number;
  /** The hour ending at `end` is a measure. */
  measured: boolean;
  /** Every hour the inputs read is held and a measure: a chance can be given. */
  held: boolean;
  /** As held, but for one or more of yesterday's three: the inputs read none of them, for the reduced trees. */
  reduced: boolean;
  keys: number[];
  /** Per cell: heard in the hour ending at `end` (meaningful only when measured). */
  heard: Uint8Array;
  /** Per cell: on how many of `days` earlier days it was heard in the hour ending at this time. */
  usual: Uint8Array;
  days: number;
  /** The cells (indexes into keys) with inputs: those in the fields asked for, when measured and held or reduced. */
  rows: Int32Array;
  /** rows.length x INPUTS.length. */
  X: Float64Array;
}

/**
 * The inputs for each known cell, for the hour after `end`. Every input reads hours ending
 * at or before `end` only. Each hour is read once, through `read`, and let go before the next.
 * An hour not held or not a measure is left out of the shares; `held` says whether every
 * hour the trees always had in their fit is there. With one of yesterday's three missing, all
 * three are left out of the inputs (0, and not in the shares), as in the reduced trees' fit.
 */
export async function buildTable(
  keys: number[], read: (end: number) => Promise<Hour | undefined>, end: number, o: { fields: ReadonlySet<number> | null },
): Promise<Table> {
  const n = keys.length;
  const index = new Map(keys.map((k, i) => [k, i]));
  const fld = new Int32Array(n), bnd = new Int32Array(n), ent = new Int32Array(n);
  keys.forEach((k, i) => {
    const p = keyParts(k);
    fld[i] = p.field;
    bnd[i] = p.band;
    ent[i] = p.entity;
  });
  const nb = new Int32Array(n * 8).fill(-1);
  for (let i = 0; i < n; i++) neighbours(fld[i]!).forEach((f, j) => void (nb[i * 8 + j] = index.get(keyOf(f, bnd[i]!, ent[i]!)) ?? -1));

  const H = HOUR_MS;
  const slots = new Map<number, Float64Array>();
  const req = requiredHours(end), yesterday = req.slice(3);
  let heldAll = true, yesterdayAll = true, measured = false;
  const g = new Map<number, Float64Array>(), ga = new Map<number, Float64Array>();
  const r1 = new Float64Array(n), fa1 = new Float64Array(n);
  const hours24 = new Set(Array.from({ length: 24 }, (_, k) => end - k * H));
  const cntA = new Uint8Array(1024), cntB = new Uint8Array(16 * 1024);
  let m24 = 0;
  const shareEnds = new Set(Array.from({ length: SHARE_DAYS }, (_, k) => end + H - (k + 1) * DAY_MS));
  const share = new Uint8Array(n), nbShare = new Uint8Array(n), faShare = new Uint8Array(n);
  let nd = 0;
  const usualEnds = new Set(usualHours(end));
  const usual = new Uint8Array(n);
  let days = 0;
  const heard = new Uint8Array(n);

  // The hour ending 23 before, the only one of yesterday's in the shares, is read last: whether the other two are there is known then.
  const last = (e: number) => (e === end - 23 * H ? 1 : 0);
  const ends = [...new Set([...req, ...hours24, ...shareEnds, ...usualEnds])].sort((a, b) => last(a) - last(b) || b - a);
  for (const e of ends) {
    const h = await read(e);
    const ok = h?.measured === true;
    if (yesterday.includes(e) && !ok) yesterdayAll = false;
    else if (req.includes(e) && !ok) heldAll = false;
    if (!ok) continue;
    const nOf = (i: number) => h.n.get(keys[i]!) ?? 0;
    if (e === end) {
      measured = true;
      for (let i = 0; i < n; i++) {
        heard[i] = nOf(i) > 0 ? 1 : 0;
        r1[i] = h.r.get(fld[i]! * 16 + bnd[i]!) ?? 0;
        fa1[i] = h.fa.get(fld[i]! * 1024 + ent[i]!) ?? 0;
      }
    }
    if (req.includes(e)) {
      const a = new Float64Array(n);
      for (let i = 0; i < n; i++) a[i] = nOf(i);
      slots.set(e, a);
    }
    if (e === end || e === end - H || e === end - 23 * H) {
      const a = new Float64Array(n), b = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        a[i] = h.g.get(bnd[i]! * 1024 + ent[i]!) ?? 0;
        b[i] = h.ga.get(ent[i]!) ?? 0;
      }
      g.set(e, a);
      ga.set(e, b);
    }
    if (hours24.has(e)) {
      m24++;
      for (const [k, c] of h.ga) if (c > 0 && k < 1024) cntA[k]!++;
      for (const [k, c] of h.g) if (c > 0 && k < 16 * 1024) cntB[k]!++;
    }
    if (shareEnds.has(e) && (yesterdayAll || e !== end - 23 * H)) {
      nd++;
      const hv = new Uint8Array(n);
      for (let i = 0; i < n; i++) hv[i] = nOf(i) > 0 ? 1 : 0;
      for (let i = 0; i < n; i++) {
        share[i]! += hv[i]!;
        let any = 0;
        for (let j = 0; j < 8; j++) {
          const x = nb[i * 8 + j]!;
          if (x >= 0 && hv[x]) any = 1;
        }
        nbShare[i]! += any;
        faShare[i]! += (h.fa.get(fld[i]! * 1024 + ent[i]!) ?? 0) > 0 ? 1 : 0;
      }
    }
    if (usualEnds.has(e)) {
      days++;
      for (let i = 0; i < n; i++) if (nOf(i) > 0) usual[i]!++;
    }
  }
  const held = heldAll && yesterdayAll && m24 >= MIN_24, reduced = heldAll && !yesterdayAll && m24 >= MIN_24;

  const want: number[] = [];
  if (measured && (held || reduced)) for (let i = 0; i < n; i++) if (!o.fields || o.fields.has(fld[i]!)) want.push(i);
  const NF = INPUTS.length;
  const X = new Float64Array(want.length * NF);
  if (want.length) {
    const none = new Float64Array(n);
    const N = (back: number) => (reduced && back > 2 ? none : slots.get(end - back * H)!);
    const n1 = N(0), n2 = N(1), n3 = N(2), ydn = N(22), yd = N(23), ydp = N(24);
    const gyd = reduced ? none : g.get(end - 23 * H)!, gayd = reduced ? none : ga.get(end - 23 * H)!;
    const nbSum = (a: Float64Array, i: number) => {
      let s = 0;
      for (let j = 0; j < 8; j++) {
        const x = nb[i * 8 + j]!;
        if (x >= 0) s += a[x]!;
      }
      return s;
    };
    const hod = (((end / H) % 24) + 24) % 24;
    want.forEach((i, w) => {
      const x = [
        n1[i]!, n2[i]!, n3[i]!, yd[i]!, ydp[i]!, ydn[i]!,
        g.get(end)![i]!, gyd[i]!, ga.get(end)![i]!, gayd[i]!,
        r1[i]!, bnd[i]!, hod, nd ? share[i]! / nd : 0, nd, n1[i]! - n2[i]!, g.get(end)![i]! - g.get(end - H)![i]!,
        nbSum(n1, i), nbSum(yd, i), nd ? nbShare[i]! / nd : 0, fa1[i]!, nd ? faShare[i]! / nd : 0,
        cntA[ent[i]!]! / m24, cntB[bnd[i]! * 1024 + ent[i]!]! / m24,
      ];
      X.set(x, w * NF);
    });
  }
  return { end, measured, held, reduced, keys, heard, usual, days, rows: Int32Array.from(want), X };
}

/** Gradient-boosted trees as tools/dxcc/convert.py writes them, read by src/bands.ts's chance(). */
export interface DxModel {
  /** The input names in order; must equal INPUTS. */
  features: string[];
  trees: Tree[];
  /** The fit's cut, ISO time: fitted on hours before it. */
  cut: string;
  /** The modes counted when it was fitted and checked. */
  modes: string[];
  /** The fields its held-out check covered and passed; null for every field. */
  fields: string[] | null;
  /** The simple forecast it is graded against live: logistic of heard last hour, heard yesterday, days share. */
  baseline: { coef: number[]; intercept: number };
}

/** The simple forecast for one row of inputs. */
export function baselineChance(m: DxModel, x: ArrayLike<number>): number {
  const [a, b, c] = m.baseline.coef as [number, number, number];
  const z = m.baseline.intercept + a * (x[0]! > 0 ? 1 : 0) + b * (x[3]! > 0 ? 1 : 0) + c * x[13]!;
  return 1 / (1 + Math.exp(-z));
}

/**
 * The correction for a band that is rising or falling, on the trees' chance: on the log-odds scale
 * c[0] + c[1] x old + c[2] x T3 + c[3] x T7. T3 is the log of the band's cells heard an hour over the
 * last 3 hours against the same 3 yesterday, T7 the same over the last 24 against the 144 before, with
 * TREND_ADDED on each side. Fitted once, after the trees and on their chances, on 12 to 26 December 2026.
 */
export const TREND = {
  /** The cut of the trees it was fitted on: no others are corrected. */
  model: "2026-12-12T00:00:00Z",
  /** Its own cut, the one a corrected hour's figures and live grade are under. */
  cut: "2026-12-27T00:00:00Z",
  c: [-0.0613, 1.0021, 0.4439, 0.6519],
} as const;
const TREND_ADDED = 5;
/** The old chance is held this far inside 0 to 1 first, as in the fit. */
const TREND_CLIP = 0.003;
/** The hours the two trends read: the last 24 and the 144 before. */
export const TREND_HOURS = 168;
/** T7 needs at least this many of the last 24 hours measured, and of the 144 before; T3 all six of its own. */
export const TREND_MIN_24 = 24;
export const TREND_MIN_144 = 140;
/** A side of a trend under this many cells an hour is too thin to say how the band moves: the fit had none under 22. */
export const TREND_LEAST = 10;
/** The least and greatest T3 and T7 of any band in the fit's hours, rounded outward: one beyond is held there, not extrapolated. */
export const TREND_T3 = [-1.0618, 1.6458] as const;
export const TREND_T7 = [-0.9688, 0.6061] as const;

/** A band's two trends, [T3, T7]. */
export type Trend = readonly [number, number];

/** How many cells (area and entity, every area) were heard on each band in an hour, from its keys. */
export function bandPairs(keys: Iterable<number>): number[] {
  const out = new Array<number>(NOW_BANDS.length).fill(0);
  for (const k of keys) out[keyParts(k).band]!++;
  return out;
}

/**
 * Each band's trends for the hour after `end`, from bandPairs by hour end: null for a band with a side
 * too thin, and for them all with too few hours measured. An hour that is not there, or not a measure (it
 * has no counts), is left out of the averages, as in the fit.
 */
export function bandTrends(pairs: ReadonlyMap<number, readonly number[]>, end: number): (Trend | null)[] | null {
  const week = Array.from({ length: TREND_HOURS }, (_, k) => pairs.get(end - k * HOUR_MS));
  const measured = (from: number, to: number) => week.slice(from, to).filter((p) => p?.length === NOW_BANDS.length) as (readonly number[])[];
  const spans = [measured(0, 3), measured(24, 27), measured(0, 24), measured(24, TREND_HOURS)] as const;
  if (spans[0].length < 3 || spans[1].length < 3 || spans[2].length < TREND_MIN_24 || spans[3].length < TREND_MIN_144) return null;
  const trends = NOW_BANDS.map((_, b): Trend | null => {
    const mean = (span: (readonly number[])[]) => span.reduce((sum, p) => sum + (typeof p[b] === "number" ? p[b]! : NaN), 0) / span.length;
    const sides = [mean(spans[0]), mean(spans[1]), mean(spans[2]), mean(spans[3])] as const;
    if (!sides.every((x) => Number.isFinite(x) && x >= TREND_LEAST)) return null;
    const [now3, then3, now24, then144] = sides;
    const trend = (now: number, then: number, [least, most]: Trend) => Math.min(most, Math.max(least, Math.log((now + TREND_ADDED) / (then + TREND_ADDED))));
    return [trend(now3, then3, TREND_T3), trend(now24, then144, TREND_T7)];
  });
  return trends.some((t) => t) ? trends : null;
}

/** The trees' chance corrected for its band's trends; exactly the trees' own when there are none. */
export function withTrend(p: number, trend: Trend | null | undefined): number {
  if (!trend) return p;
  const old = Math.min(1 - TREND_CLIP, Math.max(TREND_CLIP, p)), [a, b, c3, c7] = TREND.c;
  const q = 1 / (1 + Math.exp(-(a + b * Math.log(old / (1 - old)) + c3 * trend[0] + c7 * trend[1])));
  return Number.isFinite(q) ? q : p;
}

/** One field's stored figures: [band, entity, heard, next, usual, days] for each listed cell. */
export interface FieldDoc {
  v: 1;
  /** Unix seconds, a whole UTC hour. */
  asOf: number;
  measured: boolean;
  cut: string;
  modes: string[];
  /** Null; or why every next is null although the hour was measured (the live grade). */
  nextWhy: string | null;
  rows: [band: string, entity: number, heard: boolean | null, next: number | null, usual: number, days: number][];
  /** Only when the chances listed were worked out without yesterday's hours, one of them being missing. */
  reduced?: true;
}

/**
 * Each field's document from the table: a cell is listed when heard in the hour or its chance
 * next hour is at least NEXT_FLOOR. `p` holds the chance for each of table.rows, or is null
 * when none is given.
 */
export function fieldDocs(t: Table, p: ArrayLike<number> | null, o: { cut: string; modes: string[]; nextWhy: string | null }): Map<number, FieldDoc> {
  const next = new Float64Array(t.keys.length).fill(NaN);
  if (p) t.rows.forEach((i, w) => void (next[i] = Math.round(p[w]! * 100) / 100));
  const docs = new Map<number, FieldDoc>();
  t.keys.forEach((k, i) => {
    const { field, band, entity } = keyParts(k);
    let doc = docs.get(field);
    if (!doc) docs.set(field, (doc = { v: 1, asOf: t.end / 1000, measured: t.measured, cut: o.cut, modes: o.modes, nextWhy: o.nextWhy, rows: [] }));
    const heard = t.measured ? t.heard[i] === 1 : null;
    const nx = Number.isNaN(next[i]!) ? null : next[i]!;
    if (heard !== true && !(nx !== null && nx >= NEXT_FLOOR)) return;
    doc.rows.push([NOW_BANDS[band]!, entity, heard, nx, t.usual[i]!, t.days]);
    if (t.reduced && nx !== null) doc.reduced = true;
  });
  return docs;
}

/** The live grade's running sums for one model (by its cut), one UTC day. */
export interface GradeSums {
  /** Hours graded, Unix seconds of their ends: none is counted twice. */
  hours: number[];
  cells: number;
  heard: number;
  /** Sums of squared error: the trees', and the simple forecast's on the same rows. */
  model: number;
  base: number;
  /** By tenth of the chance said: [cells, chance said, heard]. */
  bins: [number, number, number][];
}

/** Adds one hour: the chances stored for it and whether each cell was heard in it. */
export function addGrade(g: GradeSums | undefined, hourEnd: number, last: { keys: number[]; p: number[]; b: number[] }, heard: (key: number) => boolean): GradeSums {
  const s: GradeSums = g ?? { hours: [], cells: 0, heard: 0, model: 0, base: 0, bins: Array.from({ length: 10 }, () => [0, 0, 0]) };
  if (s.hours.includes(hourEnd / 1000)) return s;
  s.hours.push(hourEnd / 1000);
  if (s.bins.length !== 10) s.bins = Array.from({ length: 10 }, () => [0, 0, 0]);
  last.keys.forEach((k, i) => {
    const y = heard(k) ? 1 : 0, p = last.p[i]!, b = last.b[i]!;
    s.cells++;
    s.heard += y;
    s.model += (p - y) ** 2;
    s.base += (b - y) ** 2;
    const bin = s.bins[Math.min(9, Math.floor(p * 10))]!;
    bin[0]++;
    bin[1] += p;
    bin[2] += y;
  });
  return s;
}

/** The edge of the trees over the simple forecast across the sums given; null with nothing graded. */
export function edgeOf(sums: (GradeSums | undefined)[]): { cells: number; edge: number | null } {
  let cells = 0, model = 0, base = 0;
  for (const s of sums) {
    if (!s) continue;
    cells += s.cells;
    model += s.model;
    base += s.base;
  }
  return { cells, edge: cells > 0 && base > 0 ? 1 - model / base : null };
}
