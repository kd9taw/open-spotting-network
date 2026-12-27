// The station report card's shape (decisions 161 and 170), shared by the Worker's requests
// (src/cards.ts) and the daily run's assembly (src/card-build.ts): how shards are named, what a
// stored card holds, and every text a person reads. It imports nothing at run time, so the
// daily run can load it under Node.
/** Shards a run writes: the first three hex digits of a hash of the station's base call. */
export const SHARDS = 4096;
/**
 * Each run's shards go under the run's own folder, `<asOf>-<built, unix s>`; the meta file,
 * written last, names the folder in force (`set`). A run that fails part way, or a day built
 * again, leaves the folder served whole: no reader ever sees a set half written (train 3).
 */
export const shardKey = (set: string | number, shard: string) => `cards/v1/${set}/${shard}.json.gz`;
export const META_KEY = "cards/v1/meta.json";
/**
 * The callsigns whose cards are withheld at their request (decision 170 (6)), as the Worker
 * keeps them for the daily run to read (private: the bucket is not served). JSON:
 * { v: 1, at: <unix s>, calls: [...] }.
 */
export const WITHHELD_KEY = "removals/v1/cards-withheld.json";
/** The WSPR hearing check: its own file, as decision 172 asks of wspr.live-derived figures. */
export const WSPR_KEY = "cards/v1/wspr-check.json";
/**
 * The RBN station check: its own file, made only while the daily run's RBN_CHECK switch is on
 * (decision 176: RBN's daily files are for private testing until RBN replies).
 */
export const RBN_KEY = "cards/v1/rbn-check.json";
/**
 * The daily run's frozen offsets for one mode, which the 15-minute cron applies to a newcomer's
 * spots (src/provisional.ts). Private: it holds callsigns, and no route reads it.
 */
export const frozenKey = (mode: string) => `cards/v1/frozen/${mode}.json`;
/**
 * Receivers a newcomer's provisional figure needs (decision 170 (4)), and from how many its
 * check's tighter floor applies: 2.5 dB at 10-29 receivers, 2.0 dB at 30+ (the design's section 4).
 */
export const PROVISIONAL_RECEIVERS = [10, 30] as const;
/**
 * An early figure: sending for a station-band without a full figure (too few pair-hours in the last
 * daily run, or a station it never saw), always with its own measured range. FT8 only, from `receivers` distinct receivers in `fields` areas (Maidenhead
 * fields) or more, where the station's own area has `areaStations` stations with a full figure.
 * `many`: from how many receivers the narrower ranges hold. A figure is harder, and its range
 * wider, on a band of `hardBands` or at a mean distance to its receivers under `nearKm`.
 */
export const EARLY = { mode: "FT8", receivers: 15, many: 30, fields: 3, areaStations: 5, nearKm: 1000, hardBands: ["160m", "80m", "60m"] } as const;
/** Its kinds: from the 15-minute cron, for a station the daily run never saw; and from the daily run. */
export type EarlyKind = "firstDay" | "daily";
/** Its classes by receivers, as the checks page names them. */
export const EARLY_CLASSES = ["15-29", "30+"] as const;
/**
 * The ranges, dB: by class, then [usual, harder]. 8 in 10 early figures of 12 to 15 December 2026
 * stayed inside them, of those whose station-band had a full figure a week later to compare with.
 */
export const EARLY_PM: Record<EarlyKind, [[number, number], [number, number]]> = { firstDay: [[3.9, 4.6], [2.5, 3.1]], daily: [[3.4, 4.0], [3.1, 3.7]] };
/** An early figure's class: 0 under `many` receivers, 1 from there. */
export const earlyClass = (receivers: number): 0 | 1 => (receivers >= EARLY.many ? 1 : 0);
/** The range of an early figure; `meanKm` is null when no distance is known, which counts as harder. */
export function earlyPm(kind: EarlyKind, receivers: number, band: string, meanKm: number | null): number {
  const harder = (EARLY.hardBands as readonly string[]).includes(band) || meanKm === null || meanKm < EARLY.nearKm;
  return EARLY_PM[kind][earlyClass(receivers)][harder ? 1 : 0];
}
/** Judged early figures of a class: the sum of |early - full|, dB, how many were inside their printed range, and how many there are. */
export interface EarlyCases {
  sum: number;
  inside: number;
  n: number;
}
/**
 * The seed of the early figures' check: the study's cases, by class. They are the early figures of
 * 16 to 19 December 2026, days the ranges were not fitted on, made again from the stored capture by
 * this code (the cron's figures as read at 00:30Z, and the daily runs') and judged by judgeEarly
 * against the full figures of the runs 7 days later. Totals only. A class goes by them until it has
 * had enough cases of its own (src/card-build.ts, earlyCheck).
 */
export const EARLY_SEED: { days: [string, string]; firstDay: [EarlyCases, EarlyCases]; daily: [EarlyCases, EarlyCases] } = {
  days: ["2026-12-16", "2026-12-19"],
  firstDay: [{ sum: 400.3, inside: 157, n: 185 }, { sum: 6284.6, inside: 3168, n: 3866 }],
  daily: [{ sum: 12119.8, inside: 4398, n: 5465 }, { sum: 14379, inside: 5323, n: 6712 }],
};
/** Past this a run is old: every card says `stale`. */
export const STALE_S = 36 * 3600;

/** FNV-1a over the base call's characters, kept to 12 bits: the same in the Worker and in Node. */
export function shardOf(call: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < call.length; i++) h = Math.imul(h ^ call.charCodeAt(i), 0x01000193);
  return ((h >>> 0) % SHARDS).toString(16).padStart(3, "0");
}

/** What every card says about itself (the design's section 1). */
export const LIMITS = [
  "It shows association, not an experiment.",
  "Decode-only data compresses differences: 10 dB of power shows as about 3 dB.",
  "It is relative to the station's area: 0 dB is the area's middle station.",
  "A station at a field's edge is nearer some receivers.",
  "Hearing figures exist only for stations that report spots.",
  "It makes no claim about contacts or about hardware.",
];
/** Every reason and label a reply gives. */
export const TEXT = {
  notEnough: "not enough data",
  tooFew: "too few to judge",
  failed: "its daily check failed",
  unchecked: "not yet checked",
  noPlusMinus: "no ± measured for this many pair-hours",
  withheld: "withheld at the station's request",
  notMeasured: "this line is not measured yet",
  plainLine: "the other station has no hearing figure: the plain line, without hearing",
  noRun: "no report cards yet",
  wsprSource: "Derived from WSPR spots fetched from wspr.live",
  /** DRAFT. The RBN check's source, the credit RBN is given, and its terms: no licence is claimed beyond what RBN gives. */
  rbnSource: "Derived from CW Skimmer spots in the Reverse Beacon Network's daily files",
  rbnCredit: "CW spots from the Reverse Beacon Network (reversebeacon.net).",
  rbnTerms: "DRAFT: the Reverse Beacon Network gives its data for study and analysis and grants no licence; none is claimed here.",
  /** A provisional card's reason for every part but sending (decision 170 (4)). */
  firstCard: "shown from the station's first daily card",
} as const;
export const WHY = TEXT;
/** The 8 sectors of bearing, from north. */
export const SECTORS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;

type Sector = (typeof SECTORS)[number];
/** A figure in dB against the area's middle station, its ± and the pair-hours behind it. */
export interface Figure {
  db: number;
  pm: number;
  pairHours: number;
}
/** An early figure as a card shows it. */
export interface EarlyFigure extends Figure {
  receivers: number;
}
/** One station's card for one mode and band: a part that is not shown is null, its reason in `why`. */
export interface BandCard {
  sending: Figure | null;
  hearing: Figure | null;
  /** Sending less hearing, dB, and its own measured ± (decision 208). */
  balance: { db: number; pm: number } | null;
  direction: { db: (number | null)[] } | null;
  pattern: { best: Sector; worst: Sector; spread: number } | "no clear pattern" | null;
  dayNight: { db: number } | null;
  worstHours: { worst: number; swing: number } | null;
  reach: { receivers: number; far: number; area: { receivers: number; far: number } } | null;
  middleHalf: { sending: [number, number] | null; hearing: [number, number] | null } | null;
  weekly: { weeks: { to: number; sending: number | null; hearing: number | null }[]; changed: { sending: boolean; hearing: boolean } } | null;
  why: Record<string, string>;
}
export type Status = "full" | "thin" | "withheld";
export interface StoredStation {
  status: Status;
  /** By mode, then band in BANDS order. A withheld station has none. */
  modes?: Record<string, Record<string, BandCard>>;
  /**
   * Its early figures by band (FT8). Beside `modes`, not inside a band's card: a Worker from before
   * them serves a band's card whole, and must not serve these.
   */
  early?: Record<string, EarlyFigure>;
}
/** The expected report at the other station: dB = c + snr x snr + sending x (sending gap) [+ hearing x (hearing gap)]. */
export interface AtOtherEnd {
  full: { c: number; snr: number; sending: number; hearing: number; error: number };
  plain: { c: number; snr: number; sending: number; error: number };
}
export interface Shard {
  v: 1;
  /** The end of the last full UTC day the run covers, Unix seconds. */
  asOf: number;
  shard: string;
  models: Record<string, { atOtherEnd: AtOtherEnd | null; why?: string }>;
  stations: Record<string, StoredStation>;
}
