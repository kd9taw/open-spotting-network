import { describe, expect, it } from "vitest";
import { feedCheck, type FeedSpot } from "../src/feed-check";
import { attemptKey } from "../src/gate0";
import type { CallOutcome, QsyOutcome, StoredOutcome } from "../src/intake";

const T0 = 1_780_000_000;

function call(over: Partial<CallOutcome> = {}): CallOutcome {
  return {
    v: 1, kind: "call", call: "W9XYZ", app: "test", t: T0, band: "20m", mode: "FT8", me: "EN52", dx: "JA1XYZ",
    snr: -10, snrAge: 5, ntx: 3, init: "me", p: 0.5, shown: false, ok: true, logged: true, ...over,
  };
}
const stored = (record: CallOutcome | QsyOutcome, id = 1): StoredOutcome => ({ id, at: record.t * 1000, from: "aa", record });
const spot = (senderCall: string, rxTime: number, over: Partial<FeedSpot> = {}): FeedSpot =>
  ({ senderCall, rxTime, band: "20m", mode: "FT8", ...over });

describe("the feed check", () => {
  it("confirms a call when the caller was heard on that band and mode during the attempt", () => {
    const r = call();
    const got = feedCheck([stored(r)], [spot("W9XYZ", T0 + 15)]);
    expect(got.confirmed.map(attemptKey)).toEqual([attemptKey(r)]);
    expect(got).toMatchObject({ checked: 1, confirmedCount: 1, dxHeard: 0 });
  });

  it("does not confirm when the caller was not heard, or heard elsewhere or at another time", () => {
    const got = feedCheck([stored(call())], [
      spot("JA1XYZ", T0 + 15),
      spot("W9XYZ", T0 + 15, { band: "40m" }),
      spot("W9XYZ", T0 + 15, { mode: "FT4" }),
      spot("W9XYZ", T0 - 61),
      spot("W9XYZ", T0 + 601),
    ]);
    expect(got.confirmed).toEqual([]);
    expect(got).toMatchObject({ checked: 1, confirmedCount: 0, dxHeard: 1 });
  });

  it("takes the window edges as given, and a narrower window when asked", () => {
    const rs = [call({ t: T0 }), call({ t: T0 + 10_000 })];
    const spots = [spot("W9XYZ", T0 - 60), spot("W9XYZ", T0 + 10_000 + 600)];
    expect(feedCheck(rs.map((r, i) => stored(r, i)), spots).confirmedCount).toBe(2);
    expect(feedCheck(rs.map((r, i) => stored(r, i)), spots, { before: 59, after: 599 }).confirmedCount).toBe(0);
  });

  it("matches callsigns ignoring case and portable parts, as the rest of the code takes them", () => {
    const got = feedCheck(
      [stored(call({ call: "W9XYZ/P", dx: "JA1XYZ" }), 1), stored(call({ call: "K1ABC", dx: "VP2V/JA2ABC" }), 2)],
      [spot("w9xyz", T0 + 30), spot("K1ABC/M", T0 + 30), spot("JA2ABC/9", T0 + 30), spot("ja1xyz/p", T0 + 30)],
    );
    expect(got.confirmedCount).toBe(2);
    expect(got.dxHeard).toBe(2);
  });

  it("counts the station called as heard only on the same band, mode and window", () => {
    const got = feedCheck([stored(call())], [spot("JA1XYZ", T0 + 30, { band: "15m" }), spot("JA1XYZ", T0 + 700)]);
    expect(got.dxHeard).toBe(0);
  });

  it("checks only calls, and each attempt once however many spots match", () => {
    const qsy: QsyOutcome = { ...call(), kind: "qsy", surface: "list", rule: "a", decoded: true };
    const got = feedCheck([stored(call(), 1), stored(qsy, 2)], [spot("W9XYZ", T0 + 15), spot("W9XYZ", T0 + 30), spot("JA1XYZ", T0), spot("JA1XYZ", T0 + 5)]);
    expect(got).toMatchObject({ checked: 1, confirmedCount: 1, dxHeard: 1 });
  });
});
