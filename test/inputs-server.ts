// The server of the score inputs' tests: the real Outcomes and FeedBridge objects, each over a
// real SQLite, behind the real routes. Each test file mocks the platform's modules and passes
// the classes in. Every callsign is made up (Q0 prefix).
import { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import type { FeedBridge } from "../src/feed-bridge";
import type { Outcomes } from "../src/outcomes";
import type { ScoreNote } from "../src/intake";
import type { Spot } from "../src/spot";
import golden from "./score-inputs-golden.json";

export const TOKEN = "owner-token";
type Classes = { Outcomes: typeof Outcomes; FeedBridge: typeof FeedBridge; worker: { fetch(r: Request, env: Env): Promise<Response> } };

/** ctx over one database, so a second object over it is a restart. `fault` is called before each query and may throw. */
export function ctxOver(db: DatabaseSync, hooks: { fault?: (query: string) => void; read?: (query: string, rows: number, bindings: unknown[]) => void } = {}) {
  const sql = {
    databaseSize: 0,
    exec(query: string, ...bindings: unknown[]) {
      hooks.fault?.(query);
      const args = bindings.map((b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : b)) as never[];
      const rows = db.prepare(query).all(...args) as Record<string, unknown>[];
      hooks.read?.(query, rows.length, args);
      return { toArray: () => rows, one: () => rows[0]!, [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  const kv = new Map<string, unknown>();
  // As the platform's: all of `f`'s writes, or none of them when it throws.
  let depth = 0;
  const transactionSync = <T>(f: () => T): T => {
    const name = `t${depth++}`;
    db.prepare(`SAVEPOINT ${name}`).all();
    try {
      const got = f();
      db.prepare(`RELEASE ${name}`).all();
      return got;
    } catch (e) {
      db.prepare(`ROLLBACK TO ${name}`).all();
      db.prepare(`RELEASE ${name}`).all();
      throw e;
    } finally {
      depth--;
    }
  };
  return {
    storage: { sql, transactionSync,  kv: { get: (k: string) => kv.get(k), put: (k: string, v: unknown) => void kv.set(k, v) }, sync: async () => {}, getAlarm: async () => null, setAlarm: async () => {} },
    blockConcurrencyWhile: <T>(f: () => Promise<T>) => f(),
  };
}

export const spotsOf = (row: { at: number; spots: unknown[][] }): Spot[] =>
  row.spots.map(([senderCall, senderGrid, receiverCall, receiverGrid, band, mode, snrDb], i) =>
    ({ sq: i, freqHz: 14074000, senderDxcc: 1, receiverDxcc: 2, rxTime: Math.floor(row.at / 1000) - 30, senderCall, senderGrid, receiverCall, receiverGrid, band, mode, snrDb }) as Spot);

/** `n` spots on a band no test asks about, so that a window is not short for a quiet feed (BandStoreOptions.quietSpots). */
export const filler = (n: number): unknown[][] => Array.from({ length: n }, () => ["Q0FILL", "", "Q0FILLR", "", "6m", "FT8", 0]);

export class Server {
  db = new DatabaseSync(":memory:");
  feedDb = new DatabaseSync(":memory:");
  hooks: Parameters<typeof ctxOver>[1] = {};
  outcomes!: Outcomes;
  feed!: FeedBridge;
  env!: Env;
  /** What the bridge says of each station; the pictures are not under test here. */
  estimates: ({ h: number; basis: "own" | "area" } | null)[] = [];
  /** The bridge's answer for the inputs; tests put another in its place. */
  windowInputs: (q: never) => unknown = (q) => this.feed.windowInputs(q);

  constructor(private c: Classes) {
    this.restart();
    this.env = {
      OUTCOMES: { getByName: () => this.outcomes },
      BRIDGE: { getByName: () => ({ hearsYou: async () => this.estimates, windowInputs: (q: never) => this.windowInputs(q) }) },
      HEARD: { getByName: () => ({ setHistoryAside: async () => 0, undoHistoryAside: async () => 0, setLiveAside: async () => 0, undoLiveAside: async () => 0 }) },
      QUERY_TOKEN: TOKEN,
    } as unknown as Env;
  }
  /** The Outcomes object again over what it stored. */
  restart(vars: Record<string, string> = {}) {
    this.outcomes = new this.c.Outcomes(ctxOver(this.db, this.hooks) as never, { ARCHIVE: { put: async () => {} }, ...vars } as never);
  }
  async startFeed() {
    this.feed = new this.c.FeedBridge(ctxOver(this.feedDb) as never, { ARCHIVE: { put: async () => {} } } as never);
    await (this.feed as unknown as { storing: Promise<void> }).storing;
  }
  addSpots(row: { at: number; spots: unknown[][] }) {
    return (this.feed as unknown as { store: { add(s: Spot[]): Promise<void> } }).store.add(spotsOf(row));
  }
  async call(method: string, path: string, body?: unknown) {
    const r = await this.c.worker.fetch(new Request(`https://api.example${path}`, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "cf-connecting-ip": "203.0.113.7" }, ...(body !== undefined && { body: JSON.stringify(body) }),
    }), this.env);
    return { status: r.status, text: await r.text() };
  }
  async score(body: Record<string, unknown>) {
    const r = await this.call("POST", "/v0/score", { v: 1, call: "Q0OP", grid: "FN31", band: "20m", mode: "FT8", targets: ["Q0DA"], keep: true, ...body });
    if (r.status !== 200) throw new Error(r.text);
    return r.text;
  }
  async outcome(record: unknown) {
    const r = await this.call("POST", "/v0/outcome", { records: [record] });
    if (r.status !== 200 || JSON.parse(r.text).accepted !== 1) throw new Error(r.text);
  }
  /** The copies as GET /v0/scores gives them. */
  async copies() {
    return JSON.parse((await this.call("GET", "/v0/scores")).text) as { id: number; at: number; note: ScoreNote }[];
  }
  async lastCopy() {
    return (await this.copies()).at(-1)!;
  }
  alarm() {
    return this.outcomes.alarm();
  }
}

/** Plays the golden file's rows, records and requests through a server in the order they happened. */
export async function playGolden(c: Classes) {
  const s = new Server(c);
  vi.setSystemTime(golden.rows[0]!.at - 60_000);
  await s.startFeed();
  // Every 5 minutes hold a row: from the first request's window on, each alone is enough for a feed that is not quiet.
  const busyFrom = golden.requests[0]!.at - 1_800_000;
  const events = [
    ...golden.rows.map((x) => ({ at: x.at, order: 0, run: () => s.addSpots(x.at < busyFrom ? x : { at: x.at, spots: [...x.spots, ...filler(5_000)] }) })),
    ...golden.records.map((x) => ({ at: x.at, order: 1, run: () => s.outcome(x.record) })),
    ...golden.requests.map((x) => ({
      at: x.at, order: 2,
      run: async () => {
        s.estimates = x.targets.map((t) => ({ h: t.h, basis: t.basis as "own" | "area" }));
        await s.score({ call: x.call, band: x.band, targets: x.targets.map((t) => (t.snr === null ? t.call : { call: t.call, snr: t.snr })) });
      },
    })),
  ].sort((a, b) => a.at - b.at || a.order - b.order);
  for (const e of events) {
    vi.setSystemTime(e.at);
    await e.run();
  }
  return s;
}
