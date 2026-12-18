import { beforeEach, describe, expect, it } from "vitest";
import { Bridge, type BackoffState, type Conn, type Handlers, type MinuteRow } from "../src/bridge";
import type { Spot } from "../src/spot";

const CONNACK = Uint8Array.from([0x20, 2, 0, 0]);
const SUBACK = Uint8Array.from([0x90, 3, 0, 1, 0]);
const PINGRESP = Uint8Array.from([0xd0, 0]);

function publish(spot: Record<string, unknown>, on = "t"): Uint8Array {
  const topic = new TextEncoder().encode(on);
  const payload = new TextEncoder().encode(JSON.stringify(spot));
  const n = 2 + topic.length + payload.length;
  return Uint8Array.from([0x30, (n % 128) | (n > 127 ? 0x80 : 0), ...(n > 127 ? [n >> 7] : []), 0, topic.length, ...topic, ...payload]);
}
const spot = (sq: number, t: number) => ({ sq, f: 14074000, md: "FT8", rp: -5, t, sc: "A", sl: "AA00", rc: "B", rl: "BB11", sa: 1, ra: 2, b: "20m" });

class FakeBroker {
  dials: number[] = [];
  sent: Uint8Array[] = [];
  closed = 0;
  failDial = false;
  h?: Handlers;
  constructor(private now: () => number) {}
  dial = async (h: Handlers): Promise<Conn> => {
    this.dials.push(this.now());
    if (this.failDial) throw new Error("refused");
    this.h = h;
    this.sent = [];
    return { write: (b) => void this.sent.push(b), close: () => void this.closed++ };
  };
  accept() {
    this.h!.onData(CONNACK);
    this.h!.onData(SUBACK);
  }
  types() {
    return this.sent.map((b) => b[0]! >> 4);
  }
}

let now: number;
let broker: FakeBroker;
let batches: Spot[][];
/** Rows as the storage would hold them: the latest write for each minute wins. */
let saved_rows: Map<number, MinuteRow>;
let minutes: MinuteRow[];
const finished = () => minutes.filter((m) => m.minute + 60_000 <= now);
let events: string[];
let details: string[];
let saved: BackoffState[];

function make(restored?: BackoffState, row?: MinuteRow) {
  return new Bridge({
    dial: broker.dial,
    now: () => now,
    random: () => 1,
    clientId: "osn-bridge-TEST-00000000",
    topics: ["pskr/filter/v2/+/FT8/#", "pskr/filter/v2/+/FT4/#"],
    backoff: restored,
    row,
    onBatch: (s) => void batches.push(s),
    onMinute: (m) => {
      saved_rows.set(m.minute, structuredClone(m));
      minutes = [...saved_rows.values()];
    },
    onEvent: (kind, detail) => {
      events.push(kind);
      details.push(detail);
    },
    onBackoff: (b) => void saved.push({ ...b }),
  });
}

/** Ticks whenever the bridge asks to be woken, until it has dialled `n` times. */
async function untilDials(b: Bridge, n: number) {
  while (broker.dials.length < n) {
    now = b.nextTickAt();
    await b.tick();
  }
}

/** Spots one a second for `ms`, ticking every 30 s, as a working feed does (it brings thousands a minute). */
let flowSq = 0;
async function flowing(b: Bridge, ms: number) {
  for (const end = now + ms; now + 30_000 <= end; ) {
    for (let i = 0; i < 30; i++) {
      broker.h!.onData(publish(spot(++flowSq, now / 1000)));
      now += 1_000;
    }
    broker.h!.onData(publish(spot(++flowSq, now / 1000)));
    await b.tick();
  }
}

async function connected() {
  const b = make();
  await b.tick();
  broker.accept();
  return b;
}

beforeEach(() => {
  now = 1_800_000_000_000; // on a minute boundary
  broker = new FakeBroker(() => now);
  batches = [];
  minutes = [];
  saved_rows = new Map();
  events = [];
  details = [];
  saved = [];
});

describe("connecting", () => {
  it("sends CONNECT, then SUBSCRIBE once the broker accepts, and is then connected", async () => {
    const b = make();
    await b.tick();
    expect(broker.types()).toEqual([1]);
    expect(b.status().state).toBe("connecting");
    broker.h!.onData(CONNACK);
    expect(broker.types()).toEqual([1, 8]);
    const subscribe = new TextDecoder().decode(broker.sent[1]);
    expect(subscribe).toContain("pskr/filter/v2/+/FT8/#");
    expect(subscribe).toContain("pskr/filter/v2/+/FT4/#");
    broker.h!.onData(SUBACK);
    expect(b.status().state).toBe("connected");
    expect(events).toEqual(["connecting", "connected"]);
  });

  it("drops the connection when the broker refuses it", async () => {
    const b = make();
    await b.tick();
    broker.h!.onData(Uint8Array.from([0x20, 2, 0, 2]));
    expect(b.status().state).toBe("idle");
    expect(broker.closed).toBe(1);
  });

  it("drops the connection when any one subscription is refused", async () => {
    const b = make();
    await b.tick();
    broker.h!.onData(CONNACK);
    broker.h!.onData(Uint8Array.from([0x90, 4, 0, 1, 0, 0x80]));
    expect(b.status().state).toBe("idle");
  });

  it("gives up on a handshake that takes more than 30 seconds", async () => {
    const b = make();
    await b.tick();
    now += 31_000;
    await b.tick();
    expect(b.status().state).toBe("idle");
    expect(broker.closed).toBe(1);
  });

  it("ignores events from a connection it has already dropped", async () => {
    const b = make();
    await b.tick();
    const old = broker.h!;
    old.onClose("reset");
    old.onData(CONNACK);
    old.onClose("again");
    expect(b.status().state).toBe("idle");
    expect(events.filter((e) => e === "disconnected")).toHaveLength(1);
  });
});

describe("staying connected", () => {
  it("pings on every tick", async () => {
    const b = await connected();
    now += 30_000;
    broker.h!.onData(PINGRESP);
    await b.tick();
    expect(broker.types()).toEqual([1, 8, 12]);
    expect(b.status().state).toBe("connected");
  });

  it("declares the connection dead after 90 seconds of silence", async () => {
    const b = await connected();
    now += 60_000;
    await b.tick();
    expect(b.status().state).toBe("connected");
    now += 31_000;
    await b.tick();
    expect(b.status().state).toBe("idle");
    expect(broker.closed).toBe(1);
  });
});

describe("backoff", () => {
  it("waits 5 s after the first failure and doubles to a cap of 120 s", async () => {
    broker.failDial = true;
    const b = make();
    await untilDials(b, 8);
    const gaps = broker.dials.slice(1).map((t, i) => (t - broker.dials[i]!) / 1000);
    expect(gaps).toEqual([5, 10, 20, 40, 80, 120, 120]);
  });

  it("never dials before the wait is over", async () => {
    broker.failDial = true;
    const b = make();
    await b.tick();
    now += 4_000;
    await b.tick();
    expect(broker.dials).toHaveLength(1);
  });

  it("shortens the wait by at most a quarter", async () => {
    broker.failDial = true;
    const b = new Bridge({ dial: broker.dial, now: () => now, random: () => 0, clientId: "c", topics: ["t"],
      onBatch() {}, onMinute() {}, onEvent() {}, onBackoff() {} });
    await b.tick();
    expect(b.nextTickAt() - now).toBe(3_750);
  });

  it("starts again from 5 s once a connection's spots have kept coming for 60 s", async () => {
    broker.failDial = true;
    const b = make();
    await untilDials(b, 4);
    broker.failDial = false;
    await untilDials(b, 5);
    broker.accept();
    await flowing(b, 30_000);
    expect(saved.at(-1)!.failures).toBe(5);
    await flowing(b, 30_000);
    expect(saved.at(-1)!.failures).toBe(0);
    broker.h!.onClose("reset");
    expect(b.nextTickAt() - now).toBe(5_000);
  });

  it("keeps slowing down when a connection drops before 60 s", async () => {
    const b = make();
    await b.tick();
    broker.accept();
    now += 10_000;
    broker.h!.onClose("reset");
    expect(b.nextTickAt() - now).toBe(5_000);
    now = b.nextTickAt();
    await b.tick();
    broker.accept();
    now += 10_000;
    broker.h!.onClose("reset");
    expect(b.nextTickAt() - now).toBe(10_000);
  });

  it("honours a wait that was in force before a restart", async () => {
    const b = make({ failures: 3, lastAttemptAt: now - 5_000 });
    await b.tick();
    expect(broker.dials).toHaveLength(0);
    expect(b.nextTickAt() - now).toBe(15_000);
    now = b.nextTickAt();
    await b.tick();
    expect(broker.dials).toHaveLength(1);
    expect(saved.at(-1)).toEqual({ failures: 4, lastAttemptAt: now });
  });

  it("asks to be woken within 30 s while connected", async () => {
    const b = await connected();
    expect(b.nextTickAt() - now).toBe(30_000);
  });
});

describe("spots", () => {
  it("hands spots on in one batch per tick", async () => {
    const b = await connected();
    broker.h!.onData(publish(spot(1, now / 1000)));
    broker.h!.onData(publish(spot(2, now / 1000)));
    expect(batches).toEqual([]);
    await b.tick();
    expect(batches).toHaveLength(1);
    expect(batches[0]!.map((s) => s.sq)).toEqual([1, 2]);
    await b.tick();
    expect(batches).toHaveLength(1);
  });

  it("drops a repeated sequence number and counts it", async () => {
    const b = await connected();
    broker.h!.onData(publish(spot(1, now / 1000)));
    broker.h!.onData(publish(spot(1, now / 1000)));
    await b.tick();
    expect(batches[0]).toHaveLength(1);
    expect(b.status().totals).toMatchObject({ spots: 1, duplicates: 1 });
  });

  it("forgets sequence numbers after five minutes", async () => {
    const b = await connected();
    broker.h!.onData(publish(spot(1, now / 1000)));
    for (let i = 0; i < 11; i++) {
      now += 30_000;
      broker.h!.onData(PINGRESP);
      await b.tick();
    }
    expect(b.status().dedupSize).toBe(0);
  });

  it("counts a payload that is not a spot without failing", async () => {
    const b = await connected();
    broker.h!.onData(Uint8Array.from([0x30, 5, 0, 1, 0x74, 0x7b, 0x7b]));
    expect(b.status().totals.malformed).toBe(1);
    expect(b.status().state).toBe("connected");
  });
});

describe("minute counters", () => {
  it("writes one row per finished minute with spots, connected time and lag", async () => {
    const b = await connected();
    broker.h!.onData(publish(spot(1, now / 1000 - 3)));
    broker.h!.onData(publish(spot(2, now / 1000 - 200)));
    now += 30_000;
    broker.h!.onData(PINGRESP);
    await b.tick();
    expect(finished()).toEqual([]);
    now += 30_000;
    broker.h!.onData(PINGRESP);
    await b.tick();
    expect(finished()).toHaveLength(1);
    expect(minutes[0]).toMatchObject({ minute: 1_800_000_000_000, spots: 2, duplicates: 0, malformed: 0, connectedMs: 60_000 });
    // Buckets end at 5, 15, 30, 60, 120, 300, 600 and 1800 seconds, then everything later.
    expect(minutes[0]!.lag).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0]);
  });

  it("counts only the connected part of a minute", async () => {
    const b = await connected();
    now += 20_000;
    broker.h!.onClose("reset");
    now += 40_000;
    await b.tick();
    expect(minutes[0]).toMatchObject({ spots: 0, connectedMs: 20_000 });
  });

  it("writes a row for a minute spent entirely disconnected", async () => {
    broker.failDial = true;
    const b = make();
    await b.tick();
    now += 120_000;
    await b.tick();
    expect(finished().map((m) => m.connectedMs)).toEqual([0, 0]);
  });

  it("saves the minute in progress on every tick, so a restart loses little", async () => {
    const b = await connected();
    broker.h!.onData(publish(spot(1, now / 1000)));
    now += 30_000;
    broker.h!.onData(PINGRESP);
    await b.tick();
    expect(saved_rows.get(1_800_000_000_000)).toMatchObject({ spots: 1, connectedMs: 30_000 });
  });

  it("carries on from the saved row when restarted within the same minute", async () => {
    now += 20_000;
    const b = make(undefined, { minute: 1_800_000_000_000, spots: 7, duplicates: 1, malformed: 0, connectedMs: 15_000, lag: [7, 0, 0, 0, 0, 0, 0, 0, 0] });
    await b.tick();
    broker.accept();
    broker.h!.onData(publish(spot(1, now / 1000)));
    now += 40_000;
    broker.h!.onData(PINGRESP);
    await b.tick();
    expect(saved_rows.get(1_800_000_000_000)).toMatchObject({ spots: 8, duplicates: 1, connectedMs: 55_000, lag: [8, 0, 0, 0, 0, 0, 0, 0, 0] });
  });

  it("ignores a saved row from an earlier minute", async () => {
    now += 60_000;
    const b = make(undefined, { minute: 1_800_000_000_000, spots: 7, duplicates: 0, malformed: 0, connectedMs: 15_000, lag: [7, 0, 0, 0, 0, 0, 0, 0, 0] });
    now += 60_000;
    await b.tick();
    expect(saved_rows.get(1_800_000_060_000)).toMatchObject({ spots: 0, connectedMs: 0 });
  });
});

describe("a connection that delivers no spots", () => {
  /** Ticks every 30 s for `ms`, the broker answering every ping and nothing else. */
  async function pings(b: Bridge, ms: number) {
    for (const end = now + ms; now + 30_000 <= end; ) {
      now += 30_000;
      broker.h!.onData(PINGRESP);
      await b.tick();
    }
  }

  it("is dropped after 10 minutes without a spot, though it answers pings, and dials again", async () => {
    const b = await connected();
    await pings(b, 600_000);
    expect(b.status().state).toBe("connected");
    await pings(b, 30_000);
    expect(b.status().state).toBe("idle");
    expect(broker.closed).toBe(1);
    expect(events.at(-1)).toBe("disconnected");
    expect(details.at(-1)).toMatch(/^no spots for 10 min; was up 630 s$/);
    await untilDials(b, 2);
    expect(broker.dials).toHaveLength(2);
  });

  it("starts the 10 minutes when the subscription is granted, not when it dialled", async () => {
    const b = make();
    await b.tick();
    broker.h!.onData(CONNACK);
    now += 25_000;
    broker.h!.onData(SUBACK);
    await pings(b, 600_000);
    expect(b.status().state).toBe("connected");
    await pings(b, 30_000);
    expect(b.status().state).toBe("idle");
  });

  it("starts the 10 minutes again on every spot", async () => {
    const b = await connected();
    await pings(b, 540_000);
    broker.h!.onData(publish(spot(1, now / 1000)));
    await pings(b, 600_000);
    expect(b.status().state).toBe("connected");
    await pings(b, 30_000);
    expect(b.status().state).toBe("idle");
  });

  it("starts the 10 minutes again on a spot that goes only to the archive", async () => {
    const b = new Bridge({
      dial: broker.dial, now: () => now, random: () => 1, clientId: "c",
      topics: ["a/FT8/#"], archiveTopics: ["a/#"],
      onBatch() {}, onArchive() {}, onMinute() {}, onEvent() {}, onBackoff() {},
    });
    await b.tick();
    broker.accept();
    await pings(b, 540_000);
    broker.h!.onData(publish(spot(1, now / 1000), "a/CW/x"));
    expect(b.status().archive!.spots).toBe(1);
    await pings(b, 600_000);
    expect(b.status().state).toBe("connected");
    await pings(b, 30_000);
    expect(b.status().state).toBe("idle");
  });

  it("is never dropped while spots keep coming, however slowly", async () => {
    const b = await connected();
    for (let i = 1; i <= 6; i++) {
      await pings(b, 570_000);
      broker.h!.onData(publish(spot(i, now / 1000)));
    }
    expect(b.status().state).toBe("connected");
    expect(events).toEqual(["connecting", "connected"]);
  });

  /** Dials, accepts and lets the connection go quiet until it is dropped, `n` times; returns each wait from drop to dial, in s. */
  async function quietDrops(b: Bridge, n: number) {
    const gaps: number[] = [];
    for (let i = 0; i < n; i++) {
      const droppedAt = now;
      await untilDials(b, broker.dials.length + 1);
      if (i > 0) gaps.push((broker.dials.at(-1)! - droppedAt) / 1000);
      broker.accept();
      for (let t = 0; t < 40 && b.status().state === "connected"; t++) await pings(b, 30_000);
      expect(details.at(-1)).toMatch(/^no spots for 10 min/);
    }
    return gaps;
  }

  it("backs off further on each drop, up to 30 minutes, so a long outage brings about 2 dials an hour", async () => {
    const b = make();
    const gaps = await quietDrops(b, 13);
    expect(gaps).toEqual([5, 10, 20, 40, 80, 160, 320, 640, 1280, 1800, 1800, 1800]);
    // What a drop saves: the count of the attempt that opened it, and the drop as the reference.
    expect(saved.at(-1)).toEqual({ failures: 13, lastAttemptAt: now, quiet: true });
  });

  it("keeps the 120 s cap for every other kind of drop, even after drops for no spots", async () => {
    const b = make();
    await quietDrops(b, 9);
    // The broker refuses the dial.
    broker.failDial = true;
    await untilDials(b, broker.dials.length + 1);
    expect(b.status().nextAttemptInMs).toBe(120_000);
    // The handshake times out.
    broker.failDial = false;
    await untilDials(b, broker.dials.length + 1);
    while (b.status().state === "connecting") {
      now = b.nextTickAt();
      await b.tick();
    }
    expect(details.at(-1)).toBe("handshake timed out");
    expect(b.status().nextAttemptInMs).toBe(120_000);
    // The broker refuses the connection.
    await untilDials(b, broker.dials.length + 1);
    broker.h!.onData(Uint8Array.from([0x20, 2, 0, 2]));
    expect(b.status().nextAttemptInMs).toBe(120_000);
    // And the dials that follow stay at 120 s.
    broker.failDial = true;
    const from = broker.dials.length;
    await untilDials(b, from + 3);
    expect(broker.dials.slice(from).map((t, i) => (t - broker.dials[from - 1 + i]!) / 1000)).toEqual([120, 120, 120]);
  });

  it("returns to the normal backoff once a connection delivers spots and stays up", async () => {
    const b = make();
    await quietDrops(b, 11);
    await untilDials(b, broker.dials.length + 1);
    broker.accept();
    await flowing(b, 60_000);
    expect(saved.at(-1)!.failures).toBe(0);
    broker.h!.onClose("reset");
    broker.failDial = true;
    const from = broker.dials.length;
    const droppedAt = now;
    await untilDials(b, from + 7);
    const dials = [droppedAt, ...broker.dials.slice(from)];
    expect(dials.slice(1).map((t, i) => (t - dials[i]!) / 1000)).toEqual([5, 5, 10, 20, 40, 80, 120]);
  });

  it("keeps the wait and the count across a restart right after a drop", async () => {
    const b = make();
    await quietDrops(b, 8);
    const droppedAt = now;
    expect(b.status().nextAttemptInMs).toBe(640_000);
    now += 1_000;
    const restarted = make(saved.at(-1));
    await restarted.tick();
    expect(broker.dials).toHaveLength(8);
    expect(restarted.status().nextAttemptInMs).toBe(639_000);
    await untilDials(restarted, 9);
    expect(broker.dials.at(-1)! - droppedAt).toBe(640_000);
    expect(events.at(-1)).toBe("connecting");
    expect(details.at(-1)).toBe("attempt 9");
  });

  it("starts again from 5 s when a connection that delivered spots and stayed up later goes quiet", async () => {
    broker.failDial = true;
    const b = make();
    await untilDials(b, 10);
    broker.failDial = false;
    await untilDials(b, 11);
    broker.accept();
    // Six hours of spots, one a minute.
    for (let i = 1; i <= 360; i++) {
      await pings(b, 60_000);
      broker.h!.onData(publish(spot(i, now / 1000)));
    }
    expect(saved.at(-1)!.failures).toBe(0);
    await pings(b, 630_000);
    expect(details.at(-1)).toMatch(/^no spots for 10 min/);
    expect(b.status().nextAttemptInMs).toBe(5_000);
  });

  it("does not count a connection as stable at 60 s until it has delivered a spot", async () => {
    broker.failDial = true;
    const b = make();
    await untilDials(b, 3);
    broker.failDial = false;
    await untilDials(b, 4);
    broker.accept();
    await pings(b, 90_000);
    expect(saved.at(-1)!.failures).toBe(4);
    await flowing(b, 60_000);
    expect(saved.at(-1)!.failures).toBe(0);
  });

  it("does not count a connection as stable on one early spot followed by silence, so the waits keep growing", async () => {
    const b = make();
    const gaps: number[] = [];
    for (let i = 0; i < 12; i++) {
      const droppedAt = now;
      await untilDials(b, broker.dials.length + 1);
      if (i > 0) gaps.push((broker.dials.at(-1)! - droppedAt) / 1000);
      broker.accept();
      // A retained message, or the last of a trickle, then nothing.
      broker.h!.onData(publish(spot(i + 1, now / 1000)));
      for (let t = 0; t < 40 && b.status().state === "connected"; t++) await pings(b, 30_000);
      expect(details.at(-1)).toMatch(/^no spots for 10 min/);
      expect(saved.at(-1)!.failures).toBe(i + 1);
      expect(b.status().quiet).toBe(true);
    }
    expect(gaps).toEqual([5, 10, 20, 40, 80, 160, 320, 640, 1280, 1800, 1800]);
  });

  it("does not count a few spots in the first seconds as spots that kept coming", async () => {
    broker.failDial = true;
    const b = make();
    await untilDials(b, 3);
    broker.failDial = false;
    await untilDials(b, 4);
    broker.accept();
    for (let i = 1; i <= 5; i++) {
      broker.h!.onData(publish(spot(i, now / 1000)));
      now += 1_000;
    }
    await pings(b, 300_000);
    expect(saved.at(-1)!.failures).toBe(4);
    expect(b.status().attemptsSinceStable).toBe(4);
  });

  it("does not carry a spot from an earlier connection over to a quiet one", async () => {
    const b = make();
    await b.tick();
    broker.accept();
    broker.h!.onData(publish(spot(1, now / 1000)));
    now += 10_000;
    broker.h!.onClose("reset");
    await untilDials(b, 2);
    broker.accept();
    await pings(b, 90_000);
    expect(saved.at(-1)!.failures).toBe(2);
  });

  it("keeps the count across a restart during a quiet connection", async () => {
    const b = make();
    await quietDrops(b, 8);
    await untilDials(b, 9);
    broker.accept();
    await pings(b, 300_000);
    expect(b.status().state).toBe("connected");
    expect(saved.at(-1)!.failures).toBe(9);
    const restarted = make(saved.at(-1));
    await untilDials(restarted, 10);
    expect(details.at(-1)).toBe("attempt 10");
    broker.accept();
    for (let t = 0; t < 40 && restarted.status().state === "connected"; t++) await pings(restarted, 30_000);
    expect(details.at(-1)).toMatch(/^no spots for 10 min/);
    expect(restarted.status().nextAttemptInMs).toBe(1_800_000);
  });
});
