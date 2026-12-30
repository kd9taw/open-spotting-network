// The monthly open dataset's build (tools/dataset-month.mjs, decision 246). The capture and the
// forecasts are made up, with Q-prefixed calls; the one real fixture holds times and counts only.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { NOW_BANDS, cellOf, fieldIndex } from "../src/bands";
import { buildDay, buildMonth, checkRow, coverageHour, forecastLines, readDay, reliability, spaceWeather, wilson90 } from "./dataset-month.mjs";

const HOUR = 3_600_000;
const work = mkdtempSync(join(tmpdir(), "dataset-month-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe("coverage: whether our copy of the feed held a whole hour", () => {
  const busy = Array.from({ length: 119 }, (_, i): [number, number] => [(i + 1) * 30_000, 12_000]);
  const full = (rows: [number, number][]) => coverageHour(0, rows).full;

  it("marks an hour full only with no hole over 300 s and no nearly silent 300 s", () => {
    expect(full(busy)).toBe(true);
    expect(full(busy.filter(([t]) => !(t > 600_000 && t < 1_000_000)))).toBe(false); // a 400 s hole
    expect(full(busy.filter(([t]) => !(t > 600_000 && t < 840_000)))).toBe(true); // a 240 s hole
    expect(full(busy.map(([t, n]) => [t, t > 1_200_000 && t <= 1_600_000 ? 10 : n]))).toBe(false); // rows keep coming, almost empty
    expect(full([])).toBe(false);
    expect(full(busy.filter(([t]) => t > 400_000))).toBe(false); // a hole at the start
  });

  it("gives the hole and the quietest 300 s it was judged by", () => {
    // The last 300 s hold 9 rows, those before them 10: a row counts up to when it was stored.
    expect(coverageHour(0, busy)).toEqual({ rows: 119, hole: 30, quietest: 108_000, reports: 119 * 12_000, full: true });
    expect(coverageHour(0, [])).toMatchObject({ rows: 0, hole: 3600, reports: 0, full: false });
  });

  it("finds 16Z, 17Z and 18Z of 17 December 2026 not full, and 15Z and 19Z full", () => {
    const rows = JSON.parse(readFileSync("tools/dataset/coverage-2026-12-17.json", "utf8")) as [number, number][];
    const at = (h: number) => Date.parse(`2026-12-17T${h}:00:00Z`);
    expect([15, 16, 17, 18, 19].map((h) => full2(at(h), rows))).toEqual([true, false, false, false, true]);
  });
  const full2 = (start: number, rows: [number, number][]) => coverageHour(start, rows.filter(([t]) => t >= start && t < start + HOUR)).full;
});

describe("reliability: days open of days measured", () => {
  const day = (d: number, h: number) => Date.parse(`2026-12-0${d}T00:00:00Z`) / 1000 + h * 3600;
  const row = (hour: number, open: 0 | 1, to = "FN") => `2,${hour},20m,FT8,JO,${to},${open}`;

  it("counts full hours only, and gives no row to a pair with none", () => {
    const table = reliability("2026-12");
    const fullHours = new Set([day(5, 12), day(6, 12), day(7, 12), day(5, 13)]);
    table.add([row(day(5, 12), 1), row(day(6, 12), 0), row(day(7, 12), 1), row(day(5, 13), 0)], fullHours);
    table.add([row(day(8, 12), 1), row(day(8, 12), 1, "EM")], fullHours); // 8 December 12Z is not full
    const [lo, hi] = wilson90(2, 3), [lo0, hi0] = wilson90(0, 1);
    expect(table.lines()).toEqual([
      `1,2026-12,20m,FT8,JO,FN,12,3,2,${lo.toFixed(3)},${hi.toFixed(3)}`,
      `1,2026-12,20m,FT8,JO,FN,13,1,0,${lo0.toFixed(3)},${hi0.toFixed(3)}`,
    ]);
  });

  it("gives the 90% Wilson range", () => {
    // Worked by hand with z = 1.644854: 10 of 10 is 10 / (10 + z^2) = 0.787 to 1; 5 of 10 is 0.5 -+ 0.231.
    expect(wilson90(10, 10).map((x) => x.toFixed(3))).toEqual(["0.787", "1.000"]);
    expect(wilson90(0, 10).map((x) => x.toFixed(3))).toEqual(["0.000", "0.213"]);
    expect(wilson90(5, 10).map((x) => x.toFixed(3))).toEqual(["0.269", "0.731"]);
  });
});

// Cell 0 is 160m AA to AA; cell 1 is 160m AA to AB.
const doc = (asOf: number, cells: unknown[], measured = true) => ({ v: 1, asOf, measured, cells });
describe("forecasts as issued beside what happened", () => {
  const T = Date.parse("2026-12-20T12:00:00Z") / 1000;
  it("takes the outcome from the document issued an hour later", () => {
    const first = doc(T, [[0, true, 0.9, 3, 5], [1, false, 0.1, 0, 5], [2, null, null, 0, 0]]);
    const later = doc(T + 3600, [[0, true, 0.5, 3, 5]]);
    expect(forecastLines(first, later)).toEqual([
      `1,${T},160m,AA,AA,1,1,0.9,3,5,1`,
      `1,${T},160m,AA,AB,1,0,0.1,0,5,0`, // absent from a measured later document: not open
      `1,${T},160m,AA,AC,1,,,0,0,0`,
    ]);
  });
  it("leaves the outcome empty when the later document is missing or not a measure", () => {
    const first = doc(T, [[0, true, 0.9, 3, 5]], false);
    expect(forecastLines(first, undefined)).toEqual([`1,${T},160m,AA,AA,0,1,0.9,3,5,`]);
    expect(forecastLines(first, doc(T + 3600, [[0, true, 0.5, 3, 5]], false))).toEqual([`1,${T},160m,AA,AA,0,1,0.9,3,5,`]);
  });
});

describe("space weather from the hourly snapshots", () => {
  const from = Date.parse("2026-12-20T00:00:00Z"), to = from + 24 * HOUR;
  const x = (time_tag: string, flux: number | null, energy = "0.1-0.8nm") => ({ time_tag, flux, energy });
  it("lets a later snapshot replace an earlier value, and never gives the 10.7 cm flux", () => {
    const { lines } = spaceWeather([
      { kind: "kp", rows: [{ time_tag: "2026-12-19T21:00:00", Kp: 5 }, { time_tag: "2026-12-20T00:00:00", Kp: 1.33 }, { time_tag: "2026-12-20T03:00:00", Kp: 2 }] },
      { kind: "xray6h", rows: [x("2026-12-20T00:00:00Z", 3e-7), x("2026-12-20T00:01:00Z", 1e-7), x("2026-12-20T00:02:00Z", 9e-7, "0.05-0.4nm"), x("2026-12-20T00:03:00Z", null)] },
      { kind: "f107", rows: [{ time_tag: "2026-12-20T00:00:00", flux: 150 }] },
      { kind: "kp", rows: [{ time_tag: "2026-12-20T00:00:00", Kp: 1.67 }] },
      { kind: "xray6h", rows: [x("2026-12-20T00:00:00Z", 2e-7)] },
    ], from, to);
    expect(lines).toEqual([
      '2026-12-20T00:00:00Z,kp,1.67,"Kp, 3 hours from time",NOAA SWPC estimated planetary K index',
      '2026-12-20T03:00:00Z,kp,2.0,"Kp, 3 hours from time",NOAA SWPC estimated planetary K index',
      '2026-12-20T00:00:00Z,xray_long_peak,2.000e-07,"W/m2, hour from time","GOES 0.1-0.8 nm, peak of 2 one-minute values"',
    ]);
    expect(lines.join()).not.toMatch(/f107|10\.7|150/);
  });
});

describe("the scan of every row", () => {
  const good = "1,1797724800,160m,FT8,DM,CM,22,5,9,22,0,-20,-14,0";
  it("stops at a value that could be a callsign or a finer locator, wherever it is", () => {
    expect(() => checkRow("hourly", good)).not.toThrow();
    for (const bad of [good.replace("FT8", "Q0TEST"), good.replace("DM", "DM42"), good.replace("CM", "CM87ab"), good.replace("160m", "Q1ABC"), `${good},Q0TEST`, good.replace(",22,5", ",FN42,5")])
      expect(() => checkRow("hourly", bad), bad).toThrow(/hourly/);
    expect(() => checkRow("ledger", "2,1797724800,160m,FT8,DM,DM,1")).not.toThrow();
    expect(() => checkRow("ledger", "2,1797724800,160m,FT8,DM,Q0TEST,1")).toThrow(/ledger/);
    expect(() => checkRow("ledger", "1,1797724800,160m,FT8,DM,DM,1")).toThrow(/ledger/); // the daily rule's
    expect(() => checkRow("spacewx", "2026-12-20T00:00:00Z,kp,Q0TEST,x,y")).toThrow(/spacewx/);
  });
  it("does not print the value it stopped at", () => {
    expect(() => checkRow("hourly", good.replace("FT8", "Q0TEST"))).toThrow(/^(?!.*Q0TEST)/);
  });
});

// Two made-up days, 30 and 31 December, five senders in EN heard by five receivers in JO each hour;
// only 12Z has reports enough to be a full hour.
const MONTH = "2026-12";
const FROM = Date.parse("2026-12-30T00:00:00Z"), END = Date.parse("2027-01-01T00:00:00Z");
const spots = (h: number, mode: string) => Array.from({ length: 25 }, (_, i) => JSON.stringify({
  band: "20m", mode, snrDb: -10, rxTime: h / 1000 + 60, senderCall: `Q0${i % 5}S`, senderGrid: "EN52", receiverCall: `Q1${Math.floor(i / 5)}R`, receiverGrid: "JO31",
})).join("\n");
/** 25 reports in the hour `h`, five senders in `from` each heard by five receivers in `to`. */
const other = (h: number, mode: string, from: string, to: string) => spots(h, mode).replace(/EN52/g, `${from}52`).replace(/JO31/g, `${to}31`);
/** A capture file as the bridge stores it (src/feed-bridge.ts): a report a line, and no newline after the last. */
const stored = (h: number, mode: string, times: number) => gzipSync(Array.from({ length: times }, () => spots(h, mode)).join("\n"));
/** The kept forecasts: 20 m, EN to JO, open in the quarter hours of 12Z and 19Z only. */
const OPEN_CELL = cellOf(NOW_BANDS.indexOf("20m"), fieldIndex("EN"), fieldIndex("JO"));
/** The first forecast kept, later than the month's start, as in December 2026. */
const FORECASTS_FROM = FROM + 2.75 * HOUR;
const openAt = (ms: number) => [12, 19].includes(new Date(ms).getUTCHours());
function inputs(name: string, mode = "FT8") {
  const root = join(work, name), dir = (d: string) => (mkdirSync(join(root, d), { recursive: true }), join(root, d));
  const capture = dir("capture");
  const put = (at: number, gz: Buffer) => writeFileSync(join(capture, `${at}.gz`), gz);
  for (let t = FROM; t < END; t += HOUR) {
    for (let m = 4; m < 60; m += 4) put(t + m * 60_000, stored(t, mode, new Date(t).getUTCHours() === 12 ? 220 : 1));
  }
  // At 12Z JO also sends to EN, so both areas are active both ways: paths within each are measured. On the 31st JO to JO is open.
  const noon = [FROM + 12 * HOUR, FROM + 36 * HOUR];
  put(noon[0]! + 30 * 60_000, gzipSync(other(noon[0]!, mode, "JO", "EN")));
  put(noon[1]! + 30 * 60_000, gzipSync([other(noon[1]!, mode, "JO", "EN"), other(noon[1]!, mode, "JO", "JO")].join("\n")));
  put(END + 11 * 60_000, stored(END, mode, 1));
  for (let t = FORECASTS_FROM; t <= END + HOUR; t += HOUR / 4) {
    const day = new Date(t).toISOString().slice(0, 10);
    writeFileSync(join(dir(`bucket/issued/v1/bands/${day}`), `${t / 1000}.json.gz`), gzipSync(JSON.stringify(doc(t / 1000, [[OPEN_CELL, openAt(t), 0.75, 1, 2]]))));
  }
  for (let t = FROM; t <= END + 12 * HOUR; t += HOUR) {
    const iso = new Date(t + 17 * 60_000).toISOString();
    const at = dir(`spacewx/${iso.slice(0, 10)}`);
    const tag = new Date(t - (t % (3 * HOUR))).toISOString().slice(0, 19);
    writeFileSync(join(at, `${iso.slice(11, 13)}17-kp.json.gz`), gzipSync(JSON.stringify([{ time_tag: tag, Kp: 2 }])));
    writeFileSync(join(at, `${iso.slice(11, 13)}17-xray6h.json.gz`), gzipSync(JSON.stringify([{ time_tag: new Date(t).toISOString(), energy: "0.1-0.8nm", flux: 1e-7 }])));
  }
  return { capture, bucket: join(root, "bucket"), spacewx: join(root, "spacewx"), days: join(root, "days") };
}
const quiet = { log: () => {}, jobs: 0, first: "2026-12-30", chained: false };
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const text = (dir: string, f: string) => (f.endsWith(".gz") ? gunzipSync(readFileSync(join(dir, f))) : readFileSync(join(dir, f))).toString();

// Decision 264: the dataset's ledger also counts paths within one area; the private daily one (tools/summaries-daily.test.ts) does not.
describe("paths within one area", () => {
  const DAY = "2026-12-20", H = Date.parse(`${DAY}T00:00:00Z`);
  const heard = (h: number, from: string, to: string, ns: number, nr: number) => Array.from({ length: ns * nr }, (_, i) => JSON.stringify({
    band: "20m", mode: "FT8", snrDb: -10, rxTime: (H + h * HOUR) / 1000 + 60, senderCall: `Q0${from}${i % ns}`, senderGrid: `${from}52`, receiverCall: `Q1${to}${Math.floor(i / ns)}`, receiverGrid: `${to}31`,
  }));
  const made = (() => {
    const root = join(work, "within"), capture = join(root, "capture");
    mkdirSync(capture, { recursive: true });
    const hours = [
      heard(0, "FM", "FM", 5, 5), // the area active both ways, its own cell passes: open
      [...heard(1, "FM", "EM", 5, 5), ...heard(1, "EN", "FM", 5, 5), ...heard(1, "FM", "FM", 2, 2)], // active both ways, its own cell too thin: measured, not open
      heard(2, "FM", "EM", 5, 5), // FM only sends, EM only receives: neither is measured within itself
    ];
    for (const [h, lines] of hours.entries()) writeFileSync(join(capture, `${H + h * HOUR + 30 * 60_000}.gz`), gzipSync(lines.join("\n")));
    buildDay(DAY, capture, join(root, "days"));
    return join(root, "days", DAY);
  })();
  const at = (h: number) => H / 1000 + h * 3600;

  it("has a row where the area had both 5 senders and 5 receivers active, open or not", () => {
    expect(gunzipSync(readFileSync(join(made, "ledger.csv.gz"))).toString().trim().split("\n")).toEqual([
      "v,hour,band,mode,from,to,open",
      `2,${at(0)},20m,FT8,FM,FM,1`,
      `2,${at(1)},20m,FT8,EN,EM,0`,
      `2,${at(1)},20m,FT8,EN,FM,1`,
      `2,${at(1)},20m,FT8,FM,EM,1`,
      `2,${at(1)},20m,FT8,FM,FM,0`,
      `2,${at(2)},20m,FT8,FM,EM,1`,
    ]);
  });

  it("refuses a kept day whose ledger was made by the daily job's rule", () => {
    const done = JSON.parse(readFileSync(join(made, "done.json"), "utf8"));
    expect(done.ledger).toMatchObject({ v: 2, rows: 6, open: 4 });
    writeFileSync(join(made, "done.json"), JSON.stringify({ ...done, ledger: { ...done.ledger, v: 1 } }));
    expect(() => readDay(made, DAY)).toThrow(/ledger/);
  });
});

describe("a month's version folder", () => {
  const src = inputs("month");
  const a = join(work, "out-a"), b = join(work, "out-b");

  it("is the same bytes when built twice, the second time from the kept days", async () => {
    await buildMonth(MONTH, a, { ...src, ...quiet });
    const kept = readFileSync(join(src.days, "2026-12-31/done.json"), "utf8");
    rmSync(join(src.days, "2026-12-31/coverage.json")); // made again from the capture
    await buildMonth(MONTH, b, { ...src, ...quiet });
    expect(readFileSync(join(src.days, "2026-12-31/done.json"), "utf8")).toBe(kept); // not built again
    const c = join(work, "out-c");
    await buildMonth(MONTH, c, { ...src, days: join(work, "days-c"), ...quiet });
    expect(readdirSync(a).sort()).toEqual([
      "CHANGES.md", "LICENSE.txt", "README.md", "SHA256SUMS", "coverage_2026-12.csv", "forecast_bands_2026-12.csv.gz", "hourly_2026-12.csv.gz",
      "ledger_2026-12.csv.gz", "manifest.json", "reliability_2026-12.csv.gz", "spacewx_2026-12.csv",
    ]);
    for (const other of [b, c]) for (const f of readdirSync(a)) expect(sha(readFileSync(join(other, f))), f).toBe(sha(readFileSync(join(a, f))));
  }, 60_000);

  it("lists every file but itself in SHA256SUMS, and describes the tables in manifest.json", () => {
    const sums = readFileSync(join(a, "SHA256SUMS"), "utf8").trim().split("\n").map((l) => l.split("  ") as [string, string]);
    expect(sums.map(([, f]) => f)).toEqual(readdirSync(a).filter((f) => f !== "SHA256SUMS").sort());
    for (const [hash, f] of sums) expect(sha(readFileSync(join(a, f)))).toBe(hash);
    // The same bytes, laid out as the public code repository keeps them (decision 248).
    expect(readFileSync(join(`${a}.repo`, "datasets/2026-12/v1/SHA256SUMS"), "utf8")).toBe(readFileSync(join(a, "SHA256SUMS"), "utf8"));
    expect(readFileSync(join(a, "README.md"), "utf8")).toContain("\nhttps://github.com/kd9taw/open-spotting-network/blob/main/datasets/2026-12/v1/SHA256SUMS\n");
    const m = JSON.parse(readFileSync(join(a, "manifest.json"), "utf8"));
    expect(m).toMatchObject({ month: MONTH, label: "from 30 December", from: "2026-12-30T00:00:00Z", to: "2027-01-01T00:00:00Z", version: 1, base: "https://data.openspotting.org/2026-12/v1/" });
    expect(m.rehearsal).toBeUndefined();
    expect(m.files.map((f: { table: string }) => f.table)).toEqual(["hourly", "ledger", "reliability", "forecast_bands", "coverage", "spacewx"]);
    for (const f of m.files) {
      const raw = readFileSync(join(a, f.name));
      expect(f.from, f.table).toBe(f.table === "forecast_bands" ? "2026-12-30T02:45:00Z" : "2026-12-30T00:00:00Z");
      expect([f.bytes, f.sha256, f.rows]).toEqual([raw.length, sha(raw), text(a, f.name).trim().split("\n").length - 1]);
    }
  });

  it("names each file's licence, and claims CC BY 4.0 for OSN's own tables only", () => {
    const m = JSON.parse(readFileSync(join(a, "manifest.json"), "utf8"));
    expect(Object.fromEntries(m.files.map((f: { table: string; licence: string }) => [f.table, f.licence]))).toEqual({
      hourly: "CC BY 4.0", ledger: "CC BY 4.0", reliability: "CC BY 4.0", forecast_bands: "CC BY 4.0", coverage: "CC BY 4.0", spacewx: "public domain (NOAA)",
    });
    for (const f of ["README.md", "LICENSE.txt"]) {
      const said = readFileSync(join(a, f), "utf8").replace(/\s+/g, " ");
      expect(said, f).toMatch(/not subject to copyright protection, and CC BY 4\.0 does not cover it/);
      expect(said, f).toContain("NOAA does not endorse this dataset");
      expect(said, f).toContain("rounded to four significant digits, by the Open Spotting Network");
      expect(said, f).toContain("https://www.weather.gov/disclaimer");
    }
  });

  it("holds the days end to end, under one header", () => {
    const coverage = text(a, "coverage_2026-12.csv").trim().split("\n");
    expect(coverage.length).toBe(49);
    // Every report counts, the last of a file too: 14 files of 5,500 and one of 25, and 14 of 25.
    expect([coverage[13], coverage[14]].map((l) => l!.split(",")[4])).toEqual(["77025", "350"]);
    const hourly = text(a, "hourly_2026-12.csv.gz").trim().split("\n");
    expect(hourly.filter((l) => l.startsWith("v,"))).toHaveLength(1);
    expect(hourly.filter((l) => l.includes(",EN,JO,"))).toHaveLength(48);
    // EN is measured within itself and never open; JO is open on one of the two days (decision 264).
    expect(text(a, "reliability_2026-12.csv.gz").trim().split("\n").slice(1).map((l) => l.split(",").slice(0, 9).join())).toEqual([
      "1,2026-12,20m,FT8,EN,EN,12,2,0", "1,2026-12,20m,FT8,EN,JO,12,2,2", "1,2026-12,20m,FT8,JO,EN,12,2,2", "1,2026-12,20m,FT8,JO,JO,12,2,1",
    ]);
    const forecasts = text(a, "forecast_bands_2026-12.csv.gz").trim().split("\n").slice(1).map((l) => l.split(","));
    expect(forecasts).toHaveLength(192 - 11);
    // What the forecast issued 60 minutes later said, not one between.
    for (const r of forecasts) expect(r[10], r[1]).toBe(openAt((Number(r[1]) + 3600) * 1000) ? "1" : "0");
    expect(readFileSync(join(a, "README.md"), "utf8")).not.toMatch(/\{\{|DRAFT|undefined|NaN/);
  });

  it("passes the independent check, which fails on a wrong value", async () => {
    const check = (dir: string) => new Promise<{ code: number; out: string }>((done) => {
      execFile("python3", ["-I", "tools/dataset-check.py", dir, "--capture", src.capture, "--bucket", src.bucket, "--spacewx", src.spacewx, "--days", "2026-12-31", "--jobs", "1"],
        (e, stdout, stderr) => done({ code: e ? Number(e.code ?? 1) : 0, out: stdout + stderr }));
    });
    const good = await check(a);
    expect(good.out).not.toMatch(/FAIL|Traceback/);
    expect(good.out).toContain("7c 2026-12-31 open at 19:30Z: 1 cells");
    expect(good.code).toBe(0);
    const wrong = join(work, "out-wrong");
    cpSync(a, wrong, { recursive: true });
    const file = join(wrong, "forecast_bands_2026-12.csv.gz");
    // One outcome turned round: 18:15Z of the 30th, whose hour after was open.
    const at = Date.parse("2026-12-30T18:15:00Z") / 1000;
    writeFileSync(file, gzipSync(text(a, "forecast_bands_2026-12.csv.gz").replace(new RegExp(`^(1,${at},.*),1$`, "m"), "$1,0")));
    const listed = join(wrong, "manifest.json");
    writeFileSync(listed, readFileSync(listed, "utf8").replace("public domain (NOAA)", "CC BY 4.0"));
    // One closed row within an area lost from the 30th, a day not recounted, and another row under the daily rule's version.
    const within = `2,${(FROM + 12 * HOUR) / 1000},20m,FT8`;
    const ledger = text(a, "ledger_2026-12.csv.gz");
    expect(ledger).toContain(`${within},JO,JO,0\n`);
    writeFileSync(join(wrong, "ledger_2026-12.csv.gz"), gzipSync(ledger.replace(`${within},JO,JO,0\n`, "").replace(`${within},EN,EN`, `1${within.slice(1)},EN,EN`)));
    const bad = await check(wrong);
    expect(bad.out).toMatch(/FAIL {2}1d versions: 0 tables and 1 rows/);
    expect(bad.out).toMatch(/FAIL {2}3d every pair/);
    expect(bad.out).toMatch(/FAIL {2}1c licences/);
    expect(bad.out).toMatch(/FAIL {2}5a/);
    expect(bad.code).toBe(1);
    // The manifest's own word on a table's rule, wrong with every row right.
    const rule = join(work, "out-rule");
    cpSync(a, rule, { recursive: true });
    const m = JSON.parse(readFileSync(join(rule, "manifest.json"), "utf8"));
    m.files.find((f: { table: string }) => f.table === "ledger").rule = 1;
    writeFileSync(join(rule, "manifest.json"), JSON.stringify(m));
    expect((await check(rule)).out).toMatch(/FAIL {2}1d versions: 1 tables and 0 rows/);
  }, 120_000);

  it("refuses kept forecasts that do not match a daily fingerprint", async () => {
    await expect(buildMonth(MONTH, join(work, "out-f"), { ...src, ...quiet, chained: true })).rejects.toThrow(/fingerprint/);
  });

  it("refuses an output folder that exists, and stops on a value no table may hold", async () => {
    await expect(buildMonth(MONTH, a, { ...src, ...quiet })).rejects.toThrow(/exists/);
    const bad = join(work, "out-bad");
    await expect(buildMonth(MONTH, bad, { ...inputs("bad", "Q0TEST"), ...quiet })).rejects.toThrow(/hourly/);
    expect(existsSync(bad)).toBe(false);
  }, 60_000);

  it("refuses a month whose copies do not reach past its end, and marks a rehearsal", async () => {
    const short = inputs("short");
    rmSync(join(short.capture, `${END + 11 * 60_000}.gz`));
    await expect(buildMonth(MONTH, join(work, "out-s"), { ...short, ...quiet })).rejects.toThrow(/capture/);
    const r = join(work, "out-r");
    await buildMonth(MONTH, r, { ...short, ...quiet, through: "2026-12-30" });
    const m = JSON.parse(readFileSync(join(r, "manifest.json"), "utf8"));
    expect([m.rehearsal, m.to]).toEqual([true, "2026-12-31T00:00:00Z"]);
    expect(existsSync(`${r}.repo`)).toBe(false); // no list of a rehearsal to commit by mistake
  }, 60_000);

  it("needs the reason for a second version", async () => {
    await expect(buildMonth(MONTH, join(work, "out-2"), { ...src, ...quiet, version: 2 })).rejects.toThrow(/changes/);
    const v2 = join(work, "out-v2");
    await buildMonth(MONTH, v2, { ...src, ...quiet, version: 2, changes: "Hour 14 of 30 December was counted twice." });
    expect(readFileSync(join(v2, "CHANGES.md"), "utf8")).toContain("Hour 14 of 30 December was counted twice.");
    expect(JSON.parse(readFileSync(join(v2, "manifest.json"), "utf8")).base).toBe("https://data.openspotting.org/2026-12/v2/");
  }, 60_000);
});

describe("a kept day", () => {
  const src = inputs("kept");
  it("is refused when a file is missing or changed, or it holds less than the capture", () => {
    buildDay("2026-12-31", src.capture, src.days);
    const dir = join(src.days, "2026-12-31");
    expect(readDay(dir, "2026-12-31").hours).toHaveLength(24);
    const ledger = readFileSync(join(dir, "ledger.csv.gz"));
    writeFileSync(join(dir, "ledger.csv.gz"), gzipSync("v\n"));
    expect(() => readDay(dir, "2026-12-31")).toThrow(/ledger/);
    writeFileSync(join(dir, "ledger.csv.gz"), ledger);
    const hour = readFileSync(join(dir, "07.csv.gz"));
    rmSync(join(dir, "07.csv.gz"));
    expect(() => readDay(dir, "2026-12-31")).toThrow(/hours/);
    writeFileSync(join(dir, "07.csv.gz"), gzipSync(gunzipSync(hour).toString().split("\n").slice(0, 1).join("\n") + "\n"));
    expect(() => readDay(dir, "2026-12-31")).toThrow(/rows/);
    writeFileSync(join(dir, "07.csv.gz"), hour);
    const done = JSON.parse(readFileSync(join(dir, "done.json"), "utf8"));
    writeFileSync(join(dir, "done.json"), JSON.stringify({ ...done, reports: Math.round(done.reports * 0.9) }));
    expect(() => readDay(dir, "2026-12-31")).toThrow(/reports/);
  });
});
