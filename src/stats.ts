// The public figures behind GET /v0/stats. Totals and shares only (decision 69): no
// callsign, locator, address or time finer than a UTC day leaves here.
import { base } from "./gate0";
import type { CallOutcome } from "./intake";

/** A figure on contact-outcome records broken down by band, day or mode is given only when this many operators made it. */
export const FLOOR = 5;
/**
 * A cell is also withheld when one sender, or one receiver, made more than this share of its
 * reports: past it the counts and spreads are mostly that station's own, whatever the floor.
 * Decision 124's summary and decision 129's open band (src/summary.ts, src/bands.ts) share it.
 */
export const DOMINANCE = 0.5;
// A trailing "-1", "-2" or "-SKM" names one operator's several receivers (skimmer-style
// suffixes), so the station count folds it, in each part between slashes, before base().
export const station = (call: string) => base(call.toUpperCase().replace(/-[A-Z0-9]+(?=\/|$)/g, ""));
/** Band names in wavelength order. The record's band is sender-chosen text, so any other name is counted as `other`. */
export const BANDS = ["2200m", "630m", "160m", "80m", "60m", "40m", "30m", "20m", "17m", "15m", "12m", "10m", "6m", "4m", "2m", "70cm", "23cm"];
export const bandName = (band: string) => (BANDS.includes(band) ? band : "other");
const MODES = ["FT8", "FT4"];
const DAYS = 30;
const DAY_MS = 86_400_000;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export interface Cell {
  calls: number;
  contacts: number;
  who: Set<string>;
}

type SavedCell = [string, { calls: number; contacts: number; who: string[] }];
/** What recordStats has counted so far, as JSON can hold it: `cells` by day, band and mode. */
export type RecordState = { operators: string[]; calls: number; contacts: number; firstDay: string | null; cells: [SavedCell[], SavedCell[], SavedCell[]] };

/**
 * Network-wide figures on call records, Q0TEST left out, taken one record at a time so the
 * records need not be held together. `described` is the callsigns with a station
 * description; `paired` the number of calls the Gate 0 matching paired with a score copy,
 * and the base callsigns that made them. `midnight` is the start of the current UTC day:
 * byDay is the 30 days before it. `from` is an earlier state(), to go on from: the days before
 * the 30 share one cell, so its size does not grow with the days.
 */
export function recordStats(midnight: number, from?: RecordState) {
  const operators = new Set(from?.operators);
  const [byDay, byBand, byMode] = ([0, 1, 2] as const).map((i) => new Map(from?.cells[i].map(([k, c]) => [k, { ...c, who: new Set(c.who) }]))) as [Map<string, Cell>, Map<string, Cell>, Map<string, Cell>];
  let calls = from?.calls ?? 0, contacts = from?.contacts ?? 0;
  let firstDay = from?.firstDay ?? null;
  const days = Array.from({ length: DAYS }, (_, i) => utcDay(midnight - (DAYS - i) * DAY_MS));
  return {
    state(): RecordState {
      const [d, b, m] = [byDay, byBand, byMode].map((cells) => [...cells].map(([k, c]): SavedCell => [k, { ...c, who: [...c.who] }]));
      return { operators: [...operators], calls, contacts, firstDay, cells: [d!, b!, m!] };
    },
    add(r: CallOutcome) {
      const who = base(r.call), day = utcDay(r.t * 1000);
      if (who === "Q0TEST") return;
      operators.add(who);
      calls++;
      contacts += +r.ok;
      if (firstDay === null || day < firstDay) firstDay = day;
      for (const [cells, key] of [[byDay, day < days[0]! ? "earlier" : day], [byBand, bandName(r.band)], [byMode, r.mode]] as const) {
        const c = cells.get(key) ?? cells.set(key, { calls: 0, contacts: 0, who: new Set() }).get(key)!;
        c.calls++;
        c.contacts += +r.ok;
        c.who.add(who);
      }
    },
    figures(described: string[], paired: { calls: number; operators: Set<string> }) {
      // With fewer than FLOOR operators the totals are close to one person's own record.
      const enough = operators.size >= FLOOR;
      return {
        operators: atLeastFloor(operators.size),
        calls: enough ? calls : null,
        contacts: enough ? contacts : null,
        // Floored on its own operators too, since a few could make every paired call. None is zero, as an empty cell is.
        withScore: enough && (paired.calls === 0 || paired.operators.size >= FLOOR) ? paired.calls : null,
        stations: atLeastFloor(new Set(described.map(base).filter((c) => c !== "Q0TEST")).size),
        firstDay: enough ? firstDay : null,
        byDay: breakdown(days, byDay, "day"),
        byBand: breakdown([...byBand.keys()].sort((a, b) => bandOrder(a) - bandOrder(b)), byBand, "band"),
        byMode: breakdown(MODES, byMode, "mode"),
      };
    },
  };
}

/**
 * Today so far (decision 111), Q0TEST left out: the calls made since midnight and before
 * `hour`, the start of the current UTC hour, in records stored before it. `sender` is the
 * row's daily address marker, null for a row stored before midnight. Nothing proves a
 * callsign, so calls and contacts are withheld unless FLOOR base callsigns and FLOOR
 * markers of today made the calls; then they are rounded to the nearest 10, a 5 rounding
 * up. The number of operators is never given: one record under a named callsign would
 * show whether that callsign had called today.
 */
export function todayStats(today: { sender: string | null; record: CallOutcome }[], hour: number) {
  const mine = today.filter((r) => base(r.record.call) !== "Q0TEST");
  const who = new Set(mine.map((r) => base(r.record.call))).size;
  const from = new Set(mine.flatMap((r) => (r.sender === null ? [] : [r.sender]))).size;
  const enough = who >= FLOOR && from >= FLOOR;
  const tens = (k: number) => Math.round(k / 10) * 10;
  return {
    asOf: Math.floor(hour / 1000),
    calls: enough ? tens(mine.length) : null,
    contacts: enough ? tens(mine.filter((r) => r.record.ok).length) : null,
  };
}

/** Monday 00:00 UTC of the week holding `ms`. */
export const monday = (ms: number) => {
  const day = Math.floor(ms / DAY_MS);
  // Day 0, 1970-01-01, was a Thursday.
  return (day - ((day + 3) % 7)) * DAY_MS;
};

/** A count of operators, or null under FLOOR (decision 115): an exact small count shows the day one person joins. */
export const atLeastFloor = (n: number) => (n >= FLOOR ? n : null);

/** The operators figure from the callsigns of the calls counted: base callsigns, Q0TEST left out; null under FLOOR. */
export function weekOperators(calls: string[]): number | null {
  return atLeastFloor(new Set(calls.map(base).filter((c) => c !== "Q0TEST")).size);
}

/**
 * The cells named by `keys`, floored. Records in no listed cell (days before the 30, or
 * after today from a clock running fast) are one more cell, never shown but counted in the
 * one-hidden rule, so the total less the shown cells cannot give them away.
 */
function breakdown<K extends string>(keys: string[], cells: Map<string, Cell>, name: K) {
  const rest: Cell = { calls: 0, contacts: 0, who: new Set() };
  for (const [k, c] of cells) {
    if (keys.includes(k)) continue;
    rest.calls += c.calls;
    rest.contacts += c.contacts;
    for (const who of c.who) rest.who.add(who);
  }
  const figures = floored([...keys.map((k) => cells.get(k)), rest.calls > 0 ? rest : undefined]);
  return keys.map((k, i) => ({ [name]: k, ...figures[i]! }) as Record<K, string> & { calls: number | null; contacts: number | null });
}

/**
 * One breakdown's figures: an empty cell is zeros, a cell from fewer than FLOOR operators
 * is null. If that withholds exactly one cell with records, the total less the shown cells
 * would give it away, so the shown cell with the fewest calls (the first, on a tie) is
 * withheld too.
 */
export function floored(cells: (Cell | undefined)[]): { calls: number | null; contacts: number | null }[] {
  const hidden = cells.map((c) => !!c && c.who.size < FLOOR);
  if (hidden.filter(Boolean).length === 1) {
    let least = -1;
    cells.forEach((c, i) => {
      if (c && !hidden[i] && (least < 0 || c.calls < cells[least]!.calls)) least = i;
    });
    if (least >= 0) hidden[least] = true;
  }
  return cells.map((c, i) => (hidden[i] ? { calls: null, contacts: null } : { calls: c?.calls ?? 0, contacts: c?.contacts ?? 0 }));
}

/** A band label's place in wavelength order, `other` last. */
export const bandOrder = (band: string) => (band === "other" ? BANDS.length : BANDS.indexOf(band));
