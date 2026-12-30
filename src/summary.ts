// Decision 124: the long-term summary of the feed. For one UTC hour, per band, mode and
// pair of Maidenhead fields (the two-letter squares, EN to JO), counts and SNR spreads only.
// No callsign or locator is kept in a row, and a cell made by fewer than FLOOR senders or
// FLOOR receivers, or where one station made most of the reports, is withheld, since its
// figures would be close to one station's own (decision 125). The fields are decision 124's,
// as the owner settled them on 2026-12-08.

import type { Spot } from "./spot";
import { DOMINANCE, FLOOR, bandName, bandOrder, station } from "./stats";

export { DOMINANCE } from "./stats";

// Not built by the Worker: a peak hour's summary held 263 MB when measured, twice what the
// feed bridge's object may use. The daily Summaries workflow (tools/summaries-daily.mjs)
// builds each day's from the capture and keeps them in osn-cards, under summaries/v1/.
/** In every row, so a change of fields or rules is never mistaken for a change on the air. */
export const SUMMARY_VERSION = 1;
export const SUMMARY_COLUMNS = ["v", "hour", "band", "mode", "from", "to", "reports", "senders", "receivers", "pairs", "mutual", "snr10", "snr50", "snr90"] as const;

export interface SummaryRow {
  v: number;
  /** Start of the UTC hour, Unix seconds. */
  hour: number;
  band: string;
  mode: string;
  /** The sender's field, or `*` in the row for the whole band and mode. */
  from: string;
  /** The receiver's field, or `*`. */
  to: string;
  reports: number;
  senders: number;
  receivers: number;
  /** Distinct sender and receiver pairs. */
  pairs: number;
  /** Of `pairs`, those whose reverse was also reported in the hour, band and mode, in a published cell. */
  mutual: number;
  snr10: number | null;
  snr50: number | null;
  snr90: number | null;
}

/**
 * Decision 208: the reliability table's private daily record (the ledger), made with the
 * summaries from the same capture. One row per band, mode, pair of different fields and UTC
 * hour in which both ends were active: the sending field had a cell with FLOOR or more senders
 * on that band and mode in the hour, and the receiving field a cell with FLOOR or more
 * receivers. `open` is 1 where the pair's own cell passed the rule a published cell passes
 * (decision 129), else 0. Hours and pairs where an end was not active have no row: no measure,
 * never "closed". The rule is the reliability study's (2026-12-15); a change of it is a new
 * LEDGER_VERSION, since it breaks the series.
 */
export const LEDGER_VERSION = 1;
/**
 * Decision 264: the open dataset's ledger has the same rule, and also a row for paths within one
 * field that had both FLOOR senders and FLOOR receivers active. The daily record keeps version 1.
 */
export const DATASET_LEDGER_VERSION = 2;
export const LEDGER_COLUMNS = ["v", "hour", "band", "mode", "from", "to", "open"] as const;
export const LEDGER_MODES = ["FT8", "FT4"];

export interface LedgerRow {
  v: number;
  hour: number;
  band: string;
  mode: string;
  from: string;
  to: string;
  open: 0 | 1;
}

/** Reports by station, on each side. */
interface Stations {
  senders: Map<string, number>;
  receivers: Map<string, number>;
}

interface Cell extends Stations {
  reports: number;
  pairs: Set<string>;
  /** SNR in dB to number of reports. */
  snr: Map<number, number>;
}

interface Group {
  band: string;
  mode: string;
  world: Cell;
  /** By `from to`. */
  cells: Map<string, Cell>;
  /** The stations of reports without a usable locator, which are in the world row only. */
  unlocated: Stations;
}

const FIELD = /^[A-R]{2}/i;
const WORLD = "*";
const field = (locator: unknown) => (typeof locator === "string" && FIELD.test(locator) ? locator.slice(0, 2).toUpperCase() : undefined);
const newCell = (): Cell => ({ reports: 0, senders: new Map(), receivers: new Map(), pairs: new Set(), snr: new Map() });
const count = (m: Map<string, number>, k: string, n = 1) => void m.set(k, (m.get(k) ?? 0) + n);

/** One UTC hour's summary, fed in batches. `hour` is the hour's start in Unix seconds. */
export class HourSummary {
  /** Reports in the hour, withheld cells included. */
  reports = 0;
  /** Reports handed in whose receive time is not in the hour. They are left out. */
  outside = 0;
  private groups = new Map<string, Group>();

  readonly hour: number;

  constructor(hour: number) {
    this.hour = hour;
  }

  add(spots: Spot[]): void {
    for (const s of spots) {
      if (!(s.rxTime >= this.hour && s.rxTime < this.hour + 3600)) {
        this.outside++;
        continue;
      }
      this.reports++;
      const band = bandName(s.band), mode = String(s.mode);
      const key = `${band} ${mode}`;
      let g = this.groups.get(key);
      if (!g) this.groups.set(key, (g = { band, mode, world: newCell(), cells: new Map(), unlocated: { senders: new Map(), receivers: new Map() } }));
      const sender = station(s.senderCall), receiver = station(s.receiverCall);
      const pair = `${sender} ${receiver}`;
      tally(g.world, sender, receiver, pair, s.snrDb);
      const from = field(s.senderGrid), to = field(s.receiverGrid);
      if (from && to) {
        const where = `${from} ${to}`;
        let c = g.cells.get(where);
        if (!c) g.cells.set(where, (c = newCell()));
        tally(c, sender, receiver, pair, s.snrDb);
      } else {
        count(g.unlocated.senders, sender);
        count(g.unlocated.receivers, receiver);
      }
    }
  }

  /** The rows that may be kept: bands in wavelength order, then mode, the world row first, then fields. */
  rows(): SummaryRow[] {
    const out: SummaryRow[] = [];
    const groups = [...this.groups.values()].sort((a, b) => bandOrder(a.band) - bandOrder(b.band) || cmp(a.mode, b.mode));
    for (const g of groups) {
      const published = [...g.cells].filter(([, c]) => enough(c)).sort(([a], [b]) => cmp(a, b));
      // A reverse counts only where it lies in a published cell, so `mutual` cannot carry a
      // count out of a withheld cell or out of the unlocated reports (decided 2026-12-08).
      const seen = new Set<string>();
      for (const [, c] of published) for (const p of c.pairs) seen.add(p);
      const row = (from: string, to: string, c: Cell): SummaryRow => {
        let mutual = 0;
        for (const p of c.pairs) {
          const [s, r] = p.split(" ");
          if (seen.has(`${r} ${s}`)) mutual++;
        }
        const [snr10, snr50, snr90] = spread(c.snr);
        return {
          v: SUMMARY_VERSION, hour: this.hour, band: g.band, mode: g.mode, from, to,
          reports: c.reports, senders: c.senders.size, receivers: c.receivers.size, pairs: c.pairs.size, mutual, snr10, snr50, snr90,
        };
      };
      // What is not in a published cell: the world row minus the published cells would give
      // its report count, so the world row is kept only if that remainder passes too.
      const rest: Stations = { senders: new Map(), receivers: new Map() };
      let left = g.world.reports;
      const cells: SummaryRow[] = [];
      for (const [where, c] of published) {
        const [from, to] = where.split(" ") as [string, string];
        cells.push(row(from, to, c));
        left -= c.reports;
      }
      if (left > 0) {
        for (const c of g.cells.values()) if (!enough(c)) merge(rest, c);
        merge(rest, g.unlocated);
      }
      if (enough(g.world) && (left === 0 || enough(rest))) out.push(row(WORLD, WORLD, g.world));
      out.push(...cells);
    }
    return out;
  }

  /** The hour's ledger rows by the rule of version `v`: bands in wavelength order, then mode, sender's field, receiver's field. */
  ledger(v: typeof LEDGER_VERSION | typeof DATASET_LEDGER_VERSION = LEDGER_VERSION): LedgerRow[] {
    const out: LedgerRow[] = [];
    const groups = [...this.groups.values()]
      .filter((g) => g.band !== "other" && LEDGER_MODES.includes(g.mode))
      .sort((a, b) => bandOrder(a.band) - bandOrder(b.band) || cmp(a.mode, b.mode));
    for (const g of groups) {
      const senders = new Set<string>(), receivers = new Set<string>();
      for (const [where, c] of g.cells) {
        const [from, to] = where.split(" ") as [string, string];
        if (c.senders.size >= FLOOR) senders.add(from);
        if (c.receivers.size >= FLOOR) receivers.add(to);
      }
      for (const from of [...senders].sort(cmp)) {
        for (const to of [...receivers].sort(cmp)) {
          if (from === to && v !== DATASET_LEDGER_VERSION) continue;
          const c = g.cells.get(`${from} ${to}`);
          out.push({ v, hour: this.hour, band: g.band, mode: g.mode, from, to, open: c && enough(c) ? 1 : 0 });
        }
      }
    }
    return out;
  }
}

/** CSV with a header line, one line a row. */
export function ledgerCsv(rows: LedgerRow[]): string {
  return [LEDGER_COLUMNS.join(","), ...rows.map((r) => LEDGER_COLUMNS.map((k) => r[k]).join(","))].join("\n") + "\n";
}

function tally(c: Cell, sender: string, receiver: string, pair: string, snrDb: number): void {
  c.reports++;
  count(c.senders, sender);
  count(c.receivers, receiver);
  c.pairs.add(pair);
  if (Number.isFinite(snrDb)) {
    const db = Math.round(snrDb);
    c.snr.set(db, (c.snr.get(db) ?? 0) + 1);
  }
}

function merge(into: Stations, c: Stations): void {
  for (const [s, n] of c.senders) count(into.senders, s, n);
  for (const [r, n] of c.receivers) count(into.receivers, r, n);
}

/** At least FLOOR stations on each side, and none of them with more than DOMINANCE of the reports. */
const enough = (c: Stations) => side(c.senders) && side(c.receivers);
function side(m: Map<string, number>): boolean {
  if (m.size < FLOOR) return false;
  let total = 0, top = 0;
  for (const n of m.values()) {
    total += n;
    if (n > top) top = n;
  }
  return top <= DOMINANCE * total;
}
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Nearest-rank 10th, 50th and 90th percentiles of a histogram; null for each if it is empty. */
function spread(hist: Map<number, number>): [number | null, number | null, number | null] {
  const n = [...hist.values()].reduce((a, b) => a + b, 0);
  if (n === 0) return [null, null, null];
  const sorted = [...hist].sort(([a], [b]) => a - b);
  const at = (p: number) => {
    const rank = Math.max(1, Math.ceil(p * n));
    let seen = 0;
    for (const [db, k] of sorted) if ((seen += k) >= rank) return db;
    return sorted.at(-1)![0];
  };
  return [at(0.1), at(0.5), at(0.9)];
}

/** CSV with a header line, one line a row; an empty field where a spread has no SNR. */
export function summaryCsv(rows: SummaryRow[]): string {
  const line = (r: SummaryRow) => SUMMARY_COLUMNS.map((k) => r[k] ?? "").join(",");
  return [SUMMARY_COLUMNS.join(","), ...rows.map(line)].join("\n") + "\n";
}
