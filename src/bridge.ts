// The feed bridge's state machine. It knows MQTT and the feed's rules and nothing about
// Cloudflare: the socket, the clock and the storage are handed in.

import { Decoder, connectPacket, pingreqPacket, subscribePacket, type Packet } from "./mqtt";
import { parseSpot, type Spot } from "./spot";

export interface Conn {
  write(bytes: Uint8Array): void;
  close(): void;
}
export interface Handlers {
  onData(chunk: Uint8Array): void;
  onClose(reason: string): void;
}
export type Dial = (handlers: Handlers) => Promise<Conn>;

export interface BackoffState {
  /**
   * Connection attempts since a connection's spots last kept coming for STABLE_MS: its latest
   * spot at least STABLE_MS after its first. A connection that delivers no spot, or one or a
   * few early spots and then nothing, never resets it.
   */
  failures: number;
  /** The last attempt, or the last drop for no spots: the wait is counted from it. */
  lastAttemptAt: number;
  /** Set by a drop for no spots, cleared by the next attempt: the wait may then reach QUIET_MAX_MS. */
  quiet?: boolean;
}

export interface MinuteRow {
  /** Start of the minute, Unix milliseconds. */
  minute: number;
  spots: number;
  duplicates: number;
  malformed: number;
  connectedMs: number;
  /** Spots by how late they arrived; bucket limits are LAG_BUCKETS_S, plus one for later. */
  lag: number[];
}

export interface BridgeOptions {
  dial: Dial;
  now: () => number;
  random: () => number;
  clientId: string;
  /** Topic filters for the one subscription. They must not overlap, or spots arrive twice. */
  topics: string[];
  /**
   * Other modes (decision 204). When given and not empty, the one subscription is these
   * filters instead of `topics`, and a spot whose topic matches none of `topics` goes to
   * `onArchive` and nowhere else: not to `onBatch`, the minute rows or the totals.
   */
  archiveTopics?: string[];
  backoff?: BackoffState;
  /** The saved row for the minute in progress, if the bridge was restarted during it. */
  row?: MinuteRow;
  onBatch(spots: Spot[]): void;
  /** Called once per tick with the archive-only spots since the last, if there are any. */
  onArchive?(spots: Spot[]): void;
  onMinute(row: MinuteRow): void;
  onEvent(kind: string, detail: string): void;
  onBackoff(state: BackoffState): void;
}

export const TICK_MS = 30_000;
export const LAG_BUCKETS_S = [5, 15, 30, 60, 120, 300, 600, 1800];
const KEEPALIVE_S = 60;
const SILENCE_MS = 90_000;
/** A connection that answers pings but delivers no spot for this long is dropped (2026-12-17). */
const NO_SPOTS_MS = 600_000;
const HANDSHAKE_MS = 30_000;
const STABLE_MS = 60_000;
const BACKOFF_MIN_MS = 5_000;
const BACKOFF_MAX_MS = 120_000;
/** The longest wait after a drop for no spots (2026-12-17): about 2 dials an hour in a long outage. */
const QUIET_MAX_MS = 1_800_000;
const DEDUP_MS = 300_000;
const MINUTE = 60_000;
/**
 * The most archive-only spots held between ticks: past it they are counted as dropped. At
 * 30 s a tick, 333 a second, more than the whole feed's usual rate (a few hundred a second).
 */
export const MAX_ARCHIVE_BATCH = 10_000;

/** Whether an MQTT topic filter matches a topic: `+` is one level, `#` the rest. */
export function topicMatches(filter: string, topic: string): boolean {
  const f = filter.split("/"), t = topic.split("/");
  for (let i = 0; i < f.length; i++) {
    if (f[i] === "#") return true;
    if (i >= t.length || (f[i] !== "+" && f[i] !== t[i])) return false;
  }
  return f.length === t.length;
}

type State = "idle" | "connecting" | "connected";

export class Bridge {
  private state: State = "idle";
  private conn?: Conn;
  private decoder = new Decoder();
  /** Bumped on every dial and drop, so a dead connection's late events are ignored. */
  private generation = 0;
  private backoff: BackoffState;
  private nextAttemptAt: number;
  private attemptAt = 0;
  private connectedAt = 0;
  private lastRxAt = 0;
  /** The last PUBLISH, or the SUBACK if none since. */
  private lastSpotAt = 0;
  /** This connection's first PUBLISH since its SUBACK, 0 if none yet. */
  private firstSpotAt = 0;
  private batch: Spot[] = [];
  private seen = new Map<number, number>();
  private accountedTo: number;
  private row: MinuteRow;
  private totals = { spots: 0, duplicates: 0, malformed: 0 };
  /** What is subscribed: `archiveTopics` when there are any, else `topics`. */
  private subscribed: string[];
  private archived: Spot[] = [];
  private archive = { spots: 0, malformed: 0, dropped: 0 };
  /** Whether this tick's overflow has been said. */
  private saidFull = false;

  constructor(private o: BridgeOptions) {
    const now = o.now();
    // The archive filters are used only if every products' filter falls inside one of them
    // (a .dev.vars with the 1% sample, say, does not), or the products would lose spots.
    const archive = o.archiveTopics ?? [];
    const uncovered = o.topics.filter((f) => !archive.some((a) => topicMatches(a, f)));
    this.subscribed = archive.length > 0 && uncovered.length === 0 ? archive : o.topics;
    if (archive.length > 0 && uncovered.length > 0) o.onEvent("archive-off", `${archive.join(" ")} does not cover ${uncovered.join(" ")}`);
    this.backoff = o.backoff ? { ...o.backoff } : { failures: 0, lastAttemptAt: 0 };
    this.nextAttemptAt = this.backoff.failures > 0 ? this.backoff.lastAttemptAt + this.delay() : now;
    this.accountedTo = now;
    this.row = emptyRow(now);
    if (o.row && o.row.minute === this.row.minute) this.row = { ...o.row, lag: [...o.row.lag] };
  }

  /** Run from the alarm. Never throws. */
  async tick(): Promise<void> {
    const now = this.o.now();
    this.account(now);
    if (this.state === "connecting" && now - this.attemptAt > HANDSHAKE_MS) this.drop("handshake timed out");
    if (this.state === "connected") {
      if (now - this.lastRxAt > SILENCE_MS) {
        this.drop("silent for 90 s");
      } else if (now - this.lastSpotAt > NO_SPOTS_MS) {
        // The count stands (zero if this connection's spots kept coming for STABLE_MS, else this
        // attempt's), and the wait may double past BACKOFF_MAX_MS to QUIET_MAX_MS.
        // Saved with the drop as the reference, so a restart waits the same.
        this.backoff.lastAttemptAt = now;
        this.backoff.quiet = true;
        this.o.onBackoff(this.backoff);
        this.drop("no spots for 10 min");
      } else {
        // Recovered only once spots have kept coming for STABLE_MS: the latest at least that
        // long after the first. One early spot (a retained message, a last trickle) is not.
        if (this.backoff.failures > 0 && this.firstSpotAt > 0 && this.lastSpotAt - this.firstSpotAt >= STABLE_MS) {
          this.backoff.failures = 0;
          this.o.onBackoff(this.backoff);
        }
        this.conn!.write(pingreqPacket());
      }
    }
    for (const [sq, at] of this.seen) {
      if (now - at < DEDUP_MS) break;
      this.seen.delete(sq);
    }
    if (this.batch.length > 0) {
      const spots = this.batch;
      this.batch = [];
      this.o.onBatch(spots);
    }
    this.saidFull = false;
    if (this.archived.length > 0) {
      const spots = this.archived;
      this.archived = [];
      this.o.onArchive?.(spots);
    }
    // Saved every tick, not only when the minute ends, so a restart loses at most one tick.
    this.o.onMinute(this.row);
    if (this.state === "idle" && now >= this.nextAttemptAt) await this.connect(now);
  }

  /** When the alarm should next fire. */
  nextTickAt(): number {
    const now = this.o.now();
    const regular = now + TICK_MS;
    if (this.state !== "idle") return regular;
    return Math.min(regular, Math.max(this.nextAttemptAt, now + 1_000));
  }

  status() {
    const now = this.o.now();
    return {
      state: this.state,
      topics: this.o.topics,
      connectedForMs: this.state === "connected" ? now - this.connectedAt : 0,
      lastRxAgoMs: this.state === "idle" ? null : now - this.lastRxAt,
      attemptsSinceStable: this.backoff.failures,
      quiet: this.backoff.quiet === true,
      nextAttemptInMs: this.state === "idle" ? Math.max(0, this.nextAttemptAt - now) : null,
      totals: { ...this.totals },
      dedupSize: this.seen.size,
      archive: this.subscribed === this.o.topics ? null : { topics: this.subscribed, ...this.archive },
    };
  }

  private async connect(now: number): Promise<void> {
    const generation = ++this.generation;
    this.state = "connecting";
    this.attemptAt = now;
    this.lastRxAt = now;
    this.decoder = new Decoder();
    this.backoff.failures++;
    this.backoff.lastAttemptAt = now;
    this.backoff.quiet = undefined;
    this.o.onBackoff(this.backoff);
    this.o.onEvent("connecting", `attempt ${this.backoff.failures}`);
    try {
      const conn = await this.o.dial({
        onData: (chunk) => {
          if (generation === this.generation) this.receive(chunk);
        },
        onClose: (reason) => {
          if (generation === this.generation) this.drop(reason);
        },
      });
      if (generation !== this.generation) {
        conn.close();
        return;
      }
      this.conn = conn;
      conn.write(connectPacket(this.o.clientId, KEEPALIVE_S));
    } catch (e) {
      if (generation === this.generation) this.drop(`dial failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private receive(chunk: Uint8Array): void {
    const now = this.o.now();
    this.account(now);
    this.lastRxAt = now;
    let packets: Packet[];
    try {
      packets = this.decoder.push(chunk);
    } catch (e) {
      this.drop(e instanceof Error ? e.message : String(e));
      return;
    }
    for (const p of packets) {
      if (p.type === "publish") {
        this.lastSpotAt = now;
        if (this.firstSpotAt === 0) this.firstSpotAt = now;
        if (this.subscribed === this.o.topics || this.o.topics.some((f) => topicMatches(f, p.topic))) this.spot(p.payload, now);
        else this.archiveOnly(p.payload);
      } else if (p.type === "connack") {
        if (p.returnCode !== 0) return this.drop(`broker refused the connection, code ${p.returnCode}`);
        this.conn!.write(subscribePacket(1, this.subscribed));
      } else if (p.type === "suback") {
        if (p.granted.some((g) => g === 0x80)) return this.drop("broker refused the subscription");
        this.state = "connected";
        this.connectedAt = now;
        this.lastSpotAt = now;
        this.firstSpotAt = 0;
        this.o.onEvent("connected", this.subscribed.join(" "));
      }
    }
  }

  private spot(payload: Uint8Array, now: number): void {
    const spot = parseSpot(payload);
    if (!spot) {
      this.row.malformed++;
      this.totals.malformed++;
      return;
    }
    if (this.seen.has(spot.sq)) {
      this.row.duplicates++;
      this.totals.duplicates++;
      return;
    }
    this.seen.set(spot.sq, now);
    this.row.spots++;
    this.totals.spots++;
    const lagS = now / 1000 - spot.rxTime;
    let bucket = LAG_BUCKETS_S.findIndex((limit) => lagS <= limit);
    if (bucket < 0) bucket = LAG_BUCKETS_S.length;
    this.row.lag[bucket]!++;
    this.batch.push(spot);
  }

  /** A spot in a mode the products do not take: held for the archive, never deduplicated (one filter cannot overlap itself). */
  private archiveOnly(payload: Uint8Array): void {
    if (this.archived.length >= MAX_ARCHIVE_BATCH) {
      this.archive.dropped++;
      if (!this.saidFull) {
        this.saidFull = true;
        this.o.onEvent("archive-full", `over ${MAX_ARCHIVE_BATCH} other-mode spots since the last tick; the rest are dropped`);
      }
      return;
    }
    const spot = parseSpot(payload);
    if (!spot) {
      this.archive.malformed++;
      return;
    }
    this.archive.spots++;
    this.archived.push(spot);
  }

  private drop(reason: string): void {
    const now = this.o.now();
    this.account(now);
    const was = this.state;
    this.generation++;
    this.state = "idle";
    try {
      this.conn?.close();
    } catch {
      // Already closed.
    }
    this.conn = undefined;
    this.nextAttemptAt = now + this.delay();
    this.o.onEvent("disconnected", was === "connected" ? `${reason}; was up ${Math.round((now - this.connectedAt) / 1000)} s` : reason);
  }

  /** The wait before the next attempt: 5 s doubling to 120 s (30 min after a drop for no spots), shortened by up to a quarter. */
  private delay(): number {
    const n = Math.max(this.backoff.failures, 1);
    const full = Math.min(this.backoff.quiet ? QUIET_MAX_MS : BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** (n - 1));
    return Math.round(full * (0.75 + 0.25 * this.o.random()));
  }

  /** Credits connected time up to `now`, closing each minute that has ended. */
  private account(now: number): void {
    while (this.accountedTo < now) {
      const minuteEnd = this.row.minute + MINUTE;
      const until = Math.min(now, minuteEnd);
      if (this.state === "connected") this.row.connectedMs += until - this.accountedTo;
      this.accountedTo = until;
      if (until === minuteEnd) {
        this.o.onMinute(this.row);
        this.row = emptyRow(minuteEnd);
      }
    }
  }
}

function emptyRow(at: number): MinuteRow {
  return {
    minute: Math.floor(at / MINUTE) * MINUTE,
    spots: 0,
    duplicates: 0,
    malformed: 0,
    connectedMs: 0,
    lag: new Array(LAG_BUCKETS_S.length + 1).fill(0),
  };
}
