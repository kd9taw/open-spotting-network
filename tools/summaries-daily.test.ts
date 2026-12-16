// Decision 124's hourly summaries, made by a daily run (tools/summaries-daily.mjs, the
// Summaries workflow) from the capture bucket into the cards' bucket under summaries/v1/.
// The buckets are in memory here; the capture is made up, with Q-prefixed calls.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { FIRST_HOUR, MAX_DAYS, daily } from "./summaries-daily.mjs";

const DAY = "2026-12-06";
const START = Date.parse(`${DAY}T00:00:00Z`);
const NOW = START + 2 * 86_400_000; // two days later: the day is closed
const ENV = { CARDS_R2_ENDPOINT: "https://r2.invalid", CARDS_R2_ACCESS_KEY_ID: "x", CARDS_R2_SECRET_ACCESS_KEY: "x", CAPTURE_R2_ACCESS_KEY_ID: "x", CAPTURE_R2_SECRET_ACCESS_KEY: "x" };
const dayPlus = (day: string, k: number) => new Date(Date.parse(`${day}T00:00:00Z`) + k * 86_400_000).toISOString().slice(0, 10);

/** Five senders in EN each heard by five receivers in JO in the hour starting `h` (seconds), and one lone pair. */
const hourSpots = (h: number) => [
  ...Array.from({ length: 5 }, (_, i) => Array.from({ length: 5 }, (_, j) => ({
    band: "20m", mode: "FT8", snrDb: -10, rxTime: h + 60, senderCall: `Q0${i}S`, senderGrid: "EN52", receiverCall: `Q1${j}R`, receiverGrid: "JO31",
  }))).flat(),
  { band: "40m", mode: "FT8", snrDb: -5, rxTime: h + 90, senderCall: "Q0LONE", senderGrid: "FN20", receiverCall: "Q1LONE", receiverGrid: "IO91" },
];
const gz = (spots: object[]) => gzipSync(spots.map((s) => JSON.stringify(s)).join("\n") + "\n");

/** A day's capture as the Worker stores it: one object at each half hour, stored under the day it was stored on. */
function captureOf(day: string, fromHour = 0): Map<string, Buffer> {
  const m = new Map<string, Buffer>();
  const start = Date.parse(`${day}T00:00:00Z`);
  for (let k = fromHour; k < 24; k++) {
    const at = start + k * 3_600_000 + 30 * 60_000;
    m.set(`capture/${day}/${at}.gz`, gz(hourSpots(at / 1000 - 30 * 60)));
  }
  // The last hour's reports closed after midnight, stored under the next day: nothing in this day's hours.
  m.set(`capture/${dayPlus(day, 1)}/${start + 86_400_000 + 60_000}.gz`, gz([]));
  return m;
}

/** An in-memory bucket with the client's get, put, del and list; records every write. */
function memory(held = new Map<string, Buffer>()) {
  const writes: { method: string; key: string }[] = [];
  return {
    held, writes,
    async get(key: string) { return held.has(key) ? Buffer.from(held.get(key)!) : null; },
    async put(key: string, body: Buffer | string) { writes.push({ method: "PUT", key }); held.set(key, Buffer.from(body)); },
    async del(key: string) { writes.push({ method: "DELETE", key }); held.delete(key); },
    async list(prefix: string) { return { keys: [...held.keys()].filter((k) => k.startsWith(prefix)).sort(), prefixes: [] }; },
  };
}
const capture = (held: Map<string, Buffer>) => {
  const { get, list } = memory(held);
  return { get, list };
};
const hours = (from = 0) => Array.from({ length: 24 - from }, (_, k) => String(k + from).padStart(2, "0"));
const csv = (b: Buffer) => gunzipSync(b).toString().trim().split("\n");
const quiet = { log: () => {} };

describe("the daily summaries run", () => {
  it("makes a day's 24 hourly files under summaries/v1/<day>/, then its done marker, from the capture", async () => {
    const bucket = memory();
    expect(await daily({ ...ENV, SUMMARIES_DAY: DAY, SUMMARIES_FROM: DAY }, NOW, { capture: capture(captureOf(DAY)), bucket, ...quiet })).toBe(0);
    const keys = [...bucket.held.keys()].sort();
    expect(keys).toEqual([...hours().map((h) => `summaries/v1/${DAY}/${h}.csv.gz`), `summaries/v1/${DAY}/done.json`, `summaries/v1/${DAY}/ledger.csv.gz`]);
    expect(bucket.writes.at(-1)).toEqual({ method: "PUT", key: `summaries/v1/${DAY}/done.json` });
    for (const h of hours()) {
      const lines = csv(bucket.held.get(`summaries/v1/${DAY}/${h}.csv.gz`)!);
      const hour = START / 1000 + Number(h) * 3600;
      // The header, the band's world row and the one published cell; the lone 40m pair is withheld.
      expect(lines).toEqual([
        "v,hour,band,mode,from,to,reports,senders,receivers,pairs,mutual,snr10,snr50,snr90",
        `1,${hour},20m,FT8,*,*,25,5,5,25,0,-10,-10,-10`,
        `1,${hour},20m,FT8,EN,JO,25,5,5,25,0,-10,-10,-10`,
      ]);
    }
    const done = JSON.parse(bucket.held.get(`summaries/v1/${DAY}/done.json`)!.toString());
    expect(done).toMatchObject({ v: 1, day: DAY, hours: hours() });
    // No callsign anywhere in what is written.
    for (const b of bucket.held.values()) expect(gunzipOrText(b)).not.toMatch(/Q[0-9]/);
  });

  it("counts the last hour's reports stored after midnight, under the next day", async () => {
    const held = captureOf(DAY);
    const h23 = START / 1000 + 23 * 3600;
    held.set(`capture/${dayPlus(DAY, 1)}/${START + 86_400_000 + 60_000}.gz`, gz(hourSpots(h23)));
    const bucket = memory();
    expect(await daily({ ...ENV, SUMMARIES_DAY: DAY, SUMMARIES_FROM: DAY }, NOW, { capture: capture(held), bucket, ...quiet })).toBe(0);
    // Hour 23 holds its own half-hour object's reports and the late ones: 25 + 25.
    expect(csv(bucket.held.get(`summaries/v1/${DAY}/23.csv.gz`)!)[2]).toBe(`1,${h23},20m,FT8,EN,JO,50,5,5,25,0,-10,-10,-10`);
    expect(csv(bucket.held.get(`summaries/v1/${DAY}/22.csv.gz`)!)[2]).toMatch(/,EN,JO,25,/);
  });

  it("skips a day already complete, and builds it again only when forced", async () => {
    const bucket = memory();
    const stores = { capture: capture(captureOf(DAY)), bucket, ...quiet };
    await daily({ ...ENV, SUMMARIES_DAY: DAY, SUMMARIES_FROM: DAY }, NOW, stores);
    const n = bucket.writes.length;
    expect(await daily({ ...ENV, SUMMARIES_DAY: DAY, SUMMARIES_FROM: DAY }, NOW, stores)).toBe(0);
    expect(bucket.writes.length).toBe(n);
    expect(await daily({ ...ENV, SUMMARIES_DAY: DAY, SUMMARIES_FROM: DAY, SUMMARIES_FORCE: "1" }, NOW, stores)).toBe(0);
    expect(bucket.writes.length).toBeGreaterThan(n);
    // Forced, the marker goes first, so a run stopped part way leaves the day incomplete.
    expect(bucket.writes[n]).toEqual({ method: "DELETE", key: `summaries/v1/${DAY}/done.json` });
  });

  it("rewrites a partial day whole: every hour again, and an hour file the capture no longer makes is removed", async () => {
    const bucket = memory(new Map([
      [`summaries/v1/${DAY}/05.csv.gz`, gzipSync("junk\n")],
      [`summaries/v1/${DAY}/stray.csv.gz`, gzipSync("junk\n")],
    ]));
    expect(await daily({ ...ENV, SUMMARIES_DAY: DAY, SUMMARIES_FROM: DAY }, NOW, { capture: capture(captureOf(DAY)), bucket, ...quiet })).toBe(0);
    expect(csv(bucket.held.get(`summaries/v1/${DAY}/05.csv.gz`)!)).toHaveLength(3);
    expect(bucket.held.has(`summaries/v1/${DAY}/stray.csv.gz`)).toBe(false);
    expect(bucket.held.has(`summaries/v1/${DAY}/done.json`)).toBe(true);
  });

  it("fails, and leaves the day incomplete, when a file read back is not what was written", async () => {
    const bucket = memory();
    const real = bucket.get;
    bucket.get = async (key: string) => (key.endsWith("/07.csv.gz") ? gzipSync("other\n") : real(key));
    expect(await daily({ ...ENV, SUMMARIES_DAY: DAY, SUMMARIES_FROM: DAY }, NOW, { capture: capture(captureOf(DAY)), bucket, ...quiet })).toBe(1);
    expect(bucket.held.has(`summaries/v1/${DAY}/done.json`)).toBe(false);
  });

  it("writes nothing outside summaries/ in the cards' bucket, and never writes the capture", async () => {
    const bucket = memory();
    const cap = memory(captureOf(DAY));
    await daily({ ...ENV, SUMMARIES_DAY: DAY, SUMMARIES_FROM: DAY, SUMMARIES_FORCE: "1" }, NOW, { capture: cap, bucket, ...quiet });
    expect(bucket.writes.length).toBeGreaterThan(0);
    for (const w of bucket.writes) expect(w.key, w.method).toMatch(/^summaries\/v1\//);
    expect(cap.writes).toEqual([]);
  });

  it("starts at the first complete hour, 2026-12-04 15Z, and builds no day before it", async () => {
    expect(FIRST_HOUR).toBe(Date.parse("2026-12-04T15:00:00Z"));
    const first = "2026-12-04";
    const cap = new Map([...captureOf("2026-12-03"), ...captureOf(first, 10)]);
    const bucket = memory();
    expect(await daily({ ...ENV, SUMMARIES_DAY: first, SUMMARIES_FROM: "2026-12-01" }, NOW, { capture: capture(cap), bucket, ...quiet })).toBe(0);
    expect([...bucket.held.keys()].sort()).toEqual([...hours(15).map((h) => `summaries/v1/${first}/${h}.csv.gz`), `summaries/v1/${first}/done.json`, `summaries/v1/${first}/ledger.csv.gz`]);
  });

  it(`builds at most ${3} incomplete days a run, oldest first, and says how many are left`, async () => {
    expect(MAX_DAYS).toBe(3);
    const days = [0, 1, 2, 3, 4].map((k) => dayPlus(DAY, k));
    const cap = new Map(days.flatMap((d) => [...captureOf(d)]));
    const bucket = memory();
    const said: string[] = [];
    const last = days.at(-1)!;
    const now = Date.parse(`${last}T00:00:00Z`) + 2 * 86_400_000;
    expect(await daily({ ...ENV, SUMMARIES_DAY: last, SUMMARIES_FROM: days[0] }, now, { capture: capture(cap), bucket, log: (m: string) => said.push(m) })).toBe(0);
    const built = () => days.filter((d) => bucket.held.has(`summaries/v1/${d}/done.json`));
    expect(built()).toEqual(days.slice(0, 3));
    expect(said.join("\n")).toMatch(/2 days left/);
    await daily({ ...ENV, SUMMARIES_DAY: last, SUMMARIES_FROM: days[0] }, now, { capture: capture(cap), bucket, ...quiet });
    expect(built()).toEqual(days);
  }, 30_000);

  it("by default looks at the week ending yesterday, and builds a day only once it is closed", async () => {
    const bucket = memory();
    const now = START + 86_400_000 + 5 * 60_000; // 00:05Z the next day: DAY's last hour is not closed
    expect(await daily(ENV, now, { capture: capture(captureOf(DAY)), bucket, ...quiet })).toBe(0);
    expect(bucket.held.has(`summaries/v1/${DAY}/done.json`)).toBe(false);
    expect(await daily(ENV, now + 3_600_000, { capture: capture(captureOf(DAY)), bucket, ...quiet })).toBe(0);
    expect(bucket.held.has(`summaries/v1/${DAY}/done.json`)).toBe(true);
  });

  it("with a secret missing, does nothing and succeeds", async () => {
    const bucket = memory();
    expect(await daily({ ...ENV, CAPTURE_R2_SECRET_ACCESS_KEY: "" }, NOW, { capture: capture(captureOf(DAY)), bucket, ...quiet })).toBe(0);
    expect(bucket.writes).toEqual([]);
  });

  it("the workflow: daily after the cards' run and by hand, main only, the cards environment, a large heap, pinned actions", () => {
    const yml = readFileSync(".github/workflows/summaries.yml", "utf8");
    const code = yml.replace(/^\s*#.*$/gm, "");
    expect(code).toMatch(/schedule:\n\s+- cron: "40 1 \* \* \*"\n\s+- cron: "40 6 \* \* \*"/);
    expect(code).toMatch(/workflow_dispatch:/);
    expect(code).not.toMatch(/pull_request|push:/);
    expect(code).toMatch(/permissions:\n\s+contents: read\n/);
    expect(code).not.toMatch(/write/);
    expect(code).toMatch(/if: github.repository == 'kd9taw\/open-spotting-network' && github.ref == 'refs\/heads\/main'/);
    expect(code).toMatch(/\n    environment: cards\n/);
    expect(code).toMatch(/persist-credentials: false/);
    expect(code).toMatch(/NODE_OPTIONS: --max-old-space-size=\d{4,}/);
    for (const u of yml.matchAll(/uses: (\S+)(.*)$/gm)) {
      expect(u[1], u[0]).toMatch(/@[0-9a-f]{40}$/);
      expect(u[2], u[0]).toMatch(/^ # v\d/);
    }
    for (const s of Object.keys(ENV)) expect(code.match(new RegExp(`\\$\\{\\{ secrets\\.${s} \\}\\}`, "g")), s).toHaveLength(1);
    expect(code).not.toMatch(/run:.*\$\{\{\s*(secrets|inputs)\./);
  });
});

// Decision 208: the reliability table's private daily record (the ledger), made by the same run
// from the same capture. One row per band, mode, pair of different fields and UTC hour in which
// both ends were active; `open` says whether the pair's own cell passed decision 129's rule.
describe("the daily ledger", () => {
  const H = (k: number) => START / 1000 + k * 3600;
  type S = { band?: string; mode?: string; s: string; sg: string; r: string; rg: string; t: number; n?: number };
  const spot = ({ band = "20m", mode = "FT8", s, sg, r, rg, t }: S) => ({ band, mode, snrDb: -10, rxTime: t, senderCall: s, senderGrid: sg, receiverCall: r, receiverGrid: rg });
  /** `ns` senders in field `sg` each heard by `nr` receivers in field `rg`, in the hour starting `h`. */
  const grid = (h: number, sg: string, rg: string, ns: number, nr: number, more: Partial<S> = {}) =>
    Array.from({ length: ns }, (_, i) => Array.from({ length: nr }, (_, j) => spot({ s: `Q0${sg}${i}`, sg: `${sg}52`, r: `Q1${rg}${j}`, rg: `${rg}31`, t: h + 60, ...more }))).flat();
  /** The made-up day: what each hour holds, and the ledger rows it must give. */
  const DAY_SPOTS: Record<number, object[]> = {
    // Both ends active, the cell passes: open.
    0: grid(H(0), "EN", "JO", 5, 5),
    // Five senders in EN but one receiver in JO, and no other cell with five JO receivers: JO is not active, no row.
    1: grid(H(1), "EN", "JO", 5, 1),
    // Active senders EN (its JO cell) and FN (five senders, one IO receiver); active receivers JO and IO (KP's
    // cell has five IO receivers, though KP, one sender, is not active). Every active pair has a row, closed ones as 0.
    2: [...grid(H(2), "EN", "JO", 5, 5), ...grid(H(2), "FN", "IO", 5, 1), ...grid(H(2), "KP", "IO", 1, 5)],
    // Both ends active, but one sender made over half the cell's reports: measured and closed.
    3: [...grid(H(3), "EN", "JO", 5, 5), ...Array.from({ length: 30 }, () => spot({ s: "Q0EN0", sg: "EN52", r: "Q1JO0", rg: "JO31", t: H(3) + 70 }))],
    // A field to itself is not a pair: no row, though both ends are active.
    4: grid(H(4), "JO", "JO", 5, 5),
    // FT4 has its own rows; WSPR and a band outside the list (bandName's "other") are not in the ledger; reports without a locator change nothing.
    5: [...grid(H(5), "EN", "JO", 5, 5, { mode: "FT4" }), ...grid(H(5), "EN", "JO", 5, 5, { mode: "WSPR" }), ...grid(H(5), "EN", "JO", 5, 5, { band: "13cm" }),
      ...grid(H(5), "EN", "JO", 5, 5, { sg: "", rg: "" })],
    // Two bands in one hour, in wavelength order.
    6: [...grid(H(6), "EN", "JO", 5, 5), ...grid(H(6), "EN", "JO", 5, 5, { band: "40m" })],
    // Hours 7 to 23 are empty but for one lone pair: no row.
    ...Object.fromEntries(Array.from({ length: 17 }, (_, k) => [k + 7, [spot({ band: "40m", s: "Q0LONE", sg: "FN20", r: "Q1LONE", rg: "IO91", t: H(k + 7) + 90 })]])),
  };
  const EXPECTED = [
    "v,hour,band,mode,from,to,open",
    `1,${H(0)},20m,FT8,EN,JO,1`,
    `1,${H(2)},20m,FT8,EN,IO,0`,
    `1,${H(2)},20m,FT8,EN,JO,1`,
    `1,${H(2)},20m,FT8,FN,IO,0`,
    `1,${H(2)},20m,FT8,FN,JO,0`,
    `1,${H(3)},20m,FT8,EN,JO,0`,
    `1,${H(5)},20m,FT4,EN,JO,1`,
    `1,${H(6)},40m,FT8,EN,JO,1`,
    `1,${H(6)},20m,FT8,EN,JO,1`,
  ];
  const ledgerCapture = () => {
    const m = new Map<string, Buffer>();
    for (let k = 0; k < 24; k++) m.set(`capture/${DAY}/${START + k * 3_600_000 + 30 * 60_000}.gz`, gz(DAY_SPOTS[k]!));
    return m;
  };
  const LEDGER = `summaries/v1/${DAY}/ledger.csv.gz`;
  const run = (bucket: ReturnType<typeof memory>, extra: Record<string, string> = {}) =>
    daily({ ...ENV, SUMMARIES_DAY: DAY, SUMMARIES_FROM: DAY, ...extra }, NOW, { capture: capture(ledgerCapture()), bucket, ...quiet });

  it("holds exactly the pair-hours where both ends were active, closed ones as 0, and no callsign", async () => {
    const bucket = memory();
    expect(await run(bucket)).toBe(0);
    expect(csv(bucket.held.get(LEDGER)!)).toEqual(EXPECTED);
    expect(gunzipSync(bucket.held.get(LEDGER)!).toString()).not.toMatch(/Q[0-9]/);
    // Written before the done marker, which records its rows and hash.
    const keys = bucket.writes.map((w) => w.key);
    expect(keys.indexOf(LEDGER)).toBeLessThan(keys.lastIndexOf(`summaries/v1/${DAY}/done.json`));
    const done = JSON.parse(bucket.held.get(`summaries/v1/${DAY}/done.json`)!.toString());
    expect(done.ledger).toEqual({ v: 1, rows: EXPECTED.length - 1, open: 5, sha256: createHash("sha256").update(bucket.held.get(LEDGER)!).digest("hex") });
  });

  it("is byte-identical when the day is built again", async () => {
    const bucket = memory();
    await run(bucket);
    const first = bucket.held.get(LEDGER)!;
    await run(bucket, { SUMMARIES_FORCE: "1" });
    expect(bucket.held.get(LEDGER)!.equals(first)).toBe(true);
    // And from a fresh bucket.
    const other = memory();
    await run(other);
    expect(other.held.get(LEDGER)!.equals(first)).toBe(true);
  });

  it("a day marked done before the ledger existed is built again, once", async () => {
    const bucket = memory();
    await run(bucket);
    bucket.held.delete(LEDGER);
    bucket.held.set(`summaries/v1/${DAY}/done.json`, Buffer.from(JSON.stringify({ v: 1, day: DAY, hours: [], rows: 0, reports: 0, built: "x" })));
    await run(bucket);
    expect(csv(bucket.held.get(LEDGER)!)).toEqual(EXPECTED);
    const n = bucket.writes.length;
    await run(bucket);
    expect(bucket.writes.length).toBe(n);
  });

  it("leaves the hourly summaries as they were: the same bytes as before the ledger", async () => {
    const bucket = memory();
    await run(bucket);
    const hashes = hours().map((h) => createHash("sha256").update(bucket.held.get(`summaries/v1/${DAY}/${h}.csv.gz`)!).digest("hex").slice(0, 16));
    // Made on main before the ledger was added (389d98b), from this same made-up day.
    expect(hashes.join(" ")).toBe(HOUR_HASHES);
  });

  it("nothing public reads or serves it: no Worker source names its key, and the Worker does not import the builder", () => {
    const code = (f: string) => readFileSync(`src/${f}`, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    for (const f of readdirSync("src", { recursive: true }) as string[]) {
      if (!f.endsWith(".ts")) continue;
      expect(code(f), f).not.toMatch(/summaries\/|ledger\.csv/i);
      if (f !== "summary.ts") expect(code(f), f).not.toMatch(/from "\.\/summary"/);
    }
    // The run writes it to the cards' bucket under summaries/ only (tested above), which no route lists.
    expect(readFileSync("wrangler.jsonc", "utf8")).not.toMatch(/ledger|summaries/i);
  });
});

const HOUR_HASHES = "8ded43435d146dab 17ab543c4bb9e76d d3fd70066266d4dd 17ab543c4bb9e76d 965b98c1e5bb8e87 e8753563b511aa5f 96c74f4d75aab0c5 17ab543c4bb9e76d 17ab543c4bb9e76d 17ab543c4bb9e76d 17ab543c4bb9e76d 17ab543c4bb9e76d 17ab543c4bb9e76d 17ab543c4bb9e76d 17ab543c4bb9e76d 17ab543c4bb9e76d 17ab543c4bb9e76d 17ab543c4bb9e76d 17ab543c4bb9e76d 17ab543c4bb9e76d 17ab543c4bb9e76d 17ab543c4bb9e76d 17ab543c4bb9e76d 17ab543c4bb9e76d";

function gunzipOrText(b: Buffer): string {
  try {
    return gunzipSync(b).toString();
  } catch {
    return b.toString();
  }
}
