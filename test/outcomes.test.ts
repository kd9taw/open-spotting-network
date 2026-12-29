import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));

const { Outcomes } = await import("../src/outcomes");

/** Just enough of the Durable Object's SQLite to run `Outcomes`, keeping every value it is given. */
class FakeSql {
  given: unknown[] = [];
  counts = new Map<string, number>();
  salts = new Map<number, string>();
  senders: unknown[] = [];
  exec(query: string, ...params: unknown[]) {
    this.given.push(query, ...params);   // the query text too: an address pasted into it must be caught
    let out: unknown[] = [];
    if (query.startsWith("SELECT n FROM counts")) {
      const n = this.counts.get(`${params[0]} ${params[1]}`);
      out = n === undefined ? [] : [{ n }];
    } else if (query.startsWith("INSERT INTO counts")) {
      const k = `${params[0]} ${params[1]}`;
      this.counts.set(k, (this.counts.get(k) ?? 0) + 1);
    } else if (query.startsWith("INSERT OR IGNORE INTO salts")) {
      if (!this.salts.has(params[0] as number)) this.salts.set(params[0] as number, params[1] as string);
    } else if (query.startsWith("SELECT salt FROM salts")) {
      out = [{ salt: this.salts.get(params[0] as number) }];
    } else if (query.startsWith("INSERT OR IGNORE INTO outcome_rows")) {
      this.senders.push(params[1]);
      out = [{ id: this.senders.length }];
    } else if (query.startsWith("SELECT trimmed, swept, cut FROM score_looked")) {
      out = [{ trimmed: 0, swept: 0, cut: 0 }];
    }
    return { toArray: () => out, one: () => out[0] };
  }
}

const ADDRESS = "203.0.113.7";
let sql: FakeSql;
let outcomes: InstanceType<typeof Outcomes>;

beforeEach(() => {
  sql = new FakeSql();
  const ctx = {
    storage: { sql, getAlarm: async () => null, setAlarm: async () => {} },
    blockConcurrencyWhile: (f: () => Promise<void>) => f(),
  };
  outcomes = new Outcomes(ctx as never, {} as never);
});

const t = () => Math.floor(Date.now() / 1000) - 700;
const call = (n: number) => ({
  v: 1, kind: "call", call: "W9XYZ", app: "nexus/1.2.3", t: t() - n, band: "20m", mode: "FT8",
  me: "EN52", dx: "QA1XYZ", snr: -14, snrAge: 30, ntx: 4, init: "me", p: 0.31, shown: false, ok: true, logged: true,
});
const station = { v: 1, call: "KD9TAW", powerW: 100, antenna: { kind: "dipole", note: "inverted V", heightM: 12, direction: "fixed", gainDbi: 2.1 }, grid: "EN52" };
const ask = { v: 1, call: "W9XYZ", grid: "EN52", band: "20m", mode: "FT8", targets: [], keep: false };

describe("the sender's address", () => {
  it("never reaches storage, from any of the three intakes", async () => {
    expect((await outcomes.addOutcomes([call(0)], ADDRESS)).accepted).toBe(1);
    expect(await outcomes.setStation(station, ADDRESS)).toEqual({});
    expect((await outcomes.admitScore(ask, ADDRESS)).request).toBeDefined();
    expect(sql.counts.size).toBe(4);
    expect(sql.given.filter((v) => String(v).includes(ADDRESS))).toEqual([]);
  });

  it("still limits one address, and counts another apart from it", async () => {
    for (let i = 0; i < 20; i++) expect(await outcomes.setStation(station, ADDRESS)).toEqual({});
    expect((await outcomes.setStation(station, ADDRESS)).error).toMatchObject({ status: 429 });
    expect(await outcomes.setStation(station, "203.0.113.8")).toEqual({});

    for (let i = 0; i < 240; i++) expect((await outcomes.admitScore(ask, ADDRESS)).request).toBeDefined();
    expect((await outcomes.admitScore(ask, ADDRESS)).error).toMatchObject({ status: 429 });
    expect((await outcomes.admitScore(ask, "203.0.113.8")).request).toBeDefined();

    for (let i = 0; i < 4; i++) expect((await outcomes.addOutcomes(Array.from({ length: 50 }, (_, j) => call(i * 50 + j)), ADDRESS)).accepted).toBe(50);
    expect((await outcomes.addOutcomes([call(999)], ADDRESS)).error).toMatchObject({ status: 429 });
    expect((await outcomes.addOutcomes([call(998)], "203.0.113.8")).accepted).toBe(1);
  });

  it("is stored with a record only as the day's marker", async () => {
    await outcomes.addOutcomes([call(0)], ADDRESS);
    await outcomes.addOutcomes([call(1)], ADDRESS);
    await outcomes.addOutcomes([call(2)], "203.0.113.8");
    expect(sql.senders).toEqual([expect.stringMatching(/^[0-9a-f]{16}$/), sql.senders[0], expect.not.stringMatching(String(sql.senders[0]))]);
  });
});
