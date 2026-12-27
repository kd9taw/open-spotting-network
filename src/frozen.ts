// The daily run's frozen offsets for one mode (cards/v1/frozen/<mode>.json, private): written by
// the daily run (src/card-build.ts, tools/build-cards.mjs), read by the 15-minute cron's
// provisional figures (src/provisional.ts). The cron runs in the Worker's 128 MB isolate, so the
// file is lines, not one JSON document: a JSON header, then one line per station of the fit in
// the order of its call, `CALL band sending hearing [band sending hearing ...]`, band an index
// in BANDS. It is read from its bytes into typed arrays sized by its own entries: no text of the
// whole file, no parsed copy, and no string or map entry per station (a map of 150,000 calls
// alone took 8-19 MB). A station is found by binary search over the calls, kept as bytes.
import { BANDS } from "./station-model";

const NB = BANDS.length;

/** The header line. */
export interface FrozenHeader {
  v: 1;
  mode: string;
  /** The daily run's end, Unix seconds. */
  asOf: number;
  /** Why the run's next-day check holds sending figures back, or null when it passed. */
  held: string | null;
  /**
   * Why provisional figures at 10-29 and at 30+ receivers are held back, null where their own
   * daily check passed (the design's section 4). Absent until a daily run has judged them.
   */
  provisionalHeld?: [string | null, string | null];
  /**
   * FT8 only: why the first day's early figures at 15-29 and at 30+ receivers are held back, null
   * where their check passed; and the areas (as in `middle`) with a middle station but too few
   * measured stations for an early figure. Absent in a file from before early figures.
   */
  early?: { held: [string | null, string | null]; few: number[] };
  /** [band x 324 + field, the area's middle station's sending dB, ...]. */
  middle: number[];
  /** Stations removed on request. */
  withheld: string[];
}
/** The file's content as one object: the daily run builds this, and tests. */
export interface FrozenJson extends FrozenHeader {
  /** Every station of the fit: those have a daily card. */
  calls: string[];
  /** [station-band (index in calls x 11 + band), sending dB, hearing dB, ...] where either was measured. */
  offsets: number[];
}

/** The file's text: stations in the order of their calls (callsigns are ASCII). */
export function frozenText(j: FrozenJson): string {
  const { calls, offsets, ...header } = j;
  const lines: (string | number)[][] = calls.map((c) => [c]);
  for (let i = 0; i + 2 < offsets.length; i += 3) lines[Math.floor(offsets[i]! / NB)]!.push(offsets[i]! % NB, offsets[i + 1]!, offsets[i + 2]!);
  lines.sort((a, b) => (a[0]! < b[0]! ? -1 : 1));
  return `${JSON.stringify(header)}\n${lines.map((l) => `${l.join(" ")}\n`).join("")}`;
}

/**
 * A mode's offsets in memory. Station i's call is names[nameAt[i]] to names[nameAt[i + 1]], in
 * ascending order; its entries are start[i] to start[i + 1] of band, S and H.
 */
export interface Frozen {
  header: FrozenHeader;
  stations: number;
  names: Uint8Array;
  nameAt: Uint32Array;
  start: Uint32Array;
  band: Uint8Array;
  S: Float32Array;
  H: Float32Array;
}
/** Station i's call against a string: negative, 0 or positive as the call sorts before, with or after it. */
function compare(f: Frozen, i: number, call: string): number {
  const from = f.nameAt[i]!, len = f.nameAt[i + 1]! - from;
  for (let c = 0; c < len && c < call.length; c++) {
    const d = f.names[from + c]! - call.charCodeAt(c);
    if (d) return d;
  }
  return len - call.length;
}
/** The station a call names in the fit, or -1 when the daily run never saw it. */
export function stationOf(f: Frozen, call: string): number {
  let lo = 0, hi = f.stations - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1, d = compare(f, mid, call);
    if (!d) return mid;
    if (d < 0) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}
/** A station's sending (S) or hearing (H) offset on a band: 0 where it has none, as the model counts it. */
export function offsetOf(f: Frozen, i: number, b: number, which: Float32Array): number {
  for (let k = f.start[i]!; k < f.start[i + 1]!; k++) if (f.band[k] === b) return which[k]!;
  return 0;
}

const malformed = () => new Error("provisional: the frozen offsets file is malformed");
const NL = 10, SP = 32, MINUS = 45, DOT = 46, ZERO = 48;

/** Reads the file from its bytes, a line and a number at a time. Throws on a file that is not one. */
export function readFrozen(bytes: Uint8Array): Frozen {
  const first = bytes.indexOf(NL);
  if (first < 0) throw malformed();
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(0, first))) as FrozenHeader;
  if (header?.v !== 1 || typeof header.mode !== "string" || !Array.isArray(header.middle) || !Array.isArray(header.withheld)) throw malformed();
  // First pass: how many stations, entries and bytes of calls, so every array is made once at its size.
  let stations = 0, fields = 0, nameBytes = 0, inName = true;
  for (let i = first + 1; i < bytes.length; i++) {
    const c = bytes[i];
    if (c === NL) (stations++, (inName = true));
    else if (c === SP) (fields++, (inName = false));
    else if (inName) nameBytes++;
  }
  if (bytes.length > first + 1 && bytes[bytes.length - 1] !== NL) stations++;
  if (fields % 3) throw malformed();
  const f: Frozen = {
    header,
    stations,
    names: new Uint8Array(nameBytes),
    nameAt: new Uint32Array(stations + 1),
    start: new Uint32Array(stations + 1),
    band: new Uint8Array(fields / 3),
    S: new Float32Array(fields / 3),
    H: new Float32Array(fields / 3),
  };
  let pos = first + 1, k = 0, n = 0;
  /** The number at pos, up to a space or the line's end: digits, a sign and a point only. */
  const number = (): number => {
    let sign = 1, x = 0, scale = 0, digits = 0;
    if (bytes[pos] === MINUS) (sign = -1), pos++;
    for (; pos < bytes.length && bytes[pos] !== SP && bytes[pos] !== NL; pos++) {
      const c = bytes[pos]!;
      if (c === DOT && !scale) scale = 1;
      else if (c >= ZERO && c <= ZERO + 9) (x = x * 10 + c - ZERO), (scale *= 10), digits++;
      else throw malformed();
    }
    if (!digits) throw malformed();
    return (sign * x) / (scale || 1);
  };
  for (let i = 0; pos < bytes.length; i++) {
    f.nameAt[i] = n;
    while (pos < bytes.length && bytes[pos] !== SP && bytes[pos] !== NL) f.names[n++] = bytes[pos++]!;
    if (n === f.nameAt[i]) throw malformed();
    // Ascending and never twice, or the search could not find a station.
    if (i > 0) {
      let d = 0;
      for (let c = 0; !d && c < n - f.nameAt[i]! && c < f.nameAt[i]! - f.nameAt[i - 1]!; c++) d = f.names[f.nameAt[i]! + c]! - f.names[f.nameAt[i - 1]! + c]!;
      if (d < 0 || (!d && n - f.nameAt[i]! <= f.nameAt[i]! - f.nameAt[i - 1]!)) throw malformed();
    }
    f.start[i] = k;
    while (pos < bytes.length && bytes[pos] === SP) {
      pos++;
      const b = number();
      if (bytes[pos++] !== SP || !Number.isInteger(b) || b < 0 || b >= NB) throw malformed();
      const s = number();
      if (bytes[pos++] !== SP) throw malformed();
      (f.band[k] = b), (f.S[k] = s), (f.H[k] = number()), k++;
    }
    pos++; // the line's end
  }
  f.nameAt[stations] = n;
  f.start[stations] = k;
  return f;
}
