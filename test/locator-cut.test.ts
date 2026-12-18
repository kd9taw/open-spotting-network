// Decision 210 on the server (legal audit P2-5): a transmitting slot's `msg` is stored with every
// locator of 6 characters or more in it cut to 4, whichever program sent it, so the default
// precision holds for every client. The rule is the OSN Companion's (osn_wsjtx::cut_locators),
// ported to src/cut-locators.ts and held to the same rows: crates/osn-wsjtx/tests/cut-locators.json,
// which the Rust test reads too. A callsign shaped as a locator is kept whole when it is the
// sender's own or the station being worked, which, as on the Companion, is the station the
// message calls when it was decoded sending in the 600 s before (never word 1 by its place).
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));

const { checkHeard } = await import("../src/heard");
const { checkHistoryPart } = await import("../src/heard-history");
const { Heard, heardRoute } = await import("../src/heard-object");

const NOW_S = 1_796_346_000;
const tx = (msg: string, t = NOW_S - 45) => ({ t, tx: true, msg, df: 1500 });
const rx = (msg: string, t = NOW_S - 60) => ({ t, dec: [{ df: 1234, snr: -12, dt: 0.3, msg }] });
const batch = (call: string, ...slots: unknown[]) => ({
  v: 1, kind: "heard", call, me: "EN52", app: "Some Client 1.0", src: "WSJT-X", band: "20m", dial: 14_074_000, mode: "FT8", slots,
});
const gunzip = (data: Uint8Array) => new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
const sentIn = (got: ReturnType<typeof checkHeard>) => {
  if (!got.ok) throw new Error(got.why);
  return got.record.slots.filter((s) => s.tx).map((s) => s.msg);
};

describe("the Companion's rows, on the server's port", () => {
  it("every row of crates/osn-wsjtx/tests/cut-locators.json gives what the Companion sends", async () => {
    const { cutLocators } = await import("../src/cut-locators");
    const groups = JSON.parse(readFileSync("crates/osn-wsjtx/tests/cut-locators.json", "utf8")) as { why: string; cases: [string, string, string, string][] }[];
    const rows = groups.flatMap((g) => g.cases);
    expect(rows.length).toBeGreaterThanOrEqual(61);
    for (const [me, worked, given, sent] of rows) expect(cutLocators(given, me, worked), `${me} working ${worked}: ${given}`).toBe(sent);
  });
});

describe("promise 5: intake cuts a 6-character locator in what was sent", () => {
  it('a live batch\'s "CQ Q0TEST EN52AB" is kept as "CQ Q0TEST EN52"; decodes are kept as heard', () => {
    const got = checkHeard(batch("Q0TEST", rx("CQ Q1XYZ FN31AB"), tx("CQ Q0TEST EN52AB")), NOW_S);
    expect(sentIn(got)).toEqual(["CQ Q0TEST EN52"]);
    expect(got.ok && got.record.slots[0]!.dec![0]!.msg).toBe("CQ Q1XYZ FN31AB");
  });

  it("8 characters and lower case are cut too; a message with no such locator is kept byte for byte", () => {
    expect(sentIn(checkHeard(batch("Q0TEST", tx("Q1XYZ Q0TEST en52ab12"), tx("Q1XYZ Q0TEST R-05", NOW_S - 15)), NOW_S))).toEqual(["Q1XYZ Q0TEST en52", "Q1XYZ Q0TEST R-05"]);
  });

  it("the sender's own callsign shaped as a locator is kept whole, also with a suffix", () => {
    expect(sentIn(checkHeard(batch("RP80AB", tx("CQ RP80AB KO85AB")), NOW_S))).toEqual(["CQ RP80AB KO85"]);
    expect(sentIn(checkHeard(batch("RP80AB/P", tx("Q1XYZ RP80AB/P KO85AB")), NOW_S))).toEqual(["Q1XYZ RP80AB/P KO85"]);
  });

  it("the station being worked, decoded sending in the 600 s before, is kept whole; not heard, it is cut", () => {
    const heardIt = checkHeard(batch("Q0TEST", rx("CQ RP80AB KO85", NOW_S - 600), tx("RP80AB Q0TEST EN52AB", NOW_S - 15)), NOW_S + 585);
    expect(sentIn(heardIt)).toEqual(["RP80AB Q0TEST EN52"]);
    expect(sentIn(checkHeard(batch("Q0TEST", tx("RP80AB Q0TEST EN52")), NOW_S))).toEqual(["RP80 Q0TEST EN52"]);
    // Decoded too long before, or only after: not the station being worked.
    expect(sentIn(checkHeard(batch("Q0TEST", rx("CQ RP80AB KO85", NOW_S - 660), tx("RP80AB Q0TEST EN52")), NOW_S))).toEqual(["RP80 Q0TEST EN52"]);
    expect(sentIn(checkHeard(batch("Q0TEST", tx("RP80AB Q0TEST EN52", NOW_S - 60), rx("CQ RP80AB KO85", NOW_S - 45)), NOW_S))).toEqual(["RP80 Q0TEST EN52"]);
    // Word 1 is never spared by its place (review of 49bfa75).
    expect(sentIn(checkHeard(batch("Q0TEST", tx("JO22OI Q0TEST")), NOW_S))).toEqual(["JO22 Q0TEST"]);
  });

  it("a history part is stored cut", async () => {
    const day = Date.UTC(2022, 2, 1) / 1000;
    const line = { ...batch("Q0TEST", rx("CQ Q1XYZ FN31", day + 3600), tx("Q1XYZ Q0TEST EN52AB", day + 3615)), hist: true };
    const request = new Request("https://api.example/v0/heard/history?fmt=2", { method: "POST", body: gzipSync(`${JSON.stringify(line)}\n`), headers: { "osn-install-key": "a".repeat(40) } });
    const got = await checkHistoryPart(request, NOW_S);
    expect(got.ok).toBe(true);
    const stored = JSON.parse((await gunzip(got.ok ? got.part.gz : new Uint8Array())).trim());
    expect(stored.slots[1].msg).toBe("Q1XYZ Q0TEST EN52");
  });
});

describe("promise 5, live: the station being worked may have been decoded in an earlier request", () => {
  let db: DatabaseSync;
  let alarmAt: number | null;
  let objects: Map<string, Uint8Array>;
  let env: Record<string, unknown>;
  let heard: InstanceType<typeof Heard>;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW_S * 1000);
    db = new DatabaseSync(":memory:");
    alarmAt = null;
    objects = new Map();
    const sql = {
      exec(query: string, ...bindings: unknown[]) {
        const rows = db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
        return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
      },
    };
    const ctx = { storage: { sql, transactionSync: <T>(f: () => T) => f(), getAlarm: async () => alarmAt, setAlarm: async (t: number) => void (alarmAt = t) }, blockConcurrencyWhile: (f: () => Promise<void>) => f() };
    const bucket = {
      put: async (key: string, data: Uint8Array) => void objects.set(key, new Uint8Array(data)),
      get: async (key: string) => (objects.has(key) ? { body: new Blob([objects.get(key)!]).stream() } : null),
      list: async () => ({ objects: [], truncated: false }),
      delete: async () => {},
    };
    env = { HEARD_ON: "on", ARCHIVE: bucket };
    heard = new Heard(ctx as never, env as never);
    env.HEARD = { getByName: () => heard };
  });
  afterEach(() => vi.useRealTimers());

  const send = async (b: unknown) => {
    const r = await heardRoute(new Request("https://api.example/v0/heard", { method: "POST", body: JSON.stringify({ batches: [b] }), headers: { "cf-connecting-ip": "192.0.2.1" } }), env as never);
    expect(r.status).toBe(200);
  };
  const storedTx = async () => {
    for (let i = 0; i < 10 && alarmAt !== null; i++) {
      vi.setSystemTime(Math.max(Date.now(), alarmAt));
      alarmAt = null;
      await heard.alarm();
    }
    const lines = await Promise.all([...objects.values()].map(gunzip));
    return lines.join("\n").split("\n").filter(Boolean).flatMap((l: string) => JSON.parse(l).slots.filter((s: any) => s.tx).map((s: any) => s.msg));
  };

  it("a decode in the request before keeps the worked station whole; another callsign's decodes do not", async () => {
    await send(batch("Q0TEST", rx("CQ RP80AB KO85", NOW_S - 30)));
    await send(batch("W9XYZ", rx("CQ GB22GD IO91", NOW_S - 30)));
    vi.setSystemTime(NOW_S * 1000 + 15_000);
    await send(batch("Q0TEST", tx("RP80AB Q0TEST EN52AB", NOW_S - 15), tx("GB22GD Q0TEST EN52", NOW_S)));
    expect(await storedTx()).toEqual(["RP80AB Q0TEST EN52", "GB22 Q0TEST EN52"]);
  });
});
