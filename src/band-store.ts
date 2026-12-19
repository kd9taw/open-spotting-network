// Recent spots on every band the bridge takes, and the capture kept for offline modelling.
// The hot store answers "who heard this station lately?" from memory. Its pictures read 25
// minutes because PSKReporter passes on a given receiver's report of a given sender at most
// once in 20: a shorter window would miss receivers that are still hearing the station. It
// holds 30 minutes, which score version 1's spot inputs read (src/score-inputs.ts), and the
// latest locator of each station for two hours, for the dx's place.
// The capture is one gzip row of spots per batch. Each spot is held under its row's second,
// so replaying the capture through this class gives the window the server held.

import { NOW_BANDS, fieldIndex, stationId } from "./bands";
import { HEARD_WINDOW_S, type EntityHeard, type HeardTally } from "./dxcc";
import { base } from "./gate0";
import { cell, hearsYou, summarise, type Curves, type Heard, type Summary } from "./live-score";
import { SCORED_BANDS, SCORED_MODES } from "./score-curves";
import { DX_SNR_S, INPUT_BANDS, INPUT_MODES, MISSING, PLACE_S, WINDOW_S, median, place, spotInputs, squareId, type DxSpots, type OperatorSpots, type Seen, type SpotInputs } from "./score-inputs";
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

/** One saved copy of the place table, replaced whole each time. */
export interface PlaceSnapshot {
  read(): Uint8Array | undefined;
  write(data: Uint8Array): void;
}

export interface BandStoreOptions {
  now: () => number;
  rows: CaptureRows;
  maxBytes: number;
  /**
   * The most spots held in memory. Past it the oldest go early, and the window reports itself
   * short. Default 1,400,000, about 60 MB of the 128 MB one object may use: the busiest 30
   * minutes in the capture to 2026-12-12 held 1,277,000. It was 1,500,000 for three hours on
   * 2026-12-05: the object then restarted twice while score requests were being answered.
   */
  maxHotSpots?: number;
  /**
   * The fewest spots any 5 minutes of the score window may hold before it reports itself short:
   * the feed was silent or nearly so. Default 5,000. In the capture of 4 to 19 December 2026
   * the quietest 5 minutes of any such window held 18,581, on the 4th, and 43,925 from the 5th on;
   * the middle one held about 120,000, all bands and hours; in the outage of 17 December, 1,054 at most.
   */
  quietSpots?: number;
  /** The most spots in one capture row. Default 20,000, to stay well under the row size limit. */
  maxRowSpots?: number;
  /** How many callsigns and locators may be remembered before unused ones are dropped. */
  maxNames?: number;
  /**
   * A second, long-term home for each capture row, if there is one. It is not waited
   * for, and its failures cost the archive a row and the capture nothing.
   */
  archive?: (at: number, data: Uint8Array) => Promise<unknown>;
  /**
   * Where the place table is saved every 5 minutes, so a reload reads the last 30 minutes of
   * the capture and not two hours (5 to 6 s of CPU at the 2026-12-04 peak here, not 17 to 18).
   */
  snapshot?: PlaceSnapshot;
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
const FIELD = /^[A-R]{2}/i;
const KEEP_MS = 7 * 24 * 3600_000;
/**
 * Seconds kept past the window. A request may be asked at a second just before the newest
 * row's: the rows of a split batch take successive milliseconds, so they can straddle one.
 */
const SLACK_S = 5;
/** The stretch of the window that is too quiet under quietSpots. */
const QUIET_S = 300;
/** How often the place table is saved, in row time. */
const SNAPSHOT_MS = 5 * 60_000;

/** A station's latest locator in one role, with the millisecond of its row, which the snapshot needs. */
type Place = Seen & { at: number };

/** A station as the picture and the inputs know it: its base callsign (K1ABC/P is K1ABC). */
const stationOf = (name: string) => (name.includes("/") ? base(name) : name);

/**
 * Whether the window may be scored from: ready; cold (a reload not settled, or not every row
 * of the last two hours known); short (the ring dropped a spot still inside the window, or the
 * feed was silent or nearly so for 5 minutes of it: BandStoreOptions.quietSpots); or stale (the
 * newest row is more than 90 seconds old).
 */
export type WindowState = "ready" | "cold" | "short" | "stale";
type Sent = Pick<DxSpots, "sentSnr15" | "receivers30">;
type InputsAsk = { at: number; call: string; band: string; targets: string[] };
export type WindowInputs = { state: WindowState; row: number | null; inputs: (SpotInputs | null)[] };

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
  // The hot store is a fixed block of columns, reused in a circle: 43 bytes a spot, where a
  // spot held as an object costs about 220. `first` is the oldest spot held and `count` how
  // many follow it, in arrival order. `held` counts every spot ever held, so a spot's number
  // is `held - count` for the oldest; `hotFrom` is the number of the first spot the pictures
  // read.
  private size: number;
  private first = 0;
  private count = 0;
  private held = 0;
  private hotFrom = 0;
  private sender: Uint32Array;
  private receiver: Uint32Array;
  private senderGrid: Uint32Array;
  private receiverGrid: Uint32Array;
  private senderDxcc: Uint16Array;
  private receiverDxcc: Uint16Array;
  private freqHz: Float64Array;
  private rxTime: Uint32Array;
  /** The second of the capture row the spot came in. */
  private arrivedS: Uint32Array;
  private snrDb: Int8Array;
  private band: Uint8Array;
  private mode: Uint8Array;
  /** How many spots back the same station's spot before it is, as sender; 0 for its first. With `lastSent`, eachSent's way through the ring. */
  private sentBack: Uint32Array;
  /** The number of the latest spot each station (a base callsign) sent. */
  private lastSent = new Map<string, number>();
  /** What each station sent in the window, as far as it was asked for (sentIn). */
  private sentOf: { window: string; of: Map<string, Sent> } = { window: "", of: new Map() };
  /** How many spots eachSent has read in all, for the tests: the requests' work. */
  sentSpotsRead = 0;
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
  private quietSpots: number;
  /**
   * One picture per scored band and mode, built after each batch and never on a request
   * (decision 145), with the time of the batch it was built after. Each is replaced whole.
   */
  private pictures = new Map<string, { asOf: number; summary: Omit<Summary, "pairs"> }>();
  /** Settles once a reload and the pictures built from it are done: calls wait for it (decision 146). */
  private ready: Promise<void> = Promise.resolve();
  /** For the timing log: how many pictures the last build made, and from how many reports. */
  lastBuild = { pictures: 0, reports: 0 };
  /** Each station's latest locator as sender and as receiver, from FT8 and FT4 spots on the input bands. */
  private places = new Map<string, [Place | undefined, Place | undefined]>();
  /** The row time of the last snapshot tried. */
  private savedAt = -Infinity;
  private prunedAt = 0;
  /** The newest capture row taken. */
  private newestRow: number | null = null;
  /** Every capture row from this time on has been taken; Infinity until one has. */
  private knownFrom = Infinity;
  /** The second of the newest spot the ring dropped for room. */
  private shortUntil = -Infinity;
  // For `dxccHeard` only, in ms. `through`: every report handed on up to then is held.
  // `wholeFrom`: the first batch after the last hole between batches, or the last row reloaded. `missedAt`: see `missed`.
  private through = -Infinity;
  private wholeFrom = -Infinity;
  private missedAt = -Infinity;

  constructor(private o: BandStoreOptions) {
    this.captureBytes = o.rows.totalBytes();
    this.maxRowSpots = o.maxRowSpots ?? 20_000;
    this.quietSpots = o.quietSpots ?? 5_000;
    this.nameLimit = o.maxNames ?? 600_000;
    const n = (this.size = o.maxHotSpots ?? 1_400_000);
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
    this.sentBack = new Uint32Array(n);
  }

  /**
   * Refills the store from the capture after a restart, one row at a time: two hours of rows
   * read and parsed at once can be more than the object may use. The last 30 minutes go into
   * the ring, all two hours into the places; the pictures read the rows of the last 25
   * minutes, as they did before the ring held 30. With a usable place snapshot, the places
   * come from it and the rows after it, and only the last 30 minutes are read; the result is
   * the same. Then builds the pictures, dated by the newest row. Calls made meanwhile wait
   * for both, so none is answered from a part-loaded store; a failed reload still builds
   * from what it got, and leaves the window cold until two hours of rows have come since.
   * The promise rejects with the reload's or the build's error, for the log; calls still go on.
   */
  load(): Promise<void> {
    const reload = Promise.resolve().then(() => this.reload());
    const built = reload
      .then(
        // The rows do not say which batches were lost between them, so the record is called
        // whole only from the last one; the feed's next connection then moves that on.
        () => void (this.wholeFrom = this.through),
        () => {
          this.knownFrom = Infinity;
          this.through = -Infinity;
        },
      )
      .then(() => this.build(this.newestRow ?? 0));
    this.ready = built.catch(() => {});
    return built.then(() => reload);
  }

  /**
   * Takes the capture rows after the newest taken, up to the one at `upTo`; a store that has
   * taken none starts two hours back, as a reload does. This is how the capture is replayed:
   * the same rows through the same code give the window the server held. `hotAt` is for the
   * reload: the pictures start at the first row at or after it.
   */
  async follow(upTo: number, hotAt = Infinity): Promise<void> {
    const now = this.o.now();
    if (this.newestRow === null && this.knownFrom === Infinity) this.knownFrom = Math.max(now - PLACE_S * 1000, this.o.rows.oldest()?.at ?? now);
    await this.read(this.newestRow ?? now - PLACE_S * 1000 - 1, upTo, hotAt);
  }

  /** Takes the rows after `from` up to `upTo`. */
  private async read(from: number, upTo: number, hotAt: number): Promise<void> {
    let hot = false;
    for (let row = this.o.rows.after(from); row && row.at <= upTo; row = this.o.rows.after(row.at)) {
      if (!hot && row.at >= hotAt) {
        hot = true;
        this.hotFrom = this.held;
      }
      this.take(row.at, await gunzipSpots(row.data));
      this.reached(row.at);
    }
    // No row in the last 25 minutes: the pictures read nothing.
    if (!hot && hotAt !== Infinity) this.hotFrom = this.held;
  }

  /**
   * The reload: from the place snapshot if it is usable, otherwise all two hours. The places
   * then hold exactly what two hours of rows would give: the snapshot's, updated by the rows
   * after it, less every role last seen in a row before the two hours.
   */
  private async reload(): Promise<void> {
    const now = this.o.now(), cut = now - PLACE_S * 1000;
    const knownFrom = Math.max(cut, this.o.rows.oldest()?.at ?? now);
    const snap = this.o.snapshot && (await this.readSnapshot(cut, knownFrom));
    if (!snap) return this.follow(Infinity, now - HOT_MS);
    this.knownFrom = knownFrom;
    this.places = snap.places;
    // The ring's rows, and any between the snapshot's and them. Rows the snapshot already
    // holds are taken again, in order, which leaves its places as they were.
    const ringFrom = (Math.floor(now / 1000) - WINDOW_S - SLACK_S + 1) * 1000;
    await this.read(Math.min(snap.row, ringFrom - 1), Infinity, now - HOT_MS);
    for (const [key, p] of this.places) {
      if (p[0] && p[0].at < cut) p[0] = undefined;
      if (p[1] && p[1].at < cut) p[1] = undefined;
      if (!p[0] && !p[1]) this.places.delete(key);
    }
  }

  /**
   * The saved place table, if it can stand in for the rows up to its own: it reads whole,
   * its row is inside the two hours and still in the capture, and it had known every row
   * since `knownFrom`. Otherwise undefined, and an event saying why.
   */
  private async readSnapshot(cut: number, knownFrom: number): Promise<{ row: number; places: BandStore["places"] } | undefined> {
    const unusable = (why: string) => void this.o.onEvent("full-reload", `place snapshot ${why}; reading two hours of the capture`);
    try {
      const data = this.o.snapshot!.read();
      if (!data) return unusable("missing");
      const got: unknown = JSON.parse(new TextDecoder().decode(await pipe(data, new DecompressionStream("gzip"))));
      const snap = got as { v: unknown; row: unknown; knownFrom: unknown; places: unknown };
      const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
      const role = (at: unknown, square: unknown): Place | undefined => {
        if (at === null && square === null) return undefined;
        if (!num(at) || !num(square)) throw new Error("bad entry");
        return { s: Math.floor(at / 1000), square, at };
      };
      if (snap?.v !== 1 || !num(snap.row) || !num(snap.knownFrom) || !Array.isArray(snap.places)) throw new Error("bad shape");
      const places: BandStore["places"] = new Map();
      for (const e of snap.places as unknown[][]) {
        if (!Array.isArray(e) || typeof e[0] !== "string") throw new Error("bad entry");
        places.set(e[0], [role(e[1], e[2]), role(e[3], e[4])]);
      }
      if (snap.row < cut) return unusable(`stale (${new Date(snap.row).toISOString()})`);
      if (snap.knownFrom > knownFrom) return unusable("started after the capture's two hours");
      if (this.o.rows.after(snap.row - 1)?.at !== snap.row) return unusable("row not in the capture");
      return { row: snap.row, places };
    } catch (e) {
      return unusable(`unreadable (${e instanceof Error ? e.message : String(e)})`);
    }
  }

  /** Saves the place table, as of the newest row, for the next reload. A failure costs that reload time, nothing else. */
  private async saveSnapshot(): Promise<void> {
    const places: unknown[] = [];
    for (const [key, [a, b]] of this.places) places.push([key, a?.at ?? null, a?.square ?? null, b?.at ?? null, b?.square ?? null]);
    const text = JSON.stringify({ v: 1, row: this.newestRow, knownFrom: this.knownFrom, places });
    try {
      this.o.snapshot!.write(await gzip(new TextEncoder().encode(text)));
    } catch (e) {
      this.o.onEvent("snapshot-failed", e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * `handedAt` is when the bridge handed the batch on: the pictures are dated by it, so a
   * batch that waited in the queue does not look fresher than it is.
   */
  async add(spots: Spot[], handedAt = this.o.now()): Promise<void> {
    const now = this.o.now();
    // Rows are keyed by time, so the parts of a split batch take successive milliseconds.
    // Each part is held once its row is written, under that row's time.
    for (let i = 0, next = now; i * this.maxRowSpots < spots.length; i++) {
      const part = spots.slice(i * this.maxRowSpots, (i + 1) * this.maxRowSpots);
      const data = await gzip(new TextEncoder().encode(part.map((s) => JSON.stringify(s)).join("\n")));
      const at = this.o.rows.insert(next, part.length, data);
      this.take(at, part);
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
    this.forget(now);
    if (spots.length > 0) {
      this.reached(handedAt);
      this.trim(now);
    }
    if (this.o.snapshot && this.newestRow !== null && this.knownFrom !== Infinity && now - this.savedAt >= SNAPSHOT_MS) {
      this.savedAt = now;
      await this.saveSnapshot();
    }
    // The pictures read the spots that arrived in the last 25 minutes.
    let lo = 0, hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (now - this.arrivedS[(this.first + mid) % this.size]! * 1000 >= HOT_MS) lo = mid + 1;
      else hi = mid;
    }
    this.hotFrom = this.held - this.count + lo;
    await this.build(handedAt);
  }

  /** Whether any 5 minutes of the window before `Ti`, taken a minute apart, held under quietSpots, all bands and modes. */
  private quiet(Ti: number): boolean {
    const ends = Array.from({ length: WINDOW_S / 60 + 1 }, (_, m) => this.numberAfter(Ti - WINDOW_S + m * 60)), stretch = QUIET_S / 60;
    return ends.some((n, m) => m >= stretch && n - ends[m - stretch]! < this.quietSpots);
  }

  /**
   * Score version 1's spot inputs (src/score-inputs.ts) for operator `call` and each of
   * `targets` on `band`, at second `at` (Ti): from the spots whose rows' seconds are in the
   * window before it, and each target's place. `row` is the newest capture row held, which
   * with Ti is all a replay needs to give the same answer. Inputs only when the window is
   * ready; a reload under way is waited for up to 10 seconds, as for "hears you".
   */
  async windowInputs(ask: InputsAsk): Promise<WindowInputs> {
    return this.inputsNow(ask, await this.settled());
  }

  /** Waits for a reload under way, at most `ms`: whether it is done. */
  settled(ms = RELOAD_WAIT_MS): Promise<boolean> {
    return settlesWithin(this.ready, ms);
  }

  /**
   * `windowInputs` for a caller that has waited for `settled` itself: all at once, so nothing
   * moves the ring meanwhile. While it runs the feed and every other request wait, so it never
   * reads the whole ring: until the window moves, a burst reads each asked station's spots once
   * between all its requests, and each request its operator's own.
   */
  inputsNow(ask: InputsAsk, settled: boolean): WindowInputs {
    const Ti = ask.at, row = this.newestRow;
    const state: WindowState = !settled || this.knownFrom > (Ti - PLACE_S + 1) * 1000 ? "cold"
      : this.shortUntil > Ti - WINDOW_S ? "short"
      : row === null || Ti * 1000 - row > STALE_MS ? "stale"
      : this.quiet(Ti) ? "short"
      : "ready";
    if (state !== "ready") return { state, row, inputs: ask.targets.map(() => null) };
    if (!INPUT_BANDS.has(ask.band)) return { state, row, inputs: ask.targets.map(() => ({ ...MISSING })) };

    // The window as numbers of spots: (Ti - 1800, Ti], and from where its last 900 seconds run.
    const from = this.numberAfter(Ti - WINDOW_S), from15 = this.numberAfter(Ti - DX_SNR_S), to = this.numberAfter(Ti);
    const window = `${from} ${from15} ${to}`;
    if (this.sentOf.window !== window) this.sentOf = { window, of: new Map() };
    // Only the spots the operator and the stations asked about sent are read, not the ring: what
    // a station reported of the operator is among the operator's.
    const snr: number[] = [], squares: OperatorSpots["squares"] = new Map(), heardMe = new Map<string, number[]>();
    this.eachSent(base(ask.call.toUpperCase()), ask.band, from, to, (i) => {
      const dB = this.snrDb[i]!, receiver = this.receiver[i]!, by = stationOf(this.names.name(receiver));
      snr.push(dB);
      const heard = heardMe.get(by);
      if (heard) heard.push(dB);
      else heardMe.set(by, [dB]);
      const square = squareId(this.names.name(this.receiverGrid[i]!));
      if (square === null) return;
      const at = squares.get(square);
      if (at) {
        at.best = Math.max(at.best, dB);
        at.receivers.add(receiver);
      } else squares.set(square, { best: dB, receivers: new Set([receiver]) });
    });
    const op: OperatorSpots = { snr: snr.length ? median(snr) : null, squares };
    return {
      state, row,
      inputs: ask.targets.map((t) => {
        const k = base(t.toUpperCase()), seen = this.places.get(k);
        return spotInputs(op, { place: place(seen?.[0], seen?.[1], Ti), heardMe: heardMe.get(k) ?? [], ...this.sentIn(k, ask.band, from, from15, to) });
      }),
    };
  }

  /** What `station` sent on `band` in the window: the same whoever asks, so worked out once for every request until the window moves. */
  private sentIn(station: string, band: string, from: number, from15: number, to: number): Sent {
    const key = `${station} ${band}`;
    let sent = this.sentOf.of.get(key);
    if (!sent) {
      const receivers = new Set<number>(), snr: number[] = [];
      this.eachSent(station, band, from, to, (i, n) => {
        receivers.add(this.receiver[i]!);
        if (n >= from15) snr.push(this.snrDb[i]!);
      });
      this.sentOf.of.set(key, (sent = { sentSnr15: snr.length ? median(snr) : null, receivers30: receivers.size }));
    }
    return sent;
  }

  /** The number of the first spot held that arrived after `second`. */
  private numberAfter(second: number): number {
    let lo = 0, hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.arrivedS[(this.first + mid) % this.size]! <= second) lo = mid + 1;
      else hi = mid;
    }
    return this.held - this.count + lo;
  }

  /** Each FT8 and FT4 spot `station` (a base callsign) sent on `band`, numbered from `from` up to `to`, newest first: its place in the ring and its number. */
  private eachSent(station: string, band: string, from: number, to: number, f: (i: number, n: number) => void): void {
    const bandId = this.kinds.find(band), modeIds = [...INPUT_MODES].map((m) => this.kinds.find(m)), oldest = this.held - this.count;
    for (let n = this.lastSent.get(station) ?? -1; n >= from; ) {
      const i = (this.first + n - oldest) % this.size;
      this.sentSpotsRead++;
      if (n < to && this.band[i] === bandId && modeIds.includes(this.mode[i]!)) f(i, n);
      const back = this.sentBack[i]!;
      if (back === 0) return;
      n -= back;
    }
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
      // is no index to keep in step. The 25 minutes the pictures read, as before the ring held 30.
      for (let k = this.hotStart(); k < this.count; k++) {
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

  /** Reports may have been lost up to now: the feed has just been connected, or a batch was dropped or not stored. */
  missed(): void {
    this.missedAt = this.o.now();
  }

  /** Every report handed on up to `at` is held; a hole of over STALE_MS before it means the record starts again. */
  private reached(at: number): void {
    if (at - this.through > STALE_MS) this.wholeFrom = at;
    this.through = at;
  }

  /**
   * Which DXCC entities receivers in each field heard in the last 25 minutes, by band, and when
   * last. One pass over the columns for all fields together, so its work does not grow with how
   * many ask; the bridge runs it at most once a minute. It does not yield: between yields a
   * batch could move the ring or renumber the names. Counted as in src/dxcc.ts: FT8 and FT4, the
   * 11 bands, entities 1 to 1023, and no report whose sender or receiver is in `withheld`
   * (station hashes). No figures while a reload is under way or the newest batch is over 90
   * seconds old.
   */
  async dxccHeard(withheld: ReadonlySet<number>): Promise<HeardTally> {
    const settled = await settlesWithin(this.ready, 0);
    if (!settled || this.through === -Infinity) return { state: "cold", asOf: null };
    const asOf = Math.floor(this.through / 1000), start = asOf - HEARD_WINDOW_S;
    if (this.o.now() - this.through > STALE_MS) return { state: "stale", asOf };

    // By the columns' own numbers: the band's place in NOW_BANDS, -1 off the list; and the modes counted.
    const bandOf = new Int8Array(256).fill(-1), counted = new Uint8Array(256);
    NOW_BANDS.forEach((b, i) => void (bandOf[this.kinds.find(b) ?? 256] = i));
    for (const m of INPUT_MODES) counted[this.kinds.find(m) ?? 256] = 1;
    // Each locator's field and each callsign's station, worked out once: -1 not yet, -2 not counted.
    const fieldOf = new Int16Array(this.names.size).fill(-1);
    const stations = new Float64Array(this.names.size).fill(-1);
    const stationAt = (id: number) => {
      let s = stations[id]!;
      if (s === -1) {
        const name = this.names.name(id), hash = stationId(name);
        stations[id] = s = !name || withheld.has(hash) ? -2 : hash;
      }
      return s;
    };
    // By field * 16 + band, then entity: the cell's place in the lists below, plus one.
    const places: (Uint32Array | undefined)[] = [];
    const last: number[] = [], receiver: number[] = [], several: boolean[] = [];
    for (let k = 0; k < this.count; k++) {
      const i = (this.first + k) % this.size;
      const heard = Math.min(this.rxTime[i]!, asOf), entity = this.senderDxcc[i]!;
      if (heard <= start || entity < 1 || entity > 1023 || !counted[this.mode[i]!]) continue;
      const band = bandOf[this.band[i]!]!;
      if (band < 0) continue;
      const grid = this.receiverGrid[i]!;
      let field = fieldOf[grid]!;
      if (field === -1) {
        const name = this.names.name(grid);
        fieldOf[grid] = field = FIELD.test(name) ? fieldIndex(name.toUpperCase()) : -2;
      }
      if (field === -2) continue;
      const r = stationAt(this.receiver[i]!);
      if (r === -2 || stationAt(this.sender[i]!) === -2) continue;
      const cells = (places[field * 16 + band] ??= new Uint32Array(1024));
      const c = cells[entity]! - 1;
      if (c < 0) {
        cells[entity] = last.push(heard);
        receiver.push(r);
        several.push(false);
      } else {
        if (heard > last[c]!) last[c] = heard;
        if (receiver[c] !== r) several[c] = true;
      }
    }
    const fields = new Map<number, EntityHeard[]>();
    places.forEach((cells, key) => {
      const field = key >> 4, of = fields.get(field) ?? [];
      fields.set(field, of);
      cells!.forEach((n, entity) => {
        if (n) of.push({ band: NOW_BANDS[key & 15]!, entity, last: last[n - 1]!, several: several[n - 1]! });
      });
    });
    // Whole from the latest of: the window's start, the last hole, the last loss, and the last report the ring had no room for.
    const whole = Math.max(Math.ceil(Math.max(this.wholeFrom, this.missedAt) / 1000), this.shortUntil + 1);
    return { state: "ready", asOf, since: Math.min(asOf, Math.max(start, whole)), fields };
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
      for (let k = self.hotStart(); k < self.count; k++) {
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
    for (let k = this.hotStart(); k < this.count; k++) {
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

  /** Where in the ring the pictures' 25 minutes begin. */
  private hotStart(): number {
    return Math.max(0, this.hotFrom - (this.held - this.count));
  }

  /** `hotSpots` and `hotOldest` are the pictures' 25 minutes; `ringSpots` the whole window held. */
  stats() {
    const hot = this.hotStart();
    return {
      hotSpots: this.count - hot,
      hotOldest: this.count > hot ? this.arrivedS[(this.first + hot) % this.size]! * 1000 : null,
      ringSpots: this.count,
      ringCapacity: this.size,
      places: this.places.size,
      names: this.names.size,
      captureBytes: this.captureBytes,
      captureOldest: this.o.rows.oldest()?.at ?? null,
    };
  }

  /**
   * Takes one capture row's spots, written at `at`: into the places, and into the ring
   * unless the row is already older than the window.
   */
  private take(at: number, spots: Spot[]): void {
    const s = Math.floor(at / 1000);
    this.newestRow = at;
    if (this.knownFrom === Infinity) this.knownFrom = at;
    const ring = s > Math.floor(this.o.now() / 1000) - WINDOW_S - SLACK_S;
    for (const spot of spots) {
      this.note(spot, at);
      if (ring) this.hold(spot, s);
    }
    this.forget(at);
  }

  /** Keeps the spot's locators as its stations' latest, if it is one the inputs read. */
  private note(spot: Spot, at: number): void {
    if (!INPUT_BANDS.has(spot.band) || !INPUT_MODES.has(spot.mode)) return;
    this.see(spot.senderCall, spot.senderGrid, 0, at);
    this.see(spot.receiverCall, spot.receiverGrid, 1, at);
  }

  private see(call: string, grid: string | undefined, role: 0 | 1, at: number): void {
    const square = squareId(String(grid ?? ""));
    if (square === null) return;
    const key = stationOf(String(call).toUpperCase());
    let p = this.places.get(key);
    if (!p) this.places.set(key, (p = [undefined, undefined]));
    const seen = p[role], s = Math.floor(at / 1000);
    if (seen) {
      seen.s = s;
      seen.square = square;
      seen.at = at;
    } else p[role] = { s, square, at };
  }

  private hold(spot: Spot, second: number): void {
    if (this.count === this.size) {
      if (!this.saidTrimmed) {
        this.saidTrimmed = true;
        this.o.onEvent("hot-trimmed", `more than ${this.size} spots in 30 minutes; the oldest are leaving early`);
      }
      this.shortUntil = Math.max(this.shortUntil, this.arrivedS[this.first]!);
      this.first = (this.first + 1) % this.size;
      this.count--;
    }
    const i = (this.first + this.count++) % this.size, n = this.held++;
    const sender = String(spot.senderCall).toUpperCase(), station = stationOf(sender);
    this.sentBack[i] = n - (this.lastSent.get(station) ?? n);
    this.lastSent.set(station, n);
    this.sender[i] = this.names.id(sender);
    this.receiver[i] = this.names.id(String(spot.receiverCall).toUpperCase());
    this.senderGrid[i] = this.names.id(String(spot.senderGrid ?? ""));
    this.receiverGrid[i] = this.names.id(String(spot.receiverGrid ?? ""));
    this.senderDxcc[i] = spot.senderDxcc;
    this.receiverDxcc[i] = spot.receiverDxcc;
    this.freqHz[i] = spot.freqHz;
    this.rxTime[i] = spot.rxTime;
    this.arrivedS[i] = second;
    this.snrDb[i] = Math.max(-128, Math.min(127, Math.round(spot.snrDb)));
    this.band[i] = this.kinds.id(String(spot.band));
    this.mode[i] = this.kinds.id(String(spot.mode));
  }

  /** Lets go of spots older than the window, and of places older than two hours, as of `now`. */
  private forget(now: number): void {
    const s = Math.floor(now / 1000);
    while (this.count > 0 && this.arrivedS[this.first]! <= s - WINDOW_S - SLACK_S) {
      this.first = (this.first + 1) % this.size;
      this.count--;
    }
    if (this.names.size > this.nameLimit) this.dropUnusedNames();
    if (s - this.prunedAt >= 60) {
      this.prunedAt = s;
      for (const [station, n] of this.lastSent) if (n < this.held - this.count) this.lastSent.delete(station);
      for (const [key, [a, b]] of this.places) if (Math.max(a?.s ?? 0, b?.s ?? 0) <= s - PLACE_S - SLACK_S) this.places.delete(key);
    }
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

export const gzip = (bytes: Uint8Array) => pipe(bytes, new CompressionStream("gzip"));

export async function gunzipSpots(data: Uint8Array): Promise<Spot[]> {
  const text = new TextDecoder().decode(await pipe(data, new DecompressionStream("gzip")));
  return text.split("\n").map((line) => JSON.parse(line) as Spot);
}
