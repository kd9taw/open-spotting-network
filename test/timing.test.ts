import { describe, expect, it } from "vitest";
import { timingId, timingRecord } from "../src/timing";

describe("timing lines for Workers Logs", () => {
  const ask = { call: "W9XYZ", grid: "EN52wa", band: "20m", mode: "FT8", targets: ["DL1ABC", "JA1ZZZ/P", "VK2ZZZ"] };

  it("holds the fixed msg, the side, the id, the scored band and mode, the number of targets and the figures", () => {
    const got = timingRecord({ msg: "hearsYou-timing", side: "bridge", id: "0a1b2c3d", ask }, { queueMs: 12, gateMs: 2400, waitMs: 0, writesSinceTick: 3, storeWaiting: 0, msSinceTick: null });
    expect(got).toEqual({
      msg: "hearsYou-timing", side: "bridge", id: "0a1b2c3d", band: "20m", mode: "FT8", targets: 3,
      queueMs: 12, gateMs: 2400, waitMs: 0, writesSinceTick: 3, storeWaiting: 0, msSinceTick: null,
    });
  });

  it("holds no callsign or locator, wherever the request put one", () => {
    // Callsigns and locators in every field a request could carry, and in the figures.
    const sly = { call: "W9XYZ", grid: "EN52wa", band: "K1ABC", mode: "FN42", targets: ["DL1ABC", "JA1ZZZ/P"] };
    const figures = { queueMs: 5, note: "W9XYZ", grid: "EN52wa" } as unknown as Record<string, number>;
    const got = JSON.stringify(timingRecord({ msg: "hearsYou-timing", side: "worker", id: "W9XYZ", ask: sly }, figures));
    for (const s of ["W9XYZ", "EN52", "K1ABC", "FN42", "DL1ABC", "JA1ZZZ"]) expect(got).not.toContain(s);
    expect(JSON.parse(got)).toEqual({ msg: "hearsYou-timing", side: "worker", id: null, band: "other", mode: "other", targets: 2, queueMs: 5 });
  });

  it("counts targets only when they are a list", () => {
    expect(timingRecord({ msg: "hearsYou-timing", ask: { band: "20m", mode: "FT8", targets: "DL1ABC" } }, {}).targets).toBeNull();
  });

  it("makes a tick line from figures alone", () => {
    expect(timingRecord({ msg: "tick-timing" }, { tickMs: 40, writes: 7, gateMs: 900 })).toEqual({ msg: "tick-timing", tickMs: 40, writes: 7, gateMs: 900 });
  });

  it("makes the tick line carry the pictures built after the last batch and the reports they hold", () => {
    expect(timingRecord({ msg: "tick-timing" }, { tickMs: 40, pictures: 9, pictureReports: 412_000 })).toEqual({ msg: "tick-timing", tickMs: 40, pictures: 9, pictureReports: 412_000 });
  });

  it("makes the Outcomes object's lines with its side, and the scored band and mode only", () => {
    const sly = { call: "W9XYZ", grid: "EN52wa", band: "20m", mode: "FT8", targets: ["DL1ABC"] };
    const got = timingRecord({ msg: "admitScore-timing", side: "outcomes", id: "0a1b2c3d", ask: sly }, { queueMs: 3, gateMs: 11, admitted: true });
    expect(got).toEqual({ msg: "admitScore-timing", side: "outcomes", id: "0a1b2c3d", band: "20m", mode: "FT8", targets: 1, queueMs: 3, gateMs: 11, admitted: true });
    expect(timingRecord({ msg: "answerScore-timing", side: "outcomes" }, { queueMs: 1 })).toEqual({ msg: "answerScore-timing", side: "outcomes", queueMs: 1 });
  });

  it("drops figures that are not finite numbers, true/false or null", () => {
    expect(timingRecord({ msg: "tick-timing" }, { a: NaN, b: Infinity, c: false, d: null } as Record<string, number | boolean | null>)).toEqual({ msg: "tick-timing", c: false, d: null });
  });

  it("makes ids of eight hex digits, which the record keeps", () => {
    const id = timingId();
    expect(id).toMatch(/^[0-9a-f]{8}$/);
    expect(timingId()).not.toBe(id);
    expect(timingRecord({ msg: "tick-timing", id }, {}).id).toBe(id);
  });
});
