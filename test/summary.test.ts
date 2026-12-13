import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DOMINANCE, HourSummary, SUMMARY_COLUMNS, SUMMARY_ON, SUMMARY_VERSION, summaryCsv, type SummaryRow } from "../src/summary";
import type { Spot } from "../src/spot";

const HOUR = 1_796_558_400; // 2026-12-06 08:00Z, Unix seconds
let sq = 0;
const spot = (senderCall: string, receiverCall: string, extra: Partial<Spot> = {}): Spot => ({
  sq: ++sq, freqHz: 14_074_000, band: "20m", mode: "FT8", snrDb: -10, rxTime: HOUR + 60,
  senderCall, senderGrid: "EN52", senderDxcc: 291, receiverCall, receiverGrid: "JO31", receiverDxcc: 230, ...extra,
});
/** `n` senders in EN each heard by `m` receivers in JO: n * m reports, one per pair. */
const block = (n: number, m: number, extra: Partial<Spot> = {}, tag = "") =>
  Array.from({ length: n }, (_, i) => Array.from({ length: m }, (_, j) => spot(`Q0${tag}${i}S`, `Q1${tag}${j}R`, extra))).flat();

const build = (spots: Spot[], hour = HOUR) => {
  const s = new HourSummary(hour);
  s.add(spots);
  return s;
};
const cell = (rows: SummaryRow[], from: string, to: string, band = "20m", mode = "FT8") =>
  rows.find((r) => r.from === from && r.to === to && r.band === band && r.mode === mode);

describe("HourSummary", () => {
  it("is off until the owner approves the fields", () => {
    expect(SUMMARY_ON).toBe(false);
    expect(DOMINANCE).toBe(0.5);
  });

  it("is reached by no deployed code, so the server builds and writes no summary", () => {
    // A peak hour's summary measured 263 MB, twice what the feed bridge's object may use:
    // it is built offline (tools/summarise-capture.mjs) until a home for it is decided.
    const users = readdirSync("src").filter((f) => f !== "summary.ts" && /["']\.\/summary(\.ts)?["']/.test(readFileSync(`src/${f}`, "utf8")));
    expect(users).toEqual([]);
  });

  it("counts reports, distinct senders, receivers and pairs per band, mode and pair of fields", () => {
    // Five senders each heard by five receivers, twice: 50 reports, 25 pairs.
    const rows = build([...block(5, 5), ...block(5, 5)]).rows();
    expect(cell(rows, "EN", "JO")).toMatchObject({
      v: SUMMARY_VERSION, hour: HOUR, band: "20m", mode: "FT8",
      reports: 50, senders: 5, receivers: 5, pairs: 25, mutual: 0,
    });
  });

  it("keeps the direction of the path: EN to JO is not JO to EN", () => {
    const rows = build([...block(5, 5), ...block(5, 5, { senderGrid: "JO31", receiverGrid: "EN52" }, "b")]).rows();
    expect(cell(rows, "EN", "JO")!.reports).toBe(25);
    expect(cell(rows, "JO", "EN")!.reports).toBe(25);
  });

  it("splits by band and by mode", () => {
    const rows = build([...block(5, 5), ...block(5, 5, { band: "40m" }), ...block(5, 5, { mode: "FT4" })]).rows();
    expect(cell(rows, "EN", "JO", "20m", "FT8")!.reports).toBe(25);
    expect(cell(rows, "EN", "JO", "40m", "FT8")!.reports).toBe(25);
    expect(cell(rows, "EN", "JO", "20m", "FT4")!.reports).toBe(25);
  });

  it("labels a band outside the list as other, as the published counts do", () => {
    const rows = build(block(5, 5, { band: "11m" })).rows();
    expect(cell(rows, "EN", "JO", "other")!.reports).toBe(25);
  });

  it("reads the field from the first two letters of a locator of any length, in capitals", () => {
    const rows = build([...block(5, 5, { senderGrid: "en52ab", receiverGrid: "jo31" }), ...block(5, 5, { senderGrid: "EN5", receiverGrid: "JO31KL22" }, "b")]).rows();
    expect(cell(rows, "EN", "JO")!.reports).toBe(50);
  });

  it("leaves out reports from another hour, and says how many", () => {
    const s = build([...block(5, 5), spot("Q2A", "Q2B", { rxTime: HOUR - 1 }), spot("Q2A", "Q2B", { rxTime: HOUR + 3600 })]);
    expect(cell(s.rows(), "*", "*")!.reports).toBe(25);
    expect(s.outside).toBe(2);
    expect(s.reports).toBe(25);
  });

  it("gives SNR spreads as nearest-rank 10th, 50th and 90th percentiles", () => {
    // 25 reports with SNRs -24..0: the 3rd, 13th and 23rd smallest.
    const spots = block(5, 5).map((s, i) => ({ ...s, snrDb: i - 24 }));
    expect(cell(build(spots).rows(), "EN", "JO")).toMatchObject({ snr10: -22, snr50: -12, snr90: -2 });
  });

  it("ignores a missing SNR in the spread but still counts the report", () => {
    const spots = block(5, 5).map((s, i) => (i === 0 ? { ...s, snrDb: undefined as unknown as number } : s));
    expect(cell(build(spots).rows(), "EN", "JO")).toMatchObject({ reports: 25, snr50: -10 });
  });

  it("counts a pair as mutual when the reverse report is seen in the same hour, band and mode", () => {
    // Stations A0..A4 in EN and B0..B4 in JO; every A hears every B and the reverse.
    const a = Array.from({ length: 5 }, (_, i) => `A${i}X`), b = Array.from({ length: 5 }, (_, i) => `B${i}X`);
    const there = a.flatMap((x) => b.map((y) => spot(x, y)));
    // Only the first two B stations' reports of A come back; five more JO stations C0..C4
    // are heard by every A but hear none of them.
    const jo = { senderGrid: "JO31", receiverGrid: "EN52" };
    const back = b.slice(0, 2).flatMap((y) => a.map((x) => spot(y, x, jo)));
    const oneWay = Array.from({ length: 5 }, (_, i) => `C${i}X`).flatMap((y) => a.map((x) => spot(y, x, jo)));
    const rows = build([...there, ...back, ...oneWay]).rows();
    expect(cell(rows, "EN", "JO")).toMatchObject({ pairs: 25, mutual: 10 });
    expect(cell(rows, "JO", "EN")).toMatchObject({ senders: 7, receivers: 5, pairs: 35, mutual: 10 });
    // The world row counts every pair: 25 + 35, of which 20 have their reverse.
    expect(cell(rows, "*", "*")).toMatchObject({ pairs: 60, mutual: 20 });
  });

  it("counts a reverse as mutual only when it lies in a published cell, so a withheld cell's count does not come out", () => {
    // Q10R, one of the five JO receivers, is heard back by three EN stations: JO-EN is withheld (one sender).
    const back = ["Q00S", "Q01S", "Q02S"].map((x) => spot("Q10R", x, { senderGrid: "JO31", receiverGrid: "EN52" }));
    const rows = build([...block(5, 5), ...back]).rows();
    expect(cell(rows, "JO", "EN")).toBeUndefined();
    expect(cell(rows, "EN", "JO")).toMatchObject({ pairs: 25, mutual: 0 });
  });

  it("does not count the reverse from another band or mode", () => {
    const back = block(5, 5, { senderGrid: "JO31", receiverGrid: "EN52", band: "40m" }).map((s) => ({ ...s, senderCall: s.receiverCall, receiverCall: s.senderCall }));
    expect(cell(build([...block(5, 5), ...back]).rows(), "EN", "JO")!.mutual).toBe(0);
  });

  it("withholds a cell with fewer than five senders or five receivers, which would be one station's own figures", () => {
    const one = block(1, 40, { senderGrid: "FN42" }, "x"); // one DX station heard by 40 receivers
    const few = block(40, 4, { senderGrid: "EM10" }, "y"); // 40 senders heard by four receivers
    const rows = build([...block(5, 5), ...one, ...few]).rows();
    expect(cell(rows, "FN", "JO")).toBeUndefined();
    expect(cell(rows, "EM", "JO")).toBeUndefined();
    expect(cell(rows, "EN", "JO")).toBeDefined();
    // Their reports still count in the band's world row, where many stations stand together.
    expect(cell(rows, "*", "*")!.reports).toBe(25 + 40 + 160);
  });

  it("withholds a cell where one sender made more than half the reports", () => {
    // Q00S is heard by the same five receivers seven times more: 35 of 55 reports.
    const loud = Array.from({ length: 6 }, () => block(1, 5)).flat();
    expect(cell(build([...block(5, 5), ...loud]).rows(), "EN", "JO")).toBeUndefined();
    // At exactly half it is kept: 20 of 40.
    const half = Array.from({ length: 3 }, () => block(1, 5)).flat();
    expect(cell(build([...block(5, 5), ...half]).rows(), "EN", "JO")).toMatchObject({ reports: 40 });
  });

  it("withholds a cell where one receiver made more than half the reports", () => {
    const skimmer = Array.from({ length: 6 }, () => block(5, 1)).flat();
    expect(cell(build([...block(5, 5), ...skimmer]).rows(), "EN", "JO")).toBeUndefined();
  });

  it("counts a report without a usable locator in the world row only", () => {
    const rows = build([...block(5, 5), ...block(5, 5, { receiverGrid: "" }, "b"), ...block(5, 5, { senderGrid: "ZZ99" }, "c")]).rows();
    expect(rows.filter((r) => r.band === "20m").map((r) => `${r.from}-${r.to}`)).toEqual(["*-*", "EN-JO"]);
    expect(cell(rows, "*", "*")!.reports).toBe(75);
  });

  it("withholds the world row when the withheld cells together are a small group, so subtraction cannot give them", () => {
    // World minus EN-JO would be the one FN station's reports.
    const rows = build([...block(5, 5), ...block(1, 5, { senderGrid: "FN42" }, "x")]).rows();
    expect(cell(rows, "EN", "JO")).toMatchObject({ reports: 25 });
    expect(cell(rows, "*", "*")).toBeUndefined();
  });

  it("publishes the world row when nothing is withheld", () => {
    expect(cell(build(block(5, 5)).rows(), "*", "*")).toMatchObject({ reports: 25 });
  });

  it("counts a callsign with a portable or prefix part as its base station", () => {
    const portable = block(5, 5).map((s) => ({ ...s, senderCall: `${s.senderCall}/P`, receiverCall: `EA8/${s.receiverCall}` }));
    expect(cell(build([...block(5, 5), ...portable]).rows(), "EN", "JO")).toMatchObject({ reports: 50, senders: 5, receivers: 5, pairs: 25 });
  });

  it("does not let one station reach the floor under five spellings of its callsign", () => {
    const one = Array.from({ length: 5 }, (_, i) => block(1, 5)[0]!).flatMap((s, i) =>
      Array.from({ length: 5 }, (_, j) => ({ ...s, senderCall: ["Q00S", "Q00S/P", "Q00S/M", "Q00S/QRP", "VE3/Q00S"][i]!, receiverCall: `Q1${j}R` })));
    expect(build(one).rows()).toEqual([]);
  });

  it("does not let one operator reach the receiver floor with five skimmer suffixes", () => {
    // Q1ABC-1 .. Q1ABC-5 are one station's receivers: one receiver, so the cell is withheld.
    const dashed = block(5, 5).map((s) => ({ ...s, receiverCall: `Q1ABC-${s.receiverCall[2]! === "0" ? 5 : s.receiverCall[2]}` }));
    expect(new Set(dashed.map((s) => s.receiverCall)).size).toBe(5);
    expect(build(dashed).rows()).toEqual([]);
    // Folded with a portable part too, and in any case.
    const mixed = block(5, 5).map((s, i) => ({ ...s, receiverCall: ["Q1ABC-1", "q1abc-2", "Q1ABC-3/P", "Q1ABC/P-4", "Q1ABC-SKM"][i % 5]! }));
    expect(build(mixed).rows()).toEqual([]);
  });

  it("withholds the world row when the remainder has five stations a side but one of them made most of its reports", () => {
    // Remainder: an FN cell where one sender is heard by five receivers eight times (40 reports),
    // and four others once each (20): five senders, five receivers, but one sender has 40 of 60.
    const loud = Array.from({ length: 8 }, () => block(1, 5, { senderGrid: "FN42" }, "x")).flat();
    const quiet = block(5, 5, { senderGrid: "FN42" }, "x").filter((s) => s.senderCall !== "Q0x0S");
    const rows = build([...block(5, 5), ...loud, ...quiet]).rows();
    expect(cell(rows, "EN", "JO")).toMatchObject({ reports: 25 });
    expect(cell(rows, "FN", "JO")).toBeUndefined();
    expect(cell(rows, "*", "*")).toBeUndefined();
  });

  it("withholds the world row when only the unlocated reports are left over and they are too few", () => {
    // One station heard by five receivers without a sender locator: world minus EN-JO is its count.
    const rows = build([...block(5, 5), ...block(1, 5, { senderGrid: "" }, "x")]).rows();
    expect(cell(rows, "EN", "JO")).toMatchObject({ reports: 25 });
    expect(cell(rows, "*", "*")).toBeUndefined();
  });

  it("withholds the world row when the withheld cells together pass but the unlocated reports add a dominant station", () => {
    // FN-JO and EM-JO are withheld (four senders each); together they would pass. One
    // unlocated sender heard by five receivers ten times adds 50 of the remainder's 90 reports.
    const fn = block(4, 5, { senderGrid: "FN42" }, "x"), em = block(4, 5, { senderGrid: "EM10" }, "y");
    const lone = Array.from({ length: 10 }, () => block(1, 5, { senderGrid: "" }, "z")).flat();
    const rows = build([...block(5, 5), ...fn, ...em, ...lone]).rows();
    expect(cell(rows, "EN", "JO")).toMatchObject({ reports: 25 });
    expect(cell(rows, "FN", "JO")).toBeUndefined();
    expect(cell(rows, "EM", "JO")).toBeUndefined();
    expect(cell(rows, "*", "*")).toBeUndefined();
    // Without the lone station the remainder passes and the world row is kept.
    expect(cell(build([...block(5, 5), ...fn, ...em]).rows(), "*", "*")).toMatchObject({ reports: 65 });
  });

  it("withholds the world row too when it is under the floor", () => {
    expect(build(block(1, 3)).rows()).toEqual([]);
  });

  it("puts rows in band order, then mode, world row first, then fields", () => {
    const rows = build([...block(5, 5, { band: "20m" }), ...block(5, 5, { band: "40m", senderGrid: "FN42" }), ...block(5, 5, { band: "40m" }, "b")]).rows();
    expect(rows.map((r) => `${r.band} ${r.from}-${r.to}`)).toEqual(["40m *-*", "40m EN-JO", "40m FN-JO", "20m *-*", "20m EN-JO"]);
  });

  it("can be fed in batches and gives what one batch would", () => {
    const spots = [...block(6, 7), ...block(5, 5, { senderGrid: "JO31", receiverGrid: "EN52" }, "b")];
    const parts = new HourSummary(HOUR);
    for (let i = 0; i < spots.length; i += 7) parts.add(spots.slice(i, i + 7));
    expect(parts.rows()).toEqual(build(spots).rows());
  });

  it("treats a callsign in any case as one station", () => {
    const rows = build([...block(5, 5), ...block(5, 5).map((s) => ({ ...s, senderCall: s.senderCall.toLowerCase() }))]).rows();
    expect(cell(rows, "EN", "JO")).toMatchObject({ senders: 5, pairs: 25 });
  });
});

describe("summaryCsv", () => {
  it("writes a header of the columns and one line a row, with no callsign or locator", () => {
    const spots = [...block(5, 5), ...block(5, 5, { band: "40m" })];
    const csv = summaryCsv(build(spots).rows());
    const lines = csv.trimEnd().split("\n");
    expect(lines[0]).toBe(SUMMARY_COLUMNS.join(","));
    expect(lines).toHaveLength(5);
    expect(lines[1]).toBe(`${SUMMARY_VERSION},${HOUR},40m,FT8,*,*,25,5,5,25,0,-10,-10,-10`);
    for (const s of spots) for (const text of [s.senderCall, s.receiverCall, s.senderGrid, s.receiverGrid]) expect(csv).not.toContain(text);
  });

  it("leaves a spread empty when no report in the cell had an SNR", () => {
    const spots = block(5, 5).map((s) => ({ ...s, snrDb: undefined as unknown as number }));
    expect(summaryCsv(build(spots).rows()).split("\n")[1]).toMatch(/,25,0,,,$/);
  });
});
