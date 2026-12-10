// Recent spots on every band the bridge takes, and the capture kept for offline modelling.
// The hot store answers "who heard this station lately?" from memory. It keeps 25 minutes
// because PSKReporter passes on a given receiver's report of a given sender at most once
// in 20: a shorter window would miss receivers that are still hearing the station.
// The capture is one gzip row of spots per batch.

import { base } from "./gate0";
import { cell, hearsYou, summarise, type Curves, type Heard, type Summary } from "./live-score";
import { SCORED_BANDS, SCORED_MODES } from "./score-curves";
import type { Spot } from "./spot";

export interface CaptureRows {
  /** Writes a row at `at`, or the first free millisecond after it; returns where it went. */
  insert(at: number, spots: number, data: Uint8Array): number;
  oldest(): { at: number; bytes: number } | undefined;
  delete(at: number): void;
  totalBytes(): number;
  /** The first row written after `at`. */
  after(at: number): { at: number; data: Uint8Array } | undefined;
}

/** The capture rows in a Durable Object's SQLite storage. */
export function captureRows(sql: SqlStorage): CaptureRows {
  sql.exec("CREATE TABLE IF NOT EXISTS capture (at INTEGER PRIMARY KEY, spots INTEGER, data BLOB)");
  return {
    insert: (at, spots, data) => {
      // Never over another row: two batches on one millisecond would lose the first.
      while (sql.exec("SELECT 1 FROM capture WHERE at = ?", at).toArray().length > 0) at++;
      // Exactly the bytes of `data`, which is what the running total counts.
      sql.exec("INSERT INTO capture (at, spots, data) VALUES (?, ?, ?)", at, spots, data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
      return at;
    },
    oldest: () => sql.exec<{ at: number; bytes: number }>("SELECT at, LENGTH(data) AS bytes FROM capture ORDER BY at LIMIT 1").toArray()[0],
    delete: (at) => void sql.exec("DELETE FROM capture WHERE at = ?", at),
    totalBytes: () => sql.exec<{ n: number }>("SELECT COALESCE(SUM(LENGTH(data)), 0) AS n FROM capture").one().n,
    after: (at) => {
      const r = sql.exec<{ at: number; data: ArrayBuffer }>("SELECT at, data FROM capture WHERE at > ? ORDER BY at LIMIT 1", at).toArray()[0];
      return r && { at: r.at, data: new Uint8Array(r.data) };
    },
  };
}

export interface BandStoreOptions {
  now: () => number;
  rows: CaptureRows;
  maxBytes: number;
  /**
   * The most spots held in memory. Past it the oldest go early. Default 1,000,000, about
   * 43 MB of the 128 MB one object may use. The busiest 25 minutes measured on 2026-12-04,
   * a weekday, held 1,050,000. It was 1,500,000 for three hours on 2026-12-05: the object
   * then restarted twice while score requests were being answered.
   */
  maxHotSpots?: number;
  /** The most spots in one capture row. Default 20,000, to stay well under the row size limit. */
  maxRowSpots?: number;
  /** How many callsigns and locators may be remembered before unused ones are dropped. */
  maxNames?: number;
  /**
   * A second, long-term home for each capture row, if there is one. It is not waited
   * for, and its failures cost the archive a row and the capture nothing.
   */
  archive?: (at: number, data: Uint8Array) => Promise<unknown>;
  onEvent(kind: string, detail: string): void;
}

/**
 * How old the batch a band's picture was built after may be before the picture gives no
 * scores (decision 147): with the feed down nothing is added, so nothing is forgotten either.
 */
const STALE_MS = 90_000;
/** The longest a score call waits for a reload; past it the call gets no scores, never a part-loaded answer. */
const RELOAD_WAIT_MS = 10_000;
const LOCATOR = /^[A-R]{2}\d{2}/i;

export const HOT_MS = 25 * 60_000;
const KEEP_MS = 7 * 24 * 3600_000;

/**
 * Text that repeats across spots, held once and referred to by number. `drop` forgets
 * everything not in use and returns how the old numbers map to the new.
 */
class Names {
  private ids = new Map<string, number>();
  private list: string[] = [];

  get size(): number {
    return this.list.length;
  }
  id(name: string): number {
    let id = this.ids.get(name);
    if (id === undefined) {
      id = this.list.length;
      this.list.push(name);
      this.ids.set(name, id);
    }
    return id;
  }
  find(name: string): number | undefined {
    return this.ids.get(name);
  }
  name(id: number): string {
    return this.list[id]!;
  }
  keepOnly(used: Uint8Array): Uint32Array {
    const remap = new Uint32Array(this.list.length);
    const kept: string[] = [];
    this.ids.clear();
    this.list.forEach((name, old) => {
      if (!used[old]) return;
      remap[old] = kept.length;
      this.ids.set(name, kept.length);
      kept.push(name);
    });
    this.list = kept;
    return remap;
  }
}

export class BandStore {
  // The hot store is a fixed block of columns, reused in a circle: about 43 bytes a spot,
  // where a spot held as an object costs about 220. `first` is the oldest spot held and
  // `count` how many follow it, in arrival order.
  private size: number;
  private first = 0;
  private count = 0;
  private sender: Uint32Array;
  private receiver: Uint32Array;
  private senderGrid: Uint32Array;
  private receiverGrid: Uint32Array;
  private senderDxcc: Uint16Array;
  private receiverDxcc: Uint16Array;
  private freqHz: Float64Array;
  private rxTime: Uint32Array;
  private arrivedS: Uint32Array;
  private snrDb: Int8Array;
  private band: Uint8Array;
  private mode: Uint8Array;
  /** Callsigns and locators. */
  private names = new Names();
  /** Bands and modes: a handful, never dropped. */
  private kinds = new Names();
  private nameLimit: number;

  private captureBytes: number;
  private saidFull = false;
  private archiveFailing = false;
  private saidTrimmed = false;
  private maxRowSpots: number;
  /**
   * One picture per scored band and mode, built after each batch and never on a request
   * (decision 145), with the time of the batch it was built after. Each is replaced whole.
   */
  private pictures = new Map<string, { asOf: number; summary: Omit<Summary, "pairs"> }>();
  /** Settles once a reload and the pictures built from it are done: calls wait for it (decision 146). */
  private ready: Promise<void> = Promise.resolve();
  /** For the timing log: how many pictures the last build made, and from how many reports. */
  lastBuild = { pictures: 0, reports: 0 };

  constructor(private o: BandStoreOptions) {
    this.captureBytes = o.rows.totalBytes();
    this.maxRowSpots = o.maxRowSpots ?? 20_000;
    this.nameLimit = o.maxNames ?? 600_000;
    const n = (this.size = o.maxHotSpots ?? 1_000_000);
    this.sender = new Uint32Array(n);
    this.receiver = new Uint32Array(n);
    this.senderGrid = new Uint32Array(n);
    this.receiverGrid = new Uint32Array(n);
    this.senderDxcc = new Uint16Array(n);
    this.receiverDxcc = new Uint16Array(n);
    this.freqHz = new Float64Array(n);
    this.rxTime = new Uint32Array(n);
    this.arrivedS = new Uint32Array(n);
    this.snrDb = new Int8Array(n);
    this.band = new Uint8Array(n);
    this.mode = new Uint8Array(n);
  }

  /**
   * Refills the hot store from the capture after a restart, one row at a time: 25 minutes
   * of rows read and parsed at once can be more than the object may use. Then builds the
   * pictures, dated by the newest row. Calls made meanwhile wait for both, so none is
   * answered from a part-loaded store; a failed reload still builds from what it got. The
   * promise rejects with the reload's or the build's error, for the log; calls still go on.
   */
  load(): Promise<void> {
    let newest = 0;
    const reload = Promise.resolve().then(async () => {
      for (let row = this.o.rows.after(this.o.now() - HOT_MS - 1); row; row = this.o.rows.after(row.at)) {
        for (const spot of await gunzipSpots(row.data)) this.hold(spot, row.at);
        newest = row.at;
      }
    });
    const built = reload.catch(() => {}).then(() => this.build(newest));
    this.ready = built.catch(() => {});
    return built.then(() => reload);
  }

  /**
   * `handedAt` is when the bridge handed the batch on: the pictures are dated by it, so a
   * batch that waited in the queue does not look fresher than it is.
   */
  async add(spots: Spot[], handedAt = this.o.now()): Promise<void> {
    const now = this.o.now();
    for (const spot of spots) this.hold(spot, now);
    this.forget(now);
    // Rows are keyed by time, so the parts of a split batch take successive milliseconds.
    for (let i = 0, next = now; i * this.maxRowSpots < spots.length; i++) {
      const part = spots.slice(i * this.maxRowSpots, (i + 1) * this.maxRowSpots);
      const data = await gzip(new TextEncoder().encode(part.map((s) => JSON.stringify(s)).join("\n")));
      const at = this.o.rows.insert(next, part.length, data);
      next = at + 1;
      this.captureBytes += data.length;
      this.o.archive?.(at, data).then(
        () => void (this.archiveFailing = false),
        (e) => {
          if (!this.archiveFailing) this.o.onEvent("archive-failed", e instanceof Error ? e.message : String(e));
          this.archiveFailing = true;
        },
      );
    }
    if (spots.length > 0) this.trim(now);
    await this.build(handedAt);
  }

  /**
   * Reports of `call` as sender and as receiver, received in the last `minutes`, newest
   * first. `band` narrows it to one band, written as the feed writes it: "20m".
   */
  heard(call: string, minutes: number, band?: string) {
    const key = call.toUpperCase();
    const since = this.o.now() / 1000 - minutes * 60;
    const id = this.names.find(key);
    const bandId = band === undefined ? undefined : (this.kinds.find(band) ?? -1);
    const asSender: number[] = [];
    const asReceiver: number[] = [];
    if (id !== undefined) {
      // A plain pass over the columns: a million rows take about a millisecond, so there
      // is no index to keep in step.
      for (let k = 0; k < this.count; k++) {
        const i = (this.first + k) % this.size;
        if (this.rxTime[i]! < since || (bandId !== undefined && this.band[i] !== bandId)) continue;
        if (this.sender[i] === id) asSender.push(i);
        if (this.receiver[i] === id) asReceiver.push(i);
      }
    }
    const newestFirst = (a: number, b: number) => this.rxTime[b]! - this.rxTime[a]!;
    const common = (i: number) => ({
      band: this.kinds.name(this.band[i]!), mode: this.kinds.name(this.mode[i]!),
      snrDb: this.snrDb[i]!, freqHz: this.freqHz[i]!, rxTime: this.rxTime[i]!,
    });
    return {
      call: key,
      minutes,
      heardBy: asSender.sort(newestFirst).map((i) => ({
        receiverCall: this.names.name(this.receiver[i]!), receiverGrid: this.names.name(this.receiverGrid[i]!),
        receiverDxcc: this.receiverDxcc[i]!, ...common(i),
      })),
      heardStations: asReceiver.sort(newestFirst).map((i) => ({
        senderCall: this.names.name(this.sender[i]!), senderGrid: this.names.name(this.senderGrid[i]!),
        senderDxcc: this.senderDxcc[i]!, ...common(i),
      })),
    };
  }

  /**
   * For each of `targets`, how likely it is to decode `me` on that band and mode, and on
   * what basis, from the band's picture of the latest batch; null where there is nothing to
   * go on, and for every target when that batch is more than 90 seconds old, or when a
   * reload under way has not settled within 10 seconds.
   */
  async hearsYou(curves: Curves, me: { call: string; grid: string }, band: string, mode: string, targets: string[]) {
    if (!(await settlesWithin(this.ready, RELOAD_WAIT_MS))) return targets.map(() => null);
    if (!LOCATOR.test(me.grid)) return targets.map(() => null);
    const held = this.pictures.get(`${band} ${mode}`);
    const summary = held && this.o.now() - held.asOf <= STALE_MS ? held.summary : undefined;
    // The picture is keyed by base callsign (K1ABC/P is K1ABC), so the asked calls are too.
    const call = base(me.call.toUpperCase());
    return targets.map((dx) => (summary ? hearsYou(summary, curves, { call, cell: cell(me.grid) }, base(dx.toUpperCase())) : null));
  }

  /**
   * Builds the picture of each scored band and mode the store has seen, dated `asOf`. It
   * yields after each band, so calls waiting meanwhile run; a call reads one band, whose
   * picture is replaced whole, so it never sees half a build.
   */
  private async build(asOf: number): Promise<void> {
    let pictures = 0, reports = 0;
    for (const band of SCORED_BANDS) {
      for (const mode of SCORED_MODES) {
        const bandId = this.kinds.find(band), modeId = this.kinds.find(mode);
        if (bandId === undefined || modeId === undefined) continue;
        const built = this.summary(bandId, modeId);
        this.pictures.set(`${band} ${mode}`, { asOf, summary: built.summary });
        pictures++;
        reports += built.reports;
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    this.lastBuild = { pictures, reports };
  }

  private summary(bandId: number, modeId: number): { summary: Omit<Summary, "pairs">; reports: number } {
    const self = this;
    let reports = 0;
    // A locator's area is worked out once, not for each of the reports that carry it.
    const cells = new Map<number, string | null>();
    const cellOf = (gridId: number) => {
      let c = cells.get(gridId);
      if (c === undefined) {
        const grid = self.names.name(gridId);
        cells.set(gridId, (c = LOCATOR.test(grid) ? cell(grid) : null));
      }
      return c;
    };
    // A station is its base callsign here: its home and portable reports are one station.
    // No table of them: most calls have no slash and are passed through as held.
    const baseOf = (nameId: number) => {
      const name = self.names.name(nameId);
      return name.includes("/") ? base(name) : name;
    };
    function* rows(): Generator<Heard> {
      for (let k = 0; k < self.count; k++) {
        const i = (self.first + k) % self.size;
        if (self.band[i] !== bandId || self.mode[i] !== modeId) continue;
        const senderCell = cellOf(self.senderGrid[i]!), receiverCell = cellOf(self.receiverGrid[i]!);
        if (senderCell === null || receiverCell === null) continue;
        reports++;
        yield { sender: baseOf(self.sender[i]!), receiver: baseOf(self.receiver[i]!), senderCell, receiverCell };
      }
    }
    // The list of pairs is the bulk of a summary and is never read here, so it is not made.
    const { pairs: _, ...summary } = summarise(rows(), false);
    return { summary, reports };
  }

  /**
   * The reports held, by band as `label` names it, with how many distinct senders and
   * receivers each has; most reports first. One pass over the columns, with one word of
   * flags per callsign for each role (bit g: seen in group g), so the memory is fixed at
   * 8 bytes a callsign whatever the traffic. `label` may give at most 32 names. Only
   * counts leave.
   */
  bandCounts(label: (band: string) => string) {
    const names: string[] = [];
    const group = new Map<number, number>();
    const reports: number[] = [], senders: number[] = [], receivers: number[] = [];
    const sent = new Uint32Array(this.names.size), heard = new Uint32Array(this.names.size);
    for (let k = 0; k < this.count; k++) {
      const i = (this.first + k) % this.size;
      let g = group.get(this.band[i]!);
      if (g === undefined) {
        const name = label(this.kinds.name(this.band[i]!));
        g = names.indexOf(name);
        if (g < 0) {
          if (names.length === 32) throw new Error("bandCounts: more than 32 band names");
          g = names.push(name) - 1;
          reports[g] = senders[g] = receivers[g] = 0;
        }
        group.set(this.band[i]!, g);
      }
      const bit = 1 << g;
      reports[g]!++;
      if (!(sent[this.sender[i]!]! & bit)) {
        sent[this.sender[i]!]! |= bit;
        senders[g]!++;
      }
      if (!(heard[this.receiver[i]!]! & bit)) {
        heard[this.receiver[i]!]! |= bit;
        receivers[g]!++;
      }
    }
    return names
      .map((band, g) => ({ band, reports: reports[g]!, senders: senders[g]!, receivers: receivers[g]! }))
      .sort((a, b) => b.reports - a.reports);
  }

  stats() {
    return {
      hotSpots: this.count,
      hotOldest: this.count > 0 ? this.arrivedS[this.first]! * 1000 : null,
      names: this.names.size,
      captureBytes: this.captureBytes,
      captureOldest: this.o.rows.oldest()?.at ?? null,
    };
  }

  private hold(spot: Spot, arrivedAt: number): void {
    if (this.count === this.size) {
      if (!this.saidTrimmed) {
        this.saidTrimmed = true;
        this.o.onEvent("hot-trimmed", `more than ${this.size} spots in 25 minutes; the oldest are leaving early`);
      }
      this.first = (this.first + 1) % this.size;
      this.count--;
    }
    const i = (this.first + this.count++) % this.size;
    this.sender[i] = this.names.id(String(spot.senderCall).toUpperCase());
    this.receiver[i] = this.names.id(String(spot.receiverCall).toUpperCase());
    this.senderGrid[i] = this.names.id(String(spot.senderGrid ?? ""));
    this.receiverGrid[i] = this.names.id(String(spot.receiverGrid ?? ""));
    this.senderDxcc[i] = spot.senderDxcc;
    this.receiverDxcc[i] = spot.receiverDxcc;
    this.freqHz[i] = spot.freqHz;
    this.rxTime[i] = spot.rxTime;
    this.arrivedS[i] = Math.floor(arrivedAt / 1000);
    this.snrDb[i] = Math.max(-128, Math.min(127, Math.round(spot.snrDb)));
    this.band[i] = this.kinds.id(String(spot.band));
    this.mode[i] = this.kinds.id(String(spot.mode));
  }

  private forget(now: number): void {
    while (this.count > 0 && now - this.arrivedS[this.first]! * 1000 >= HOT_MS) {
      this.first = (this.first + 1) % this.size;
      this.count--;
    }
    if (this.names.size > this.nameLimit) this.dropUnusedNames();
  }

  private dropUnusedNames(): void {
    const columns = [this.sender, this.receiver, this.senderGrid, this.receiverGrid];
    const used = new Uint8Array(this.names.size);
    for (let k = 0; k < this.count; k++) {
      const i = (this.first + k) % this.size;
      for (const c of columns) used[c[i]!] = 1;
    }
    const remap = this.names.keepOnly(used);
    for (let k = 0; k < this.count; k++) {
      const i = (this.first + k) % this.size;
      for (const c of columns) c[i] = remap[c[i]!]!;
    }
    // If nearly everything is still in use, wait for the table to double before trying again.
    this.nameLimit = Math.max(this.o.maxNames ?? 600_000, this.names.size * 2);
  }

  private trim(now: number): void {
    for (let r = this.o.rows.oldest(); r; r = this.o.rows.oldest()) {
      const old = now - r.at > KEEP_MS;
      const full = this.captureBytes > this.o.maxBytes;
      if (!old && !full) break;
      if (full && !old && !this.saidFull) {
        this.saidFull = true;
        this.o.onEvent("capture-full", `over ${this.o.maxBytes} bytes; dropping the oldest spots from ${new Date(r.at).toISOString()}`);
      }
      this.o.rows.delete(r.at);
      this.captureBytes -= r.bytes;
    }
  }
}

/** Whether `p` settles within `ms`. */
async function settlesWithin(p: Promise<void>, ms: number): Promise<boolean> {
  let late!: (settled: boolean) => void;
  const lateness = new Promise<boolean>((r) => (late = r));
  const timer = setTimeout(() => late(false), ms);
  try {
    return await Promise.race([p.then(() => true), lateness]);
  } finally {
    clearTimeout(timer);
  }
}

async function pipe(bytes: Uint8Array, through: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(through);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const gzip = (bytes: Uint8Array) => pipe(bytes, new CompressionStream("gzip"));

export async function gunzipSpots(data: Uint8Array): Promise<Spot[]> {
  const text = new TextDecoder().decode(await pipe(data, new DecompressionStream("gzip")));
  return text.split("\n").map((line) => JSON.parse(line) as Spot);
}
