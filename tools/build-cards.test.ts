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
import { shardOf } from "../src/cards";
import { ATTRIBUTION } from "../src/intake";
import { valid } from "../test/json-schema";
import checkSchema from "../schema/v0/cards-check-reply.schema.json";
import { judgeProvisional } from "../src/card-build";
import { TEXT } from "../src/card-shape";
import { readFrozen } from "../src/provisional";
import { stationOf } from "../src/frozen";
import { buildPairs, poolProvisional, poolRuns, study } from "./build-cards.mjs";
import { rbnTsv } from "./rbn-summaries.mjs";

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
  const tally = (n: number) => ({ direction: { held: n, n }, dayNight: { held: n, n }, balance: { held: n, n }, coverage: { sending: { held: n, n }, hearing: { held: n, n }, balance: { held: n, n } } });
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
    expect(out.balance).toMatchObject({ n: 100, runs: 7, pass: true });
    expect(out.coverage.balance).toMatchObject({ n: 100, runs: 7, pass: false, why: "too few to judge" });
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

  it("pool the balance's checks only from runs that kept them: runs from before them count for the others", () => {
    const runs = join(dir, "runs-old");
    rmSync(runs, { recursive: true, force: true });
    mkdirSync(join(runs, "FT4"), { recursive: true });
    const { balance: _, ...old } = tally(30);
    const before = { ...old, coverage: { sending: old.coverage.sending, hearing: old.coverage.hearing } };
    writeFileSync(join(runs, "FT4", "2026-12-04.json"), JSON.stringify(before));
    writeFileSync(join(runs, "FT4", "2026-12-03.json"), JSON.stringify(tally(30)));
    const out = poolRuns(runs, "FT4", DAY, tally(10));
    expect(out.unreadable).toBe(0);
    expect(out.direction).toMatchObject({ n: 70, runs: 3 });
    expect(out.balance).toMatchObject({ n: 40, runs: 2, why: "too few to judge" });
    expect(out.coverage.balance).toMatchObject({ n: 40, runs: 2 });
  });
});

describe("fix 2: the daily run judges the provisional figures against its own", () => {
  const e = (db: number | null, receivers: number, why?: string) => ({ db, pairHours: 20, receivers, ...(why && { why }) });
  const doc = (asOf: number) => ({
    v: 1 as const,
    asOf,
    stations: {
      Q1A: { FT8: { "20m": e(1, 12), "40m": e(3, 31), "15m": e(null, 4, TEXT.notEnough) }, FT4: { "20m": e(9, 40) } },
      Q1B: "withheld" as const,
      Q1C: { FT8: { "20m": e(0, 12, TEXT.unchecked) } },
      Q1D: { FT8: { "20m": e(5, 12) } },
    },
  });
  const figures = { Q1A: { "20m": [2.5, null], "40m": [1, -1], "15m": [0, null] }, Q1B: { "20m": [0, 0] }, Q1C: { "20m": [-1, 1] }, Q1D: { "20m": [null, 3] } } as Record<string, Record<string, [number | null, number | null]>>;
  it("each figure at 30+ receivers against the daily figure for the same station-band, held-back figures too; under 30 none is counted", () => {
    // Q1A 40m |3 - 1|; Q1A 20m and Q1C have 12 receivers.
    expect(judgeProvisional(doc(START + 86400 + 600), "FT8", figures, START)).toEqual([{ sum: 0, n: 0 }, { sum: 2, n: 1 }]);
    // Each mode against its own figures: FT4 has none for these stations.
    expect(judgeProvisional(doc(START + 86400 + 600), "FT4", {}, START)).toEqual([{ sum: 0, n: 0 }, { sum: 0, n: 0 }]);
    expect(judgeProvisional(doc(START + 86400 + 600), "FT4", { Q1A: { "20m": [8, null] } }, START)).toEqual([{ sum: 0, n: 0 }, { sum: 1, n: 1 }]);
  });
  it("figures that counted nothing of the judged day are not judged again, and none at all judges nothing", () => {
    expect(judgeProvisional(doc(START), "FT8", figures, START)).toEqual([{ sum: 0, n: 0 }, { sum: 0, n: 0 }]);
    expect(judgeProvisional(null, "FT8", figures, START)).toEqual([{ sum: 0, n: 0 }, { sum: 0, n: 0 }]);
  });
  it("floors 2.5 dB at 10-29 receivers and 2.0 dB at 30+; 100 judged, pooling the 6 runs before; kept in the run's file beside its other items", () => {
    const runs = join(dir, "runs-prov");
    rmSync(runs, { recursive: true, force: true });
    mkdirSync(join(runs, "FT8"), { recursive: true });
    const other = { direction: { held: 5, n: 5 } };
    writeFileSync(join(runs, "FT8", `${DAY}.json`), JSON.stringify(other));
    const pass = poolProvisional(runs, "FT8", DAY, [{ sum: 250, n: 100 }, { sum: 201, n: 100 }]);
    expect(pass[0]).toMatchObject({ figure: 2.5, n: 100, pass: true, runs: 1 });
    expect(pass[1]).toMatchObject({ figure: 2.01, n: 100, pass: false });
    expect(pass[1].why).toBeUndefined();
    expect(JSON.parse(readFileSync(join(runs, "FT8", `${DAY}.json`), "utf8"))).toEqual({ ...other, provisional: [{ sum: 250, n: 100 }, { sum: 201, n: 100 }] });
    // Thin: the runs before it (most recent first, at most 6), a run with no provisional items counting none.
    writeFileSync(join(runs, "FT8", "2026-12-04.json"), JSON.stringify({ provisional: [{ sum: 60, n: 30 }, { sum: 10, n: 10 }] }));
    writeFileSync(join(runs, "FT8", "2026-12-03.json"), JSON.stringify(other));
    writeFileSync(join(runs, "FT8", "2026-12-02.json"), "{ truncated");
    writeFileSync(join(runs, "FT8", "2026-12-01.json"), JSON.stringify(other));
    writeFileSync(join(runs, "FT8", "2026-11-30.json"), JSON.stringify(other));
    // The seventh run before: never pooled, as poolRuns pools none past the sixth.
    writeFileSync(join(runs, "FT8", "2026-11-20.json"), JSON.stringify({ provisional: [{ sum: 999, n: 900 }, { sum: 0, n: 900 }] }));
    const day6 = "2026-12-06";
    const thin = poolProvisional(runs, "FT8", day6, [{ sum: 40, n: 20 }, { sum: 5, n: 5 }]);
    // 20 today + 100 (12-05) + 30 (12-04) = 150 at 10-29; 5 + 100 + 10 = 115 at 30+; 5 readable runs before.
    expect(thin[0]).toMatchObject({ n: 150, runs: 6, pass: true, figure: 2.33 });
    expect(thin[1]).toMatchObject({ n: 115, runs: 6, pass: true, figure: 1.88 });
    const few = poolProvisional(join(dir, "runs-none"), "FT8", DAY, [{ sum: 1, n: 1 }, { sum: 0, n: 0 }]);
    expect(few[0]).toMatchObject({ n: 1, pass: false, why: TEXT.tooFew });
    expect(few[1]).toMatchObject({ n: 0, figure: null, pass: false, why: TEXT.tooFew });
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
    const cases = { sum: 0, inside: 0, n: 0 };
    // A run before it judged 100 provisional figures at 10-29 receivers and none at 30+, and says that
    // the daily early figures at 30+ have had 100 live cases.
    mkdirSync(join(cwd, "data", "pairs", "runs", "FT8"), { recursive: true });
    writeFileSync(join(cwd, "data", "pairs", "runs", "FT8", "2026-12-04.json"), JSON.stringify({ provisional: [{ sum: 180, n: 100 }, { sum: 0, n: 0 }], early: { firstDay: [cases, cases], daily: [cases, { ...cases, own: true }] } }));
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
    // The provisional check is published beside the others, per mode: by receivers, with its floors.
    expect(JSON.parse(meta).modes.FT8.checks.provisional).toEqual({
      "10-29": { figure: 1.8, n: 100, pass: true, runs: 2 },
      "30+": { figure: null, n: 0, pass: false, runs: 2, why: TEXT.tooFew },
    });
    expect(JSON.parse(meta).modes.FT8.floors.provisional).toEqual([2.5, 2.0]);
    // The balance's own checks (decision 208): its ± by class with its coverage, and the mutual-pair check, floor 65%.
    expect(JSON.parse(meta).modes.FT8.checks.coverage.balance).toMatchObject({ plusMinus: expect.any(Object), n: expect.any(Number), pass: expect.any(Boolean) });
    expect(JSON.parse(meta).modes.FT8.checks.balance).toMatchObject({ n: expect.any(Number), pass: expect.any(Boolean), runs: 1 });
    expect(JSON.parse(meta).modes.FT8.floors.balance).toBe(0.65);
    // What GET /v0/cards/check gives from it fits its schema.
    expect(valid(checkSchema, { v: 1, asOf: START + 86400, stale: false, modes: JSON.parse(meta).modes, wspr: null, rbn: null, attribution: ATTRIBUTION })).toBe(true);
    // The open dataset's part: area tables, no callsign.
    expect(readFileSync(join(cwd, "data", "bucket", "areas", "v1", `${DAY}.json`), "utf8")).not.toMatch(CALL);
    // The offsets the cron applies to newcomers: every station of the fit, the removals as their stations.
    const frozen = readFrozen(new Uint8Array(readFileSync(join(v1, "frozen", "FT8.json"))));
    expect(frozen.header).toMatchObject({ v: 1, mode: "FT8", asOf: START + 86400, withheld: [calls[4]] });
    expect(frozen.stations).toBe(calls.length);
    for (const c of calls) expect(stationOf(frozen, c), c).toBeGreaterThanOrEqual(0);
    expect(stationOf(frozen, "Q9NONE")).toBe(-1);
    // No provisional figures were given to judge; the run before judged enough at 10-29 only.
    expect(frozen.header.provisionalHeld).toEqual([null, TEXT.tooFew]);
    // Early figures: each run's cases beside its other items, its figures in the file read 7 runs later, FT8 only.
    const file = (p: string) => JSON.parse(readFileSync(join(cwd, "data", "pairs", p), "utf8"));
    // The run hands on that a class has had its 100 live cases: that class is not back on the seed.
    expect(file(`runs/FT8/${DAY}.json`)).toMatchObject({ direction: expect.any(Object), provisional: expect.any(Array), early: { firstDay: [cases, cases], daily: [cases, { ...cases, own: true }] } });
    expect(file(`runs/FT4/${DAY}.json`)).not.toHaveProperty("early");
    const kept = (mode: string) => JSON.parse(gunzipSync(readFileSync(join(cwd, "data", "pairs", "figures", mode, `${DAY}.json.gz`))).toString());
    expect(kept("FT8").early).toEqual({});
    expect(kept("FT4")).not.toHaveProperty("early");
    // On its first day the next-day check has no week before it to judge: it holds the early figures too.
    expect(frozen.header.held).toBe(TEXT.failed);
    expect(frozen.header.early).toEqual({ held: [TEXT.failed, TEXT.failed], few: expect.any(Array) });
    expect(readFrozen(new Uint8Array(readFileSync(join(v1, "frozen", "FT4.json")))).header).not.toHaveProperty("early");
    // In the meta file they are beside the modes, where a server from before does not look.
    const seeded = { figure: null, inside: null, n: 0, pass: true, runs: expect.any(Number), seed: expect.any(Object) };
    expect(JSON.parse(meta).early).toEqual({ FT8: { checks: { firstDay: { "15-29": seeded, "30+": seeded }, daily: { "15-29": seeded, "30+": { figure: null, inside: null, n: 0, pass: false, runs: 2, why: TEXT.tooFew } } }, floors: { mean: 2.5, inside: 0.75 } } });
    expect(JSON.stringify(JSON.parse(meta).modes)).not.toContain("early");
    expect(printed.cards.early).toEqual(JSON.parse(meta).early.FT8.checks);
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

  it("rbn-check: its own file, hearing and sending, the RBN credit, no licence claimed, no callsign, nothing added to the cards", () => {
    const at = (d: string, side: string) => (mkdirSync(join(cwd, "rbn", "stations", d.slice(0, 7)), { recursive: true }), join(cwd, "rbn", "stations", d.slice(0, 7), `${d}.${side}.tsv.gz`));
    for (const d of ["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05"]) {
      const rows = calls.slice(0, 9).map((c, i) => ({ day: d, band: "20m", call: c, pfx: "K", otherPfx: "DL", n: 20, others: 3, dbMed: 10 + (i % 4) }));
      writeFileSync(at(d, "receivers"), gzipSync(rbnTsv("receivers", rows)));
      writeFileSync(at(d, "senders"), gzipSync(rbnTsv("senders", rows)));
    }
    const v1 = join(cwd, "data", "bucket", "cards", "v1");
    const before = readFileSync(join(v1, "meta.json"), "utf8");
    const out = run(["rbn-check", DAY, "rbn", "data/pairs", "data/bucket"]);
    expect(out).not.toMatch(CALL);
    const file = readFileSync(join(v1, "rbn-check.json"), "utf8");
    expect(file).not.toMatch(CALL);
    const check = JSON.parse(file);
    expect(check).toMatchObject({ v: 1, credit: "CW spots from the Reverse Beacon Network (reversebeacon.net).", terms: TEXT.rbnTerms, mode: "FT8", days: ["2026-11-29", DAY] });
    expect(check).not.toHaveProperty("licence");
    expect(check.hearing.matched).toBeGreaterThan(0);
    expect(check.sending.matched).toBeGreaterThan(0);
    expect(readFileSync(join(v1, "meta.json"), "utf8")).toBe(before);
    expect(gunzipSync(readFileSync(join(v1, String(START + 86400), `${shardOf(calls[0]!)}.json.gz`))).toString()).not.toMatch(/reverse beacon|rbn/i);
    // What GET /v0/cards/check gives from both files fits its schema.
    const meta = JSON.parse(before);
    expect(valid(checkSchema, { v: 1, asOf: START + 86400, stale: false, modes: meta.modes, wspr: null, rbn: check, attribution: ATTRIBUTION })).toBe(true);
  }, 60_000);
});
