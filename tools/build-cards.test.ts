// The station report card's offline core, tools/build-cards.mjs (decisions 161 and 170).
// It lives with the tools because it reads files: the Worker's typecheck has no Node types.
// The fixture capture is made up, with Q-prefixed calls, which no country is given.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { decodeHour } from "../src/station-model";
import { CREDIT, shardOf } from "../src/cards";
import { ATTRIBUTION } from "../src/intake";
import { valid } from "../test/json-schema";
import checkSchema from "../schema/v0/cards-check-reply.schema.json";
import { buildPairs, poolRuns, study } from "./build-cards.mjs";

const DAY = "2026-12-05", START = Date.parse(`${DAY}T00:00:00Z`) / 1000;
const dir = mkdtempSync(join(tmpdir(), "cards-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const spot = (o: Record<string, unknown>) => ({ sq: 1, freqHz: 14074000, band: "20m", mode: "FT8", snrDb: -10, rxTime: START + 60, senderCall: "Q1AA", senderGrid: "FN42", senderDxcc: 0, receiverCall: "Q2BB", receiverGrid: "JO31", receiverDxcc: 0, ...o });
/** A capture file stored at unix second `at`. */
const store = (at: number, rows: Record<string, unknown>[]) => writeFileSync(join(dir, "capture", `${at * 1000}.gz`), gzipSync(rows.map((r) => JSON.stringify(spot(r))).join("\n") + "\n"));

describe("hour tables from the capture", () => {
  it("are built per mode and UTC hour; a report stored over 10 minutes after its hour ends is late", () => {
    rmSync(join(dir, "capture"), { recursive: true, force: true });
    mkdirSync(join(dir, "capture"), { recursive: true });
    store(START - 3600, [{ rxTime: START + 60 }]); // stored before the day's window: not read
    store(START + 90, [{}, { snrDb: -4 }, { mode: "FT4" }, { band: "2m" }, { rxTime: START - 30 }]);
    store(START + 3600 + 9 * 60, [{ snrDb: 0, senderCall: "Q3CC" }]); // hour 0, 9 minutes after it ends: kept
    store(START + 3600 + 11 * 60, [{ snrDb: 0, senderCall: "Q4DD" }, { rxTime: START + 3600 + 30 }]); // hour 0 now late; hour 1 kept
    const out = buildPairs(DAY, join(dir, "capture"), join(dir, "pairs"));
    expect(out).toMatchObject({ files: 3, rows: 7, used: 5, late: 1, hours: 2, pairHours: { FT8: 3, FT4: 1 } });
    const h0 = decodeHour(gunzipSync(readFileSync(join(dir, "pairs", "FT8", DAY, "00.bin.gz"))));
    expect(h0.calls).toEqual(["Q1AA", "Q2BB", "Q3CC"]);
    expect([...h0.snrSum]).toEqual([-14, 0]);
    expect([...h0.count]).toEqual([2, 1]);
    expect(decodeHour(gunzipSync(readFileSync(join(dir, "pairs", "FT4", DAY, "00.bin.gz")))).band.length).toBe(1);
    expect(existsSync(join(dir, "pairs", "FT8", DAY, "01.bin.gz"))).toBe(true);
  });
});

describe("capture lines the hour tables refuse", () => {
  it("are skipped and counted: a line that is not an object, a call that is not a call, a dB out of range", () => {
    rmSync(join(dir, "capture"), { recursive: true, force: true });
    mkdirSync(join(dir, "capture"), { recursive: true });
    const lines = ["null", "5", "[1]", '"x"', JSON.stringify(spot({})), JSON.stringify(spot({ receiverCall: "Q2BB\nQ3CC" })), JSON.stringify(spot({ snrDb: 1e6 }))];
    writeFileSync(join(dir, "capture", `${(START + 90) * 1000}.gz`), gzipSync(lines.join("\n") + "\n"));
    const out = buildPairs(DAY, join(dir, "capture"), join(dir, "pairs-refused"));
    expect(out).toMatchObject({ rows: 3, used: 1, notObject: 4, refused: { call: 1, db: 1 } });
  });
});

describe("the study's hour tables", () => {
  it("go to data/pairs-study when no pairs folder is named, never to the production data/pairs", () => {
    const cwd = join(dir, "cwd");
    mkdirSync(join(cwd, "capture"), { recursive: true });
    writeFileSync(join(cwd, "capture", `${(START + 90) * 1000}.gz`), gzipSync(JSON.stringify(spot({})) + "\n"));
    execFileSync(process.execPath, [resolve("tools/build-cards.mjs"), "pairs", DAY, "capture", "--study"], { cwd, stdio: "pipe" });
    expect(existsSync(join(cwd, "data", "pairs-study", "FT8", DAY, "00.bin.gz"))).toBe(true);
    expect(existsSync(join(cwd, "data", "pairs"))).toBe(false);
  }, 60_000);
});

describe("daily runs pooled for a thin check", () => {
  const tally = (n: number) => ({ direction: { held: n, n }, dayNight: { held: n, n }, coverage: { sending: { held: n, n }, hearing: { held: n, n } } });
  it("store each run's own judged items and pool the 6 runs before it while a check is short", () => {
    const runs = join(dir, "runs");
    rmSync(runs, { recursive: true, force: true });
    mkdirSync(join(runs, "FT4"), { recursive: true });
    // Seven earlier runs, a day missing, and one after the day (never pooled).
    for (const d of ["2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01", "2026-12-03", "2026-12-04", "2026-12-06"]) writeFileSync(join(runs, "FT4", `${d}.json`), JSON.stringify(tally(d === "2026-11-27" ? 1000 : 15)));
    const out = poolRuns(runs, "FT4", DAY, tally(10));
    expect(out.direction).toMatchObject({ n: 100, runs: 7, pass: true });
    expect(out.direction.why).toBeUndefined();
    expect(out.coverage.sending).toMatchObject({ n: 100, runs: 7, pass: false, why: "too few to judge" });
    expect(JSON.parse(readFileSync(join(runs, "FT4", `${DAY}.json`), "utf8"))).toEqual(tally(10));
    expect(out.unreadable).toBe(0);
  });

  it("skip and count a truncated or malformed run file, pooling the rest", () => {
    const runs = join(dir, "runs-bad");
    rmSync(runs, { recursive: true, force: true });
    mkdirSync(join(runs, "FT4"), { recursive: true });
    const put = (d: string, text: string) => writeFileSync(join(runs, "FT4", `${d}.json`), text);
    put("2026-12-04", JSON.stringify(tally(30)).slice(0, 20)); // truncated
    put("2026-12-03", "null");
    put("2026-12-02", JSON.stringify({ direction: { held: 1, n: 1 } })); // a check missing
    put("2026-12-01", JSON.stringify({ ...tally(30), dayNight: { held: "1", n: 30 } })); // not a number
    put("2026-11-30", JSON.stringify(tally(30)));
    const out = poolRuns(runs, "FT4", DAY, tally(10));
    expect(out.unreadable).toBe(4);
    expect(out.direction).toMatchObject({ n: 40, runs: 2, pass: false, why: "too few to judge" });
    expect(out.dayNight).toMatchObject({ n: 40, runs: 2 });
  });
});

// Promise 3: on the capability study's own week the job reproduces the study. The hour
// tables are built locally from the capture with `pairs <day> data/capture data/pairs-study
// --study` for 5-11 Dec 2026; where they are absent (as in CI) this is skipped.
describe.skipIf(!existsSync("data/pairs-study/FT8/2026-12-11/22.bin.gz"))("the capability study, reproduced", () => {
  it("fitted 5-9 Dec, judged 10-11 Dec, FT8: 135,628 sender-bands at 50+ pair-hours, 3.84 dB spread, a 0.157 next-day cut", () => {
    const h = (s: string) => Date.parse(`${s}:00:00Z`) / 1000;
    const r = study("FT8", h("2026-12-05T00"), h("2026-12-10T00"), h("2026-12-10T00"), h("2026-12-11T23"), "data/pairs-study");
    console.log(JSON.stringify(r));
    expect(r.sending.stationBands).toBe(135628);
    expect(r.sending.sd.toFixed(2)).toBe("3.84");
    expect(r.hearing.stationBands).toBe(93204);
    expect(r.hearing.sd.toFixed(2)).toBe("3.85");
    expect(r.nextDay.figure.toFixed(3)).toBe("0.157");
    expect(r.nextDay.n).toBe(39687577);
    expect(r.nextDay.senders).toBe(25537);
    expect([r.nextDay.before.toFixed(2), r.nextDay.after.toFixed(2)]).toEqual(["6.31", "5.32"]);
  }, 1_800_000);
});

// Train 2: the daily run writes the cards (decision 170) and, apart, the WSPR hearing check
// (decision 172: wspr.live-derived output is CC BY-NC, in its own file). Made-up world.
describe("the daily run's cards and the WSPR hearing check, as files", () => {
  const GRIDS = ["FN42", "JO31", "EM12"];
  const calls = Array.from({ length: 30 }, (_, i) => `Q${i % 10}${String.fromCharCode(65 + Math.floor(i / 10))}X`);
  const cwd = join(dir, "daily");
  const CALL = /Q[0-9][A-Z]/;
  const run = (args: string[]) => execFileSync(process.execPath, [resolve("tools/build-cards.mjs"), ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();

  it("day: hour tables, checks and every shard of cards, printing no callsign", () => {
    mkdirSync(join(cwd, "capture"), { recursive: true });
    let seed = 3;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let h = 0; h < 8; h++) {
      const rows: Record<string, unknown>[] = [];
      for (let s = 0; s < calls.length; s++)
        for (let r = 0; r < calls.length; r++)
          if (s !== r && rnd() < 0.5) rows.push({ senderCall: calls[s], receiverCall: calls[r], senderGrid: GRIDS[s % 3], receiverGrid: GRIDS[r % 3], snrDb: -10 + (s % 7) - (r % 5), rxTime: START + h * 3600 + 60 });
      writeFileSync(join(cwd, "capture", `${(START + h * 3600 + 120) * 1000}.gz`), gzipSync(rows.map((r) => JSON.stringify(spot(r))).join("\n") + "\n"));
    }
    writeFileSync(join(cwd, "withheld.txt"), `${calls[4]!.toLowerCase()}\n`);
    const out = run(["day", DAY, "capture", "data/pairs", "data/bucket", "--withheld", "withheld.txt"]);
    expect(out).not.toMatch(CALL);
    const printed = JSON.parse(out);
    expect(printed.cards).toMatchObject({ shards: 4096, stations: 30, withheld: 1 });
    const v1 = join(cwd, "data", "bucket", "cards", "v1");
    // The run's shards go under its own folder, named by its asOf; the meta file names it.
    const shard = (c: string) => JSON.parse(gunzipSync(readFileSync(join(v1, String(START + 86400), `${shardOf(c)}.json.gz`))).toString());
    expect(shard(calls[0]!).stations[calls[0]!].status).toMatch(/^(full|thin)$/);
    expect(shard(calls[4]!).stations[calls[4]!]).toEqual({ status: "withheld" });
    expect(existsSync(join(v1, String(START + 86400), "fff.json.gz")) && existsSync(join(v1, String(START + 86400), "000.json.gz"))).toBe(true);
    const meta = readFileSync(join(v1, "meta.json"), "utf8");
    expect(meta).not.toMatch(CALL);
    expect(JSON.parse(meta)).toMatchObject({ v: 1, asOf: START + 86400, modes: { FT8: { checks: { nextDay: expect.any(Object) } } } });
    // What GET /v0/cards/check gives from it fits its schema.
    expect(valid(checkSchema, { v: 1, asOf: START + 86400, stale: false, modes: JSON.parse(meta).modes, wspr: null, credit: CREDIT, attribution: ATTRIBUTION })).toBe(true);
    // The open dataset's part: area tables, no callsign.
    expect(readFileSync(join(cwd, "data", "bucket", "areas", "v1", `${DAY}.json`), "utf8")).not.toMatch(CALL);
    // The offsets the cron applies to newcomers: every station of the fit, the removals as their stations.
    const frozen = JSON.parse(readFileSync(join(v1, "frozen", "FT8.json"), "utf8"));
    expect(frozen).toMatchObject({ v: 1, mode: "FT8", asOf: START + 86400, withheld: [calls[4]] });
    expect([...frozen.calls].sort()).toEqual([...calls].sort());
    expect(frozen.offsets.length % 3).toBe(0);
  }, 120_000);

  it("wspr-check: its own file, labelled CC BY-NC, no callsign, and nothing added to the cards", () => {
    const wspr = (d: string) => (mkdirSync(join(cwd, "wspr", "stations", d.slice(0, 7)), { recursive: true }), join(cwd, "wspr", "stations", d.slice(0, 7), `${d}.receivers.tsv.gz`));
    const head = "day\tband\trx_sign\trx_loc4\ttxf\tn\tsenders\tsnr_per_dbm_med\tkm_med";
    for (const d of ["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05"]) {
      const lines = calls.slice(0, 9).map((c, i) => [d, 14, c, GRIDS[i % 3], "JO", 5, 3, -20 - (i % 4), 900].join("\t"));
      writeFileSync(wspr(d), gzipSync([head, ...lines].join("\n") + "\n"));
    }
    const v1 = join(cwd, "data", "bucket", "cards", "v1");
    const before = readFileSync(join(v1, "meta.json"), "utf8");
    const out = run(["wspr-check", DAY, "wspr", "data/pairs", "data/bucket"]);
    expect(out).not.toMatch(CALL);
    const file = readFileSync(join(v1, "wspr-check.json"), "utf8");
    expect(file).not.toMatch(CALL);
    expect(JSON.parse(file)).toMatchObject({ v: 1, licence: "CC BY-NC 4.0", mode: "FT8", days: ["2026-11-29", DAY] });
    expect(readFileSync(join(v1, "meta.json"), "utf8")).toBe(before);
    expect(gunzipSync(readFileSync(join(v1, String(START + 86400), `${shardOf(calls[0]!)}.json.gz`))).toString()).not.toMatch(/wspr|CC BY-NC/i);
  }, 60_000);
});
