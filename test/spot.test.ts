import { describe, expect, it } from "vitest";
import { parseSpot } from "../src/spot";

const enc = (o: unknown) => new TextEncoder().encode(typeof o === "string" ? o : JSON.stringify(o));

describe("parseSpot", () => {
  it("renames the feed's fields and invents nothing", () => {
    const raw = { sq: 30142870791, f: 14075239, md: "FT8", rp: -12, t: 1796342400, t_tx: 1796342385,
      sc: "K1ABC", sl: "FN42", rc: "JA1ZZZ", rl: "PM95", sa: 291, ra: 339, b: "20m" };
    expect(parseSpot(enc(raw))).toEqual({
      sq: 30142870791, freqHz: 14075239, band: "20m", mode: "FT8", snrDb: -12,
      rxTime: 1796342400, txTime: 1796342385,
      senderCall: "K1ABC", senderGrid: "FN42", senderDxcc: 291,
      receiverCall: "JA1ZZZ", receiverGrid: "PM95", receiverDxcc: 339,
    });
  });

  it("leaves out the transmit time when the feed does", () => {
    const s = parseSpot(enc({ sq: 1, f: 1, md: "FT8", rp: 0, t: 5, sc: "A", sl: "AA00", rc: "B", rl: "BB11", sa: 1, ra: 2, b: "20m" }));
    expect(s && "txTime" in s).toBe(false);
  });

  it("rejects what is not a spot", () => {
    expect(parseSpot(enc("not json"))).toBeUndefined();
    expect(parseSpot(enc("[1,2]"))).toBeUndefined();
    expect(parseSpot(enc({ f: 1, t: 5 }))).toBeUndefined();
    expect(parseSpot(enc({ sq: 1, f: 1 }))).toBeUndefined();
  });

  it("keeps no more than six characters of a locator", () => {
    // The feed carries locators down to a few metres. Six characters is as fine as is kept.
    const text = (sl: string, rl: string) => new TextEncoder().encode(JSON.stringify(
      { sq: 1, f: 14074000, md: "FT8", rp: -5, t: 1796400000, sc: "K1ABC", sl, sa: 291, rc: "JA1ZZZ", rl, ra: 339, b: "20m" }));
    expect(parseSpot(text("FN42aa11bb", "PM95vq37"))).toMatchObject({ senderGrid: "FN42aa", receiverGrid: "PM95vq" });
    expect(parseSpot(text("FN42", "PM95vq"))).toMatchObject({ senderGrid: "FN42", receiverGrid: "PM95vq" });
    // The raw sample includes spots with no locator. They must not stop the reader.
    const bare = new TextEncoder().encode(JSON.stringify({ sq: 1, f: 14074000, md: "FT8", rp: -5, t: 1796400000, sc: "K1ABC", rc: "JA1ZZZ", b: "20m" }));
    expect(() => parseSpot(bare)).not.toThrow();
  });
});
