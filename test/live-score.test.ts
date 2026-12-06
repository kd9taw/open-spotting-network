import { describe, expect, it } from "vitest";
import { cell, corrected, correction, hearsYou, inputs, summarise, type Heard } from "../src/live-score";
import { CURVES } from "../src/score-curves";

const h = (sender: string, senderCell: string, receiver: string, receiverCell: string): Heard => ({ sender, senderCell, receiver, receiverCell });

// Two areas. From EN to JO every pair decodes; from JO to EN none does.
const rows: Heard[] = [
  h("W1", "EN00", "DL1", "JO00"), h("W1", "EN00", "DL2", "JO00"),
  h("W2", "EN00", "DL1", "JO00"), h("W2", "EN00", "DL2", "JO00"),
  h("DL9", "JO00", "DL1", "JO00"),
  h("W1", "EN00", "DL1", "JO00"), // a second report of the same pair counts once
];

describe("cell", () => {
  it("halves a four-character square each way", () => {
    expect(cell("EN52")).toBe("EN10");
    expect(cell("JO01")).toBe("JO00");
  });
});

describe("summarise", () => {
  const s = summarise(rows);
  it("counts each pair of stations once", () => {
    expect(s.pairs.size).toBe(5);
    expect(s.rate).toBeCloseTo(5 / (3 * 2));
  });
  it("gives a path its share of pairs that decoded, pulled towards the overall rate", () => {
    // 4 of 4 pairs from EN00 to JO00, with 20 pairs' worth of the overall rate.
    expect(s.path("EN00", "JO00")).toBeCloseTo((4 + 20 * s.rate) / (4 + 20));
    expect(s.path("JO00", "EN00")).toBeCloseTo(s.rate);
  });
  it("gives a station its own record, or the overall rate if it has none", () => {
    expect(s.heardBy("W1")).toBeCloseTo((2 + 20 * s.rate) / (2 + 20));
    expect(s.heardBy("K9NEW")).toBeCloseTo(s.rate);
    expect(s.hears("DL1")).toBeCloseTo((3 + 20 * s.rate) / (3 + 20));
    expect(s.hears("W1")).toBeCloseTo(s.rate);
  });
});

describe("summarise without the list of pairs", () => {
  // The server asks for this: the list is the bulk of a summary and it never reads it.
  const lean = summarise(rows, false), full = summarise(rows);
  it("lists no pairs and gives the same shares", () => {
    expect(lean.pairs.size).toBe(0);
    expect(lean.rate).toBe(full.rate);
    expect([...lean.senders]).toEqual([...full.senders]);
    expect([...lean.receivers]).toEqual([...full.receivers]);
    for (const [a, b] of [["EN00", "JO00"], ["JO00", "EN00"], ["JO00", "JO00"], ["ZZ00", "EN00"]] as const) expect(lean.path(a, b)).toBe(full.path(a, b));
    for (const c of ["W1", "W2", "DL9", "DL1", "DL2", "K9NEW"]) {
      expect(lean.heardBy(c)).toBe(full.heardBy(c));
      expect(lean.hears(c)).toBe(full.hears(c));
    }
  });
  it("counts a station that moved between areas where it was last", () => {
    const moved = summarise([h("W1", "EN00", "DL1", "JO00"), h("W1", "FN00", "DL2", "JO00")], false);
    expect(moved.senders.get("W1")).toBe("FN00");
    // Both pairs now count as from FN00, and none from EN00.
    expect(moved.path("FN00", "JO00")).toBeCloseTo((2 + 20 * moved.rate) / (2 + 20));
    expect(moved.path("EN00", "JO00")).toBeCloseTo(moved.rate);
  });
});

describe("hearsYou", () => {
  const s = summarise(rows);
  // Constant 0, then weight 1 on each input: easy to check by hand.
  const straight = Array.from({ length: 21 }, (_, i) => i / 20);
  const curves = { own: { weights: [0, 1, 1, 1], table: straight }, area: { weights: [0, 1, 1], table: straight } };
  const logit = (p: number) => Math.log(p / (1 - p));
  const inv = (z: number) => 1 / (1 + Math.exp(-z));

  it("uses the station's own reception record when it reports", () => {
    const got = hearsYou(s, curves, { call: "W1", cell: "EN00" }, "DL1");
    expect(got?.basis).toBe("own");
    expect(got?.h).toBeCloseTo(inv(logit(s.path("EN00", "JO00")) + logit(s.heardBy("W1")) + logit(s.hears("DL1"))));
  });
  it("falls back to the station's area when it only transmits", () => {
    const got = hearsYou(s, curves, { call: "W1", cell: "EN00" }, "DL9");
    expect(got?.basis).toBe("area");
    expect(got?.h).toBeCloseTo(inv(logit(s.path("EN00", "JO00")) + logit(s.heardBy("W1"))));
  });
  it("hands back the inputs it used, so another curve can be applied to them later", () => {
    expect(hearsYou(s, curves, { call: "W1", cell: "EN00" }, "DL1")?.x).toEqual(inputs(s, "W1", "EN00", "DL1", "JO00"));
  });
  it("has nothing to say about a station nobody has reported", () => {
    expect(hearsYou(s, curves, { call: "W1", cell: "EN00" }, "ZZ9ZZ")).toBeNull();
  });
  it("takes callsigns in any case", () => {
    expect(hearsYou(s, curves, { call: "w1", cell: "EN00" }, "dl1")?.basis).toBe("own");
  });
});

describe("the correction table", () => {
  it("reads between its points", () => {
    const table = Array.from({ length: 21 }, (_, i) => i / 40); // says half of everything
    expect(corrected(table, 0.5)).toBeCloseTo(0.25);
    expect(corrected(table, 0.525)).toBeCloseTo(0.2625);
    expect(corrected(table, 1)).toBeCloseTo(0.5);
  });
  it("is built from what happened at each level of confidence, and never goes down", () => {
    // Said 0.1: 1 in 10 happened. Said 0.9: only half did. Nothing in between.
    const said = [...Array(10).fill(0.1), ...Array(10).fill(0.9)];
    const happened = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
    const table = correction(said, happened);
    expect(table).toHaveLength(21);
    expect(corrected(table, 0.1)).toBeCloseTo(0.1);
    expect(corrected(table, 0.9)).toBeCloseTo(0.5);
    for (let i = 1; i < table.length; i++) expect(table[i]!).toBeGreaterThanOrEqual(table[i - 1]!);
  });
});

// A fixed, busy input: 1,500 senders (past the ids that once made a pair key a boxed
// number), 800 receivers, 60 areas, repeats, and stations that move. The digest of every
// output was taken from the code before its memory was cut (bridge report, 2026-12-06),
// so a change in how the summary is held cannot change a single answer.
describe("summarise on a fixed busy input", () => {
  let seed = 7;
  const rand = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const areas = Array.from({ length: 60 }, (_, i) => `${"ABCDEFGHIJ"[i % 10]}${"KLMNOP"[i % 6]}${i % 2}${(i >> 1) % 2}`);
  const busy: Heard[] = Array.from({ length: 20_000 }, () => {
    const s = Math.floor(rand() ** 2 * 1500), q = Math.floor(rand() ** 2 * 800);
    return { sender: `S${s}`, receiver: `R${q}`, senderCell: areas[(s + (rand() < 0.05 ? 1 : 0)) % 60]!, receiverCell: areas[(q * 7) % 60]! };
  });

  it("gives the same answers as before", async () => {
    const answers = (full: boolean) => {
      const s = summarise(busy, full);
      return {
        rate: s.rate, senders: [...s.senders], receivers: [...s.receivers], pairs: [...s.pairs],
        path: areas.concat("ZZ00").flatMap((a) => areas.concat("ZZ00").map((b) => s.path(a, b))),
        heardBy: [...s.senders.keys(), "NOBODY"].map((c) => s.heardBy(c)),
        hears: [...s.receivers.keys(), "NOBODY"].map((c) => s.hears(c)),
        hearsYou: ["R0", "R5", "R799", "S0", "S1499", "NOBODY"].map((dx) => hearsYou(s, CURVES, { call: "S3", cell: areas[3]! }, dx)),
      };
    };
    const digest = async (v: unknown) => {
      const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(v)));
      return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
    };
    expect(await digest(answers(true))).toBe("5e3d5767cb8ff7bb8316c1a79880758e95df5b86ab3e30740540d06d2e4cbbdb");
    expect(await digest(answers(false))).toBe("50c7a30e9f1518a0baf3d17b4ca5432af2463bbd846456053bcafdca25da13ff");
  });
});
