// Decision 124's hourly summaries, made by a daily run (tools/summaries-daily.mjs, the
// Summaries workflow) from the capture bucket into the cards' bucket under summaries/v1/.
// The buckets are in memory here; the capture is made up, with Q-prefixed calls.
import { readFileSync } from "node:fs";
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
    expect(keys).toEqual([...hours().map((h) => `summaries/v1/${DAY}/${h}.csv.gz`), `summaries/v1/${DAY}/done.json`]);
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
    expect([...bucket.held.keys()].sort()).toEqual([...hours(15).map((h) => `summaries/v1/${first}/${h}.csv.gz`), `summaries/v1/${first}/done.json`]);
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

function gunzipOrText(b: Buffer): string {
  try {
    return gunzipSync(b).toString();
  } catch {
    return b.toString();
  }
}
