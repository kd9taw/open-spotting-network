// S3 of the heard design (tasks/heard-design.md, sections 1 and 6): the server's one parser
// of a heard decode's message. Promise 1: each FT8/FT4 message form parses to the right
// fields; text that fits no form is kept as free text, whole, and nothing is guessed from it.
// The clients take WSJT-X's a-priori and "?" marks out into `ap` and `lowq`, so messages here
// carry none. Made-up Q0 calls only.
import { describe, expect, it } from "vitest";
import { AMATEUR } from "../src/gate0";
import { CALL_SHAPE, parseMessage } from "../src/heard-message";

const free = (msg: string) => ({ kind: "free", text: msg });

describe("parseMessage: calls to all", () => {
  it("CQ with a locator", () => {
    expect(parseMessage("CQ Q0ABC EN52")).toEqual({ kind: "cq", from: "Q0ABC", grid: "EN52" });
  });
  it("CQ without a locator, and a portable or prefixed callsign", () => {
    expect(parseMessage("CQ Q0ABC")).toEqual({ kind: "cq", from: "Q0ABC" });
    expect(parseMessage("CQ Q0ABC/P EN52")).toEqual({ kind: "cq", from: "Q0ABC/P", grid: "EN52" });
    expect(parseMessage("CQ Q2/Q0ABC")).toEqual({ kind: "cq", from: "Q2/Q0ABC" });
  });
  it("CQ with a word or a three-digit frequency", () => {
    expect(parseMessage("CQ DX Q0ABC EN52")).toEqual({ kind: "cq", cq: "DX", from: "Q0ABC", grid: "EN52" });
    expect(parseMessage("CQ POTA Q0ABC EN52")).toEqual({ kind: "cq", cq: "POTA", from: "Q0ABC", grid: "EN52" });
    expect(parseMessage("CQ 290 Q0ABC EN52")).toEqual({ kind: "cq", cq: "290", from: "Q0ABC", grid: "EN52" });
  });
  it("QRZ and DE in place of CQ", () => {
    expect(parseMessage("QRZ Q0ABC EN52")).toEqual({ kind: "cq", word: "QRZ", from: "Q0ABC", grid: "EN52" });
    expect(parseMessage("DE Q0ABC EN52")).toEqual({ kind: "cq", word: "DE", from: "Q0ABC", grid: "EN52" });
  });
  it("a hashed callsign is taken without its brackets; an unresolved one is not named", () => {
    expect(parseMessage("CQ <Q0ABC/MM>")).toEqual({ kind: "cq", from: "Q0ABC/MM" });
    expect(parseMessage("CQ <...> EN52")).toEqual({ kind: "cq", grid: "EN52" });
  });
});

describe("parseMessage: one station calling another", () => {
  it("a call with a locator", () => {
    expect(parseMessage("Q0AAA Q0BBB EN52")).toEqual({ kind: "directed", to: "Q0AAA", from: "Q0BBB", grid: "EN52" });
  });
  it("a bare call", () => {
    expect(parseMessage("Q0AAA Q0BBB")).toEqual({ kind: "directed", to: "Q0AAA", from: "Q0BBB" });
  });
  it("a report and an R-report", () => {
    expect(parseMessage("Q0AAA Q0BBB -12")).toEqual({ kind: "directed", to: "Q0AAA", from: "Q0BBB", report: -12 });
    expect(parseMessage("Q0AAA Q0BBB +05")).toEqual({ kind: "directed", to: "Q0AAA", from: "Q0BBB", report: 5 });
    expect(parseMessage("Q0AAA Q0BBB R-07")).toEqual({ kind: "directed", to: "Q0AAA", from: "Q0BBB", roger: true, report: -7 });
    expect(parseMessage("Q0AAA Q0BBB R+10")).toEqual({ kind: "directed", to: "Q0AAA", from: "Q0BBB", roger: true, report: 10 });
  });
  it("RR73, RRR and 73 end it; RR73 is not taken for a locator", () => {
    expect(parseMessage("Q0AAA Q0BBB RR73")).toEqual({ kind: "directed", to: "Q0AAA", from: "Q0BBB", end: "RR73" });
    expect(parseMessage("Q0AAA Q0BBB RRR")).toEqual({ kind: "directed", to: "Q0AAA", from: "Q0BBB", end: "RRR" });
    expect(parseMessage("Q0AAA Q0BBB 73")).toEqual({ kind: "directed", to: "Q0AAA", from: "Q0BBB", end: "73" });
  });
  it("R with a locator (the VHF contest form)", () => {
    expect(parseMessage("Q0AAA Q0BBB R EN52")).toEqual({ kind: "directed", to: "Q0AAA", from: "Q0BBB", roger: true, grid: "EN52" });
  });
  it("hashed callsigns, named and not", () => {
    expect(parseMessage("Q0AAA <Q0BBB/P> -12")).toEqual({ kind: "directed", to: "Q0AAA", from: "Q0BBB/P", report: -12 });
    expect(parseMessage("<...> Q0BBB RR73")).toEqual({ kind: "directed", from: "Q0BBB", end: "RR73" });
    expect(parseMessage("Q0AAA <...> -12")).toEqual({ kind: "directed", to: "Q0AAA", report: -12 });
  });
});

describe("parseMessage: DXpedition and contest forms", () => {
  it("a Fox message: one station gets RR73, the next a report, from the hashed Fox", () => {
    expect(parseMessage("Q0AAA RR73; Q0CCC <Q0FOX> -12")).toEqual({
      kind: "fox", from: "Q0FOX", fox: [{ to: "Q0AAA", end: "RR73" }, { to: "Q0CCC", report: -12 }],
    });
  });
  it("RTTY Roundup: report and state or serial, with R and TU", () => {
    expect(parseMessage("Q0AAA Q0BBB 579 WI")).toEqual({ kind: "directed", to: "Q0AAA", from: "Q0BBB", exchange: "579 WI" });
    expect(parseMessage("Q0AAA Q0BBB R 559 0013")).toEqual({ kind: "directed", to: "Q0AAA", from: "Q0BBB", roger: true, exchange: "559 0013" });
    expect(parseMessage("TU; Q0AAA Q0BBB R 579 MA")).toEqual({ kind: "directed", tu: true, to: "Q0AAA", from: "Q0BBB", roger: true, exchange: "579 MA" });
  });
  it("Field Day: class and section", () => {
    expect(parseMessage("Q0AAA Q0BBB 2A EMA")).toEqual({ kind: "directed", to: "Q0AAA", from: "Q0BBB", exchange: "2A EMA" });
    expect(parseMessage("Q0AAA Q0BBB R 12F WI")).toEqual({ kind: "directed", to: "Q0AAA", from: "Q0BBB", roger: true, exchange: "12F WI" });
  });
  it("EU VHF: report with serial, and a six-character locator", () => {
    expect(parseMessage("<Q0AAA> <Q0BBB> 570123 JO22OI")).toEqual({ kind: "directed", to: "Q0AAA", from: "Q0BBB", exchange: "570123 JO22OI" });
    expect(parseMessage("<Q0AAA> <Q0BBB> R 590003 IO91NP")).toEqual({ kind: "directed", to: "Q0AAA", from: "Q0BBB", roger: true, exchange: "590003 IO91NP" });
  });
});

describe("parseMessage: anything else is free text, kept whole and never guessed", () => {
  it.each([
    "TNX BOB 73 GL",
    "Q0AAA Q0BBB TNX",       // two callsigns but no form after them
    "Q0AAA Q0BBB -12 EXTRA", // a form with something after it
    "CQ",
    "CQ EN52",               // no callsign
    "CQ Q0ABC EN52 X",
    "Q0AAA",
    "0123456789ABCDEF01",    // telemetry
    "cq q0abc en52",         // not as WSJT-X prints it
    "",
    "Q0AAA RR73; Q0CCC Q0FOX -12", // a Fox message names the Fox hashed
    "CQ Q0ABC RR73",               // RR73 is not a locator after CQ
    "Q0AAA Q0BBB R RR73",          // nor after R
    "TU; Q0AAA Q0BBB -12",         // TU; comes only with an RTTY Roundup exchange
    "TU; Q0AAA Q0BBB RR73",
    "TU; Q0AAA Q0BBB EN52",
    "TU; Q0AAA Q0BBB 2A EMA",      // a Field Day exchange is not RTTY Roundup
  ])("%j", (msg) => {
    expect(parseMessage(msg)).toEqual(free(msg));
  });
  it("callsigns are shaped as the intake shapes them", () => {
    expect(CALL_SHAPE.source).toBe(AMATEUR.source);
  });
  it("only callsign-shaped words are taken as callsigns", () => {
    expect(parseMessage("HELLO WORLD EN52")).toEqual(free("HELLO WORLD EN52"));
    expect(parseMessage("Q0AAA RR73 EN52")).toEqual(free("Q0AAA RR73 EN52"));
  });
});
