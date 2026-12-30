// The attribution text every reply carries: OSN's own credit first, so a program that shows
// the reply's attribution meets OSN's terms of use, then the credit the feed's terms ask for,
// word for word. The routes' own tests hold each reply to ATTRIBUTION or to its example.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ATTRIBUTION, checkScore, scoreReply } from "../src/intake";

const OSN = "Data from the Open Spotting Network (openspotting.org).";
const FEED = "Data from PSK Reporter by Philip Gladstone. Live spots from mqtt.pskreporter.info by Tom Fanning M0LTE.";

const credits = (text: string) => {
  expect(text.startsWith(`${OSN} `)).toBe(true);
  expect(text).toContain(FEED);
};

describe("the attribution text", () => {
  it("starts with OSN's credit and keeps the feed's credit word for word", () => {
    credits(ATTRIBUTION);
  });

  it("is the same in a score reply", () => {
    const r = checkScore({ v: 1, call: "Q0TEST", grid: "EN52", band: "20m", mode: "FT8", targets: ["Q1DX"], keep: false });
    if (!r.ok) throw new Error(r.why);
    credits(scoreReply(r.request, 1_800_000_000).reply.attribution);
  });

  it("is the same in every example reply that carries one", () => {
    const files = readdirSync("examples/v0").filter((f) => f.endsWith(".json")); // vitest runs from the repository root
    const shown = files.flatMap((f) => {
      const body = JSON.parse(readFileSync(`examples/v0/${f}`, "utf8")) as { attribution?: string };
      return body.attribution === undefined ? [] : [body.attribution];
    });
    expect(shown.length).toBeGreaterThanOrEqual(7);
    for (const text of shown) credits(text);
  });

  it("is the same in every card reply's example: the card, one band's card, the pair and the daily check", () => {
    for (const f of ["card-reply.json", "card-band-reply.json", "card-provisional-reply.json", "card-at-reply.json", "cards-check-reply.json"]) {
      const body = JSON.parse(readFileSync(`examples/v0/${f}`, "utf8")) as { attribution?: string };
      credits(body.attribution ?? "");
    }
  });
});
