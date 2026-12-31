// The Durable Object around the bridge: the socket, the alarm and the storage.

import { connect } from "cloudflare:sockets";
import { DurableObject } from "cloudflare:workers";
import { BandStore, captureRows, gzip } from "./band-store";
import { fieldIndex } from "./bands";
import type { HeardTally } from "./dxcc";
import { HEARD_HELD_S, heardSnapshot, type FieldHeard } from "./dxcc-heard";
import { keepIssued } from "./issued";
import { passing, putOnceMore } from "./r2-retry";
import { removals } from "./dxcc-next";
import type { Curves } from "./live-score";
import { CURVES, SCORED_BANDS, SCORED_MODES } from "./score-curves";
import { INPUTS_WAIT_MS, type SpotsAnswer } from "./score-inputs";
import { FLOOR, bandName, bandOrder } from "./stats";
import { Bridge, LAG_BUCKETS_S, TICK_MS, type BackoffState, type Dial, type MinuteRow } from "./bridge";
import type { Spot } from "./spot";
import { timingRecord } from "./timing";

const KEEP_MS = 8 * 24 * 3600_000;
const MINUTE = 60_000;
const HOUR = 3_600_000;
/** About two minutes of batches. */
const MAX_WAITING_BATCHES = 4;
/** The capture's ceiling, kept under the 10 GB one object may hold. Past it the oldest spots go first. */
const CAPTURE_MAX_BYTES = 8_500_000_000;
/** How long the built feed section of GET /v0/stats is reused. */
const STATS_HELD_MS = 300_000;
/** Other-mode batches on their way to the bucket at once (decision 204); past it a batch is dropped. */
export const MAX_ARCHIVE_PUTS = 2;
/**
 * Other-mode batches the bucket refused that are held for another try (decision 266); past it the
 * oldest is given up. A full batch (MAX_ARCHIVE_BATCH) is about 280 KB of gzip, so all of them are 3 MB.
 */
export const MAX_HELD_BATCHES = 10;

/** The most score requests that may wait for a reload for their copies' inputs: a burst brings 31 in 5 seconds (19 December 2026). */
const INPUTS_WAITING_MAX = 100;
/** A file's name in the bucket: one folder a UTC day, by the time the file was made and not the time it is put. */
const fileKey = (folder: string, at: number) => `${folder}/${new Date(at).toISOString().slice(0, 10)}/${at}.gz`;
/** An other-mode batch as it goes to the bucket: always the same bytes under the same name, so a try after one that landed unseen changes nothing. */
type OthersFile = { key: string; data: Uint8Array; spots: number };
const isScored = (q: { band: string; mode: string }) => SCORED_BANDS.has(q.band) && SCORED_MODES.has(q.mode);

export class FeedBridge extends DurableObject<Env> {
  private bridge?: Bridge;
  private store: BandStore;
  /** Store work, strictly in order: the reload after a restart, then each batch. */
  private storing: Promise<void> = Promise.resolve();
  private loading = true;
  /** Batches waiting on the store. Capped, so a slow store costs spots, not memory. */
  private waiting = 0;
  /** Reports taken in the hour in progress, by band label: at most one key per listed band and `other`. */
  private hourly: { hour: number; counts: Map<string, number> };
  /** Nothing is counted before this: on a first start, the next whole hour, so no part-hour is stored. */
  private countFrom = 0;
  // For the timing log only (src/timing.ts). `writes` counts storage write statements since
  // the last tick began; `lastStore` is the last batch the store finished.
  private writes = 0;
  private tickAt = 0;
  private batchSpots = 0;
  private lastStore?: { spots: number; waitMs: number; addMs: number; gateMs: number | null };
  /** Other-mode batches on their way to the bucket; whether a drop, a hold, or a failure, has been said since one last went in. */
  private archiving = 0;
  private saidBehind = false;
  private saidHeld = false;
  private saidFailing = false;
  /** Other-mode spots lost after the bridge held them: dropped while puts were on their way, or given up after a put that failed. */
  private archiveLost = { behind: 0, failed: 0 };
  /** Other-mode batches the bucket refused with 10001, oldest first. In memory only, so a restart loses them. */
  private held: OthersFile[] = [];
  /** Whether files refused earlier are being put again. */
  private retrying = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS minutes (
      minute INTEGER PRIMARY KEY, spots INTEGER, duplicates INTEGER, malformed INTEGER,
      connected_ms INTEGER, lag TEXT)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, kind TEXT, detail TEXT)`);
    // Reports per band in each UTC hour, as JSON ({"20m": 455810, ...}). Counts only.
    sql.exec("CREATE TABLE IF NOT EXISTS band_hours (hour INTEGER PRIMARY KEY, reports TEXT)");
    this.event("started", "object constructed");
    const hour = Math.floor(Date.now() / HOUR) * HOUR;
    const saved = sql.exec<{ reports: string }>("SELECT reports FROM band_hours WHERE hour = ?", hour).toArray()[0];
    this.hourly = { hour, counts: new Map(Object.entries(saved ? (JSON.parse(saved.reports) as Record<string, number>) : {})) };
    if (sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM band_hours").one().n === 0) this.countFrom = hour + HOUR;

    const capture = captureRows(sql);
    const rows = {
      ...capture,
      insert: (at: number, spots: number, data: Uint8Array) => (this.writes++, capture.insert(at, spots, data)),
      delete: (at: number) => (this.writes++, capture.delete(at)),
    };
    // The capture here holds seven days. Each row also goes to the bucket, one folder a
    // day, where it stays (decision 52). Not waited for; a row refused with 10001 is put once
    // more a second later (src/r2-retry.ts). Refused again, its time is noted here and
    // retryRefused copies it from the capture (decision 266), also after a restart.
    sql.exec("CREATE TABLE IF NOT EXISTS uncopied (at INTEGER PRIMARY KEY)");
    const archive = (at: number, data: Uint8Array) =>
      putOnceMore(() => env.ARCHIVE.put(fileKey("capture", at), data)).then(
        () => void this.retryRefused(),
        (e) => {
          if (passing(e)) {
            this.writes++;
            sql.exec("INSERT OR IGNORE INTO uncopied (at) VALUES (?)", at);
          }
          throw e;
        },
      );
    // The place table, saved every 5 minutes so a reload reads 30 minutes of rows, not two
    // hours: one row, about 150 KB at the busiest hour seen.
    sql.exec("CREATE TABLE IF NOT EXISTS place_snapshot (id INTEGER PRIMARY KEY, data BLOB)");
    const snapshot = {
      read: () => {
        const r = sql.exec<{ data: ArrayBuffer }>("SELECT data FROM place_snapshot WHERE id = 0").toArray()[0];
        return r && new Uint8Array(r.data);
      },
      write: (data: Uint8Array) => {
        this.writes++;
        sql.exec("INSERT OR REPLACE INTO place_snapshot (id, data) VALUES (0, ?)", data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
      },
    };
    this.store = new BandStore({ now: Date.now, rows, maxBytes: CAPTURE_MAX_BYTES, archive, snapshot, onEvent: (kind, detail) => this.event(kind, detail) });

    // The feed asks for a contact in the client ID, so without one the bridge stays off.
    if (env.CLIENT_CONTACT) {
      const kv = ctx.storage.kv;
      // Made once and kept, so a restart takes over the old connection's ID.
      let suffix = kv.get<string>("clientSuffix");
      if (!suffix) {
        suffix = [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("");
        kv.put("clientSuffix", suffix);
      }
      this.bridge = new Bridge({
        dial: this.dial,
        now: Date.now,
        random: Math.random,
        clientId: `osn-bridge-${env.CLIENT_CONTACT}-${suffix}`,
        topics: env.FEED_TOPICS.split(",").map((t) => t.trim()),
        archiveTopics: (env.FEED_ARCHIVE_TOPICS ?? "").split(",").map((t) => t.trim()).filter(Boolean),
        backoff: kv.get<BackoffState>("backoff"),
        row: this.savedRow(),
        onBatch: (spots) => this.handOn(spots),
        onArchive: (spots) => this.archiveOthers(spots),
        onMinute: (row) => this.minute(row),
        onEvent: (kind, detail) => {
          this.event(kind, detail);
          // What the feed sent before this connection is lost to the record.
          if (kind === "connected") this.store.missed();
          // A drop between alarms should not wait for the next regular one.
          if (kind === "disconnected" && this.bridge) void ctx.storage.setAlarm(this.bridge.nextTickAt());
        },
        onBackoff: (state) => {
          this.writes++;
          kv.put("backoff", state);
        },
      });
    }
    // The reload can take a while at full volume, so the bridge connects without waiting
    // for it. Batches that arrive meanwhile queue behind it.
    this.storing = this.store
      .load()
      .catch((e) => this.event("error", `reload: ${e instanceof Error ? e.message : String(e)}`))
      .then(() => {
        this.loading = false;
        this.event("reloaded", `${this.store.stats().ringSpots} spots back in memory`);
      });
    ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + 1_000);
    });
  }

  async alarm(): Promise<void> {
    const start = Date.now(), writes = this.writes;
    this.tickAt = start;
    this.writes = 0;
    this.batchSpots = 0;
    // Set the next alarm before anything that could fail, so the cycle cannot stop.
    await this.ctx.storage.setAlarm(Date.now() + TICK_MS);
    if (!this.bridge) return;
    try {
      await this.bridge.tick();
    } catch (e) {
      this.event("error", `tick: ${e instanceof Error ? e.message : String(e)}`);
    }
    await this.ctx.storage.setAlarm(this.bridge.nextTickAt());
    const s = this.lastStore;
    const figures = {
      tickMs: Date.now() - start, batchSpots: this.batchSpots, writes, tickWrites: this.writes, storeWaiting: this.waiting,
      // The score pictures built after the last batch the store finished (decision 145).
      pictures: this.store.lastBuild.pictures, pictureReports: this.store.lastBuild.reports,
      lastStoreSpots: s?.spots ?? null, lastStoreWaitMs: s?.waitMs ?? null, lastStoreAddMs: s?.addMs ?? null, lastStoreGateMs: s?.gateMs ?? null,
    };
    // Not waited for: resolves once every write so far is confirmed, the point at which
    // the output gate would let a reply from this object go.
    this.ctx.storage.sync().then(
      () => console.log(timingRecord({ msg: "tick-timing" }, { ...figures, gateMs: Date.now() - start })),
      () => console.log(timingRecord({ msg: "tick-timing" }, { ...figures, gateMs: null })),
    );
  }

  /** Called once per tick, outside the read loop. */
  private handOn(spots: Spot[]): void {
    // Counted before the check below, so the hour's figures are the reports taken from the feed.
    this.countHour(spots);
    if (this.waiting >= MAX_WAITING_BATCHES) {
      this.event("store-behind", `dropped a batch of ${spots.length} spots: ${this.waiting} batches already waiting`);
      this.store.missed();
      return;
    }
    this.waiting++;
    this.batchSpots = spots.length;
    const handedAt = Date.now();
    this.storing = this.storing
      .then(async () => {
        const startAt = Date.now();
        await this.store.add(spots, handedAt);
        const doneAt = Date.now();
        const done = (gateMs: number | null) => void (this.lastStore = { spots: spots.length, waitMs: startAt - handedAt, addMs: doneAt - startAt, gateMs });
        // Not waited for, so the next batch is not held up by the measure.
        this.ctx.storage.sync().then(() => done(Date.now() - doneAt), () => done(null));
      })
      .catch((e) => {
        this.event("error", `store: ${e instanceof Error ? e.message : String(e)}`);
        this.store.missed();
      })
      .finally(() => void this.waiting--);
  }

  /**
   * Other modes (decision 204): one gzip object a tick in the bucket, under `other-modes/`, one
   * folder a day, in the capture's own format. Never in the capture, the memory or the counts
   * the products read. Not waited for; at most MAX_ARCHIVE_PUTS at once, so a slow bucket
   * costs batches, not memory. A batch the bucket refuses is held for retryRefused.
   */
  private archiveOthers(spots: Spot[]): void {
    if (this.archiving >= MAX_ARCHIVE_PUTS) {
      this.archiveLost.behind += spots.length;
      if (!this.saidBehind) this.event("archive-behind", `dropped ${spots.length} other-mode spots: ${this.archiving} batches still on their way`);
      this.saidBehind = true;
      return;
    }
    this.archiving++;
    // The count, not the spots: the array is let go once encoded.
    const at = Date.now(), n = spots.length;
    gzip(new TextEncoder().encode(spots.map((s) => JSON.stringify(s)).join("\n")))
      .then((data) => {
        const file = { key: fileKey("other-modes", at), data, spots: n };
        // A retried batch keeps its slot through the wait (src/r2-retry.ts).
        return putOnceMore(() => this.env.ARCHIVE.put(file.key, data)).then(
          () => {
            this.saidBehind = this.saidHeld = this.saidFailing = false;
            void this.retryRefused();
          },
          (e) => {
            this.held.push(file);
            this.refused(file, e);
          },
        );
      })
      .catch((e) => this.givenUp(n, e))
      .finally(() => void this.archiving--);
  }

  /** After a put of `file`, which is in `held`, failed: it stays there for a passing error, and past MAX_HELD_BATCHES the oldest goes. */
  private refused(file: OthersFile, e: unknown): void {
    if (passing(e) && !this.saidHeld) {
      this.event("archive-held", `other modes: ${(e as Error).message}`);
      this.saidHeld = true;
    }
    const gone = !passing(e) ? file : this.held.length > MAX_HELD_BATCHES ? this.held[0]! : undefined;
    if (!gone) return;
    this.held.splice(this.held.indexOf(gone), 1);
    this.givenUp(gone.spots, e);
  }

  private givenUp(spots: number, e: unknown): void {
    this.archiveLost.failed += spots;
    if (!this.saidFailing) this.event("archive-failed", `other modes: ${e instanceof Error ? e.message : String(e)}`);
    this.saidFailing = true;
  }

  /**
   * Puts the files the bucket refused earlier once more (decision 266): the other-mode batches
   * held, then the capture rows noted in `uncopied`, oldest first. Begun when a new file has gone
   * in, so a bucket that refuses everything is asked no more than before; ended by the first
   * refusal. One file at a time and one run at a time: at most one more put on its way and one
   * capture row in memory. Never waited for, and never rejects.
   */
  private async retryRefused(): Promise<void> {
    if (this.retrying) return;
    this.retrying = true;
    try {
      // Out of the list while its put is on its way, so it cannot be given up and then land.
      for (let file; (file = this.held.shift()); ) {
        try {
          await this.env.ARCHIVE.put(file.key, file.data);
        } catch (e) {
          this.held.unshift(file);
          return this.refused(file, e);
        }
      }
      const sql = this.ctx.storage.sql;
      for (let row; (row = sql.exec<{ at: number }>("SELECT at FROM uncopied ORDER BY at LIMIT 1").toArray()[0]); ) {
        const data = this.captureGet(row.at);
        // Null once the capture has let the row go, after its seven days: nothing is left to copy.
        if (data) await this.env.ARCHIVE.put(fileKey("capture", row.at), data);
        this.writes++;
        sql.exec("DELETE FROM uncopied WHERE at = ?", row.at);
      }
    } catch {
      // The row stays noted, for the next time a file goes in.
    } finally {
      this.retrying = false;
    }
  }

  /** Adds a batch to the hour it was handed on in, and writes the hour's row, as `minute` does. */
  private countHour(spots: Spot[]): void {
    const now = Date.now();
    if (now < this.countFrom) return;
    const hour = Math.floor(now / HOUR) * HOUR;
    if (hour !== this.hourly.hour) this.hourly = { hour, counts: new Map() };
    // By the band text first, so a few distinct names are labelled, not every spot.
    const raw = new Map<string, number>();
    for (const s of spots) raw.set(s.band, (raw.get(s.band) ?? 0) + 1);
    const counts = this.hourly.counts;
    for (const [band, k] of raw) counts.set(bandName(band), (counts.get(bandName(band)) ?? 0) + k);
    const sql = this.ctx.storage.sql;
    sql.exec("INSERT OR REPLACE INTO band_hours (hour, reports) VALUES (?, ?)", hour, JSON.stringify(Object.fromEntries(counts)));
    sql.exec("DELETE FROM band_hours WHERE hour < ?", hour - KEEP_MS);
    this.writes += 2;
  }

  /**
   * For a score request: how likely each target is to decode the operator. See
   * BandStore.hearsYou: during a reload it waits for the reload. `curves` are the score
   * version's (decision 118); version 0 sends none and these are used.
   */
  async hearsYou(q: { call: string; grid: string; band: string; mode: string; targets: string[]; curves?: Curves; timing?: { id: string; sentAt: number } }) {
    const at = Date.now();
    const got = isScored(q) ? await this.store.hearsYou(q.curves ?? CURVES, q, q.band, q.mode, q.targets) : q.targets.map(() => null);
    this.logHearsYou(q, at, Date.now() - at);
    return got;
  }

  /**
   * For a score request that keeps a copy: score version 1's spot inputs (BandStore.windowInputs),
   * with the second they are as of, read after the wait for a reload: the ring keeps only a few
   * seconds more than the window. The wait is as long as the Worker's: while hearsYou waits too,
   * and INPUTS_WAIT_MS where hearsYou answers at once. Past INPUTS_WAITING_MAX waiting, the rest
   * are turned away as "busy". The work itself is done at once, so none is left for a Worker that
   * has given up.
   */
  async windowInputs(q: { call: string; band: string; mode: string; targets: string[] }): Promise<SpotsAnswer> {
    const second = () => Math.floor(Date.now() / 1000);
    if (this.inputsWaiting >= INPUTS_WAITING_MAX) return { at: second(), state: "busy", row: null, inputs: [] };
    this.inputsWaiting++;
    const settled = await this.store.settled(isScored(q) ? undefined : INPUTS_WAIT_MS).finally(() => this.inputsWaiting--);
    const at = second();
    return { at, ...this.store.inputsNow({ ...q, at }, settled) };
  }
  private inputsWaiting = 0;

  /**
   * One "hearsYou-timing" line per request. `at` is when the method began (the clock stands
   * still while code runs, so the method's own CPU is not in it). queueMs is the wait from
   * the Worker's send to that start; waitMs the wait for a reload under way (and for
   * nothing else: pictures are never built on a request); gateMs runs from that start until
   * every write made so far is confirmed, which is when the output gate lets the reply go.
   */
  private logHearsYou(q: { band: string; mode: string; targets: string[]; timing?: { id: string; sentAt: number } }, at: number, waitMs: number) {
    const figures = {
      queueMs: typeof q.timing?.sentAt === "number" ? at - q.timing.sentAt : null,
      waitMs,
      writesSinceTick: this.writes, msSinceTick: this.tickAt ? at - this.tickAt : null, storeWaiting: this.waiting,
    };
    const head = { msg: "hearsYou-timing", side: "bridge", id: q.timing?.id, ask: q } as const;
    this.ctx.storage.sync().then(
      () => console.log(timingRecord(head, { ...figures, gateMs: Date.now() - at })),
      () => console.log(timingRecord(head, { ...figures, gateMs: null })),
    );
  }

  heard(call: string, minutes: number, band?: string) {
    return this.store.heard(call, minutes, band);
  }

  /** The last pass behind GET /v0/dxcc/heard, or the one being made: kept until `until`, in seconds. */
  private entities?: Promise<{ until: number; tally: HeardTally }>;
  private entitiesUntil = 0;

  /**
   * For GET /v0/dxcc/heard: the entities heard in one field. One pass over the memory makes every
   * field's figures, at most once a minute whoever asks; all calls of that minute share it. The
   * removals list is read before the pass; if it cannot be read there are no figures.
   */
  async dxccHeard(field: string): Promise<FieldHeard> {
    const now = Math.floor(Date.now() / 1000);
    if (!this.entities || now >= this.entitiesUntil) {
      const until = (this.entitiesUntil = now + HEARD_HELD_S);
      const made = (this.entities = removals(this.env.ARCHIVE).then(async (gone) => ({ until, tally: await this.store.dxccHeard(gone) })));
      // Only figures are kept: a failure, or a memory with nothing to say, is asked again.
      const drop = () => void (this.entities === made && (this.entities = undefined));
      made.then((m) => m.tally.state !== "ready" && drop(), drop);
      // Each pass's figures, every field in one object, kept as issued (src/issued.ts): at most one
      // write a pass, so at most one a minute whoever asks. Never throws, never delays the answer.
      made.then(async (m) => {
        if (m.tally.state === "ready") await keepIssued(this.env.ARCHIVE, "dxcc-heard", String(until), heardSnapshot(m.tally, until));
      }, () => {});
    }
    const { until, tally } = await this.entities;
    if (tally.state !== "ready") return tally;
    return { state: "ready", asOf: tally.asOf, since: tally.since, nextAsOf: until, heard: tally.fields.get(fieldIndex(field)) ?? [] };
  }

  /** Capture rows written after `after`, without their data. */
  captureList(after: number, limit: number) {
    return this.ctx.storage.sql
      .exec<{ at: number; spots: number; bytes: number }>(
        "SELECT at, spots, LENGTH(data) AS bytes FROM capture WHERE at > ? ORDER BY at LIMIT ?", after, limit)
      .toArray();
  }

  /** One capture row: gzip, one JSON spot per line. */
  captureGet(at: number): Uint8Array | null {
    const row = this.ctx.storage.sql.exec<{ data: ArrayBuffer }>("SELECT data FROM capture WHERE at = ?", at).toArray()[0];
    return row ? new Uint8Array(row.data) : null;
  }

  private dial: Dial = async (handlers) => {
    const socket = connect(
      { hostname: this.env.FEED_HOST, port: Number(this.env.FEED_PORT) },
      { secureTransport: (this.env.FEED_TLS as string) === "off" ? "off" : "on", allowHalfOpen: false },
    );
    await socket.opened;
    const writer = socket.writable.getWriter();
    const reader = socket.readable.getReader();
    let over = false;
    const closed = (reason: string) => {
      if (over) return;
      over = true;
      handlers.onClose(reason);
    };
    // This loop only passes bytes on. Nothing in it waits on storage or the network, which
    // is what keeps the bridge from falling behind the feed.
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          handlers.onData(value);
        }
        closed("closed by the far end");
      } catch (e) {
        closed(`read failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    })();
    return {
      write: (bytes) => void writer.write(bytes).catch((e) => closed(`write failed: ${e instanceof Error ? e.message : String(e)}`)),
      close: () => {
        over = true;
        void socket.close().catch(() => {});
      },
    };
  };

  /** The row already written for the minute now in progress, if any. */
  private savedRow(): MinuteRow | undefined {
    const r = this.ctx.storage.sql
      .exec<{ minute: number; spots: number; duplicates: number; malformed: number; connected_ms: number; lag: string }>(
        "SELECT * FROM minutes WHERE minute = ?", Math.floor(Date.now() / MINUTE) * MINUTE)
      .toArray()[0];
    return r && { minute: r.minute, spots: r.spots, duplicates: r.duplicates, malformed: r.malformed, connectedMs: r.connected_ms, lag: JSON.parse(r.lag) };
  }

  private event(kind: string, detail: string): void {
    this.writes++;
    this.ctx.storage.sql.exec("INSERT INTO events (at, kind, detail) VALUES (?, ?, ?)", Date.now(), kind, detail);
  }

  private minute(row: MinuteRow): void {
    const sql = this.ctx.storage.sql;
    sql.exec(
      "INSERT OR REPLACE INTO minutes (minute, spots, duplicates, malformed, connected_ms, lag) VALUES (?, ?, ?, ?, ?, ?)",
      row.minute, row.spots, row.duplicates, row.malformed, row.connectedMs, JSON.stringify(row.lag),
    );
    sql.exec("DELETE FROM minutes WHERE minute < ?", row.minute - KEEP_MS);
    sql.exec("DELETE FROM events WHERE at < ?", row.minute - KEEP_MS);
    this.writes += 3;
    // An hour with the feed down still gets its row, so it reads as 0 connected minutes, not unrecorded.
    this.countHour([]);
  }

  private figures?: { at: number; reply: ReturnType<FeedBridge["buildStats"]> };

  /** The feed section of GET /v0/stats, built at most once in five minutes. */
  stats() {
    if (!this.figures || Date.now() - this.figures.at >= STATS_HELD_MS) this.figures = { at: Date.now(), reply: this.buildStats() };
    return this.figures.reply;
  }

  /** Counts only: per whole minute, and per band over the reports held. Never a station. */
  private buildStats() {
    const now = Date.now();
    // As in `status`: a minute's last write comes at the tick after it ends.
    const end = Math.floor((now - TICK_MS - 5_000) / MINUTE) * MINUTE;
    const rows = this.ctx.storage.sql
      .exec<{ minute: number; spots: number }>("SELECT minute, spots FROM minutes WHERE minute >= ? AND minute < ?", end - 60 * MINUTE, end)
      .toArray();
    const spots = new Map(rows.map((r) => [r.minute, r.spots]));
    const live = this.bridge?.status();
    const connected = live?.state === "connected";
    const { hotSpots, hotOldest } = this.store.stats();
    return {
      asOf: Math.floor(now / 1000),
      connected,
      connectedSince: connected ? Math.floor((now - live!.connectedForMs) / MINUTE) * 60 : null,
      reportsHeld: hotSpots,
      windowMinutes: hotOldest === null ? 0 : Math.round((now - hotOldest) / MINUTE),
      // A minute with no row was not recorded at all, which is not the same as no reports.
      perMinute: Array.from({ length: 60 }, (_, i) => end - (60 - i) * MINUTE).map((m) => ({ minute: `${iso(m).slice(0, 16)}Z`, reports: spots.get(m) ?? null })),
      // Fewer than FLOOR stations is a small group: the count is withheld, the reports are not.
      bands: this.store.bandCounts(bandName).map((b) => ({ ...b, senders: atFloor(b.senders), receivers: atFloor(b.receivers) })),
      perHour: this.perHour(now),
    };
  }

  /** Reports by band in each of the last 24 whole UTC hours. An hour with no row was not recorded: null, not 0. */
  private perHour(now: number) {
    const sql = this.ctx.storage.sql;
    // As for minutes: an hour's last write comes at the tick after it ends.
    const end = Math.floor((now - TICK_MS - 5_000) / HOUR) * HOUR;
    const hours = Array.from({ length: 24 }, (_, i) => end - (24 - i) * HOUR);
    const rows = new Map(
      sql.exec<{ hour: number; reports: string }>("SELECT hour, reports FROM band_hours WHERE hour >= ? AND hour < ?", hours[0]!, end)
        .toArray()
        .map((r) => [r.hour, JSON.parse(r.reports) as Record<string, number>]),
    );
    const connectedMs = new Map(
      sql.exec<{ hour: number; ms: number }>(
        "SELECT minute - minute % 3600000 AS hour, SUM(connected_ms) AS ms FROM minutes WHERE minute >= ? AND minute < ? GROUP BY 1", hours[0]!, end)
        .toArray()
        .map((r) => [r.hour, r.ms]),
    );
    const bands = [...new Set([...rows.values()].flatMap((r) => Object.keys(r).filter((b) => r[b]! > 0)))].sort((a, b) => bandOrder(a) - bandOrder(b));
    return {
      hours: hours.map((h) => ({ hour: `${iso(h).slice(0, 13)}:00Z`, connectedMinutes: rows.has(h) ? Math.min(60, Math.round((connectedMs.get(h) ?? 0) / MINUTE)) : null })),
      bands: bands.map((band) => ({ band, reports: hours.map((h) => (rows.has(h) ? (rows.get(h)![band] ?? 0) : null)) })),
    };
  }

  /** The bridge's own status, with the other-mode spots lost on the way to the bucket, and the batches held for another try, beside those it held. */
  private liveStatus() {
    const live = this.bridge?.status();
    if (!live) return null;
    return { ...live, archive: live.archive && { ...live.archive, ...this.archiveLost, held: this.held.length } };
  }

  /** Counts, gaps and the connection log. No spots. */
  status(hours = 24) {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    // A minute's last write comes at the tick after it ends, so judge only minutes that
    // ended more than one tick ago.
    const thisMinute = Math.floor((now - TICK_MS - 5_000) / MINUTE) * MINUTE;
    const rows = sql
      .exec<{ minute: number; spots: number; duplicates: number; malformed: number; connected_ms: number; lag: string }>(
        "SELECT * FROM minutes WHERE minute >= ? ORDER BY minute", now - hours * 3600_000)
      .toArray();
    const byMinute = new Map(rows.map((r) => [r.minute, r]));
    const first = rows[0]?.minute ?? thisMinute;

    // A gap is a finished minute with no row, less than a full minute connected, or no spots.
    const gaps: { from: string; to: string; minutes: number; why: string }[] = [];
    let spots = 0, duplicates = 0, malformed = 0, connectedMs = 0;
    const lag = new Array<number>(LAG_BUCKETS_S.length + 1).fill(0);
    for (let m = first; m < thisMinute; m += MINUTE) {
      const r = byMinute.get(m);
      const why = !r ? "no record" : r.connected_ms < MINUTE ? "not connected" : r.spots === 0 ? "connected, no spots" : "";
      if (r) {
        spots += r.spots;
        duplicates += r.duplicates;
        malformed += r.malformed;
        connectedMs += r.connected_ms;
        (JSON.parse(r.lag) as number[]).forEach((n, i) => (lag[i]! += n));
      }
      if (!why) continue;
      const last = gaps.at(-1);
      if (last && last.to === iso(m) && last.why === why) {
        last.to = iso(m + MINUTE);
        last.minutes++;
      } else gaps.push({ from: iso(m), to: iso(m + MINUTE), minutes: 1, why });
    }
    const span = thisMinute - first;
    return {
      now: iso(now),
      configured: !!this.bridge,
      live: this.liveStatus(),
      // databaseBytes is what the object really holds, indexes and free pages included;
      // captureBytes is only the capture's own data. uncopiedRows: capture rows the bucket refused, still to be copied.
      store: {
        loading: this.loading, databaseBytes: sql.databaseSize, ...this.store.stats(),
        uncopiedRows: sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM uncopied").one().n,
      },
      window: {
        from: iso(first),
        minutes: span / MINUTE,
        connectedShare: span > 0 ? connectedMs / span : null,
        spots, duplicates, malformed,
        spotsPerMinute: span > 0 ? Math.round((spots / span) * MINUTE) : null,
        lagSeconds: { median: percentile(lag, 0.5), p99: percentile(lag, 0.99), bucketLimits: LAG_BUCKETS_S, counts: lag },
        gaps,
      },
      lastMinutes: rows.slice(-10).map((r) => ({ minute: iso(r.minute), spots: r.spots, connectedMs: r.connected_ms })),
      events: sql
        .exec<{ at: number; kind: string; detail: string }>("SELECT at, kind, detail FROM events ORDER BY id DESC LIMIT 40")
        .toArray()
        .map((e) => ({ at: iso(e.at), kind: e.kind, detail: e.detail })),
    };
  }
}

const iso = (ms: number) => new Date(ms).toISOString();
const atFloor = (n: number) => (n >= FLOOR ? n : null);

/** The bucket limit below which the given share of spots arrived; null past the last limit. */
function percentile(counts: number[], share: number): number | null {
  const total = counts.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  let seen = 0;
  for (let i = 0; i < counts.length; i++) {
    seen += counts[i]!;
    if (seen >= total * share) return LAG_BUCKETS_S[i] ?? null;
  }
  return null;
}
