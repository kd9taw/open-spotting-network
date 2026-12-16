// The heard record (decisions 160 and 167), step 1: the checks on a `heard` batch,
// pure, and POST /v0/check taking the new kind. Promise 1: a valid batch is accepted; each
// malformed field is refused with a clear reason; FT8 and FT4 only; the operator's own
// transmissions as a flag per slot, with what was sent, its offset and its power when given
// (decision 202, which reverses 167 d's "no text"); a four-character locator only.
import { describe, expect, it } from "vitest";
import { HEARD_MAX_DECODES, HEARD_MAX_SLOTS, checkHeard } from "../src/heard";
import { Intake, type IntakeRows } from "../src/intake";

/** A whole minute, so FT8 and FT4 slots fall on the grid. */
const NOW_S = 1_796_346_000;

const decode = (extra: Record<string, unknown> = {}) => ({ df: 1234, snr: -12, dt: 0.3, msg: "CQ Q0ABC EN52", ...extra });
const batch = (extra: Record<string, unknown> = {}) => ({
  v: 1, kind: "heard", call: "Q0TEST", me: "EN52", app: "OSN Companion 0.4.0", src: "WSJT-X", band: "20m", dial: 14_074_000, mode: "FT8",
  slots: [{ t: NOW_S - 60, dec: [decode()] }, { t: NOW_S - 45, tx: true }, { t: NOW_S - 30, dec: [] }],
  ...extra,
});
const slots = (...s: unknown[]) => batch({ slots: s });
const why = (got: ReturnType<typeof checkHeard>) => (got.ok ? "accepted" : got.why);

describe("checkHeard: what is accepted", () => {
  it("a valid batch is accepted and kept as sent", () => {
    expect(checkHeard(batch(), NOW_S)).toEqual({ ok: true, record: batch() });
  });

  it("FT4 on its 7.5-second grid", () => {
    expect(why(checkHeard(batch({ mode: "FT4", dial: 14_080_000, slots: [{ t: NOW_S - 52.5, dec: [decode()] }, { t: NOW_S - 45, tx: true }] }), NOW_S))).toBe("accepted");
  });

  it("JTDX, and either program with its version", () => {
    for (const src of ["JTDX", "WSJT-X 2.7.0", "JTDX 2.2.159"]) expect(why(checkHeard(batch({ src }), NOW_S)), src).toBe("accepted");
  });

  it("Nexus, with or without its version", () => {
    for (const src of ["Nexus", "Nexus 1.27.0-beta.1"]) expect(why(checkHeard(batch({ src }), NOW_S)), src).toBe("accepted");
  });

  it("a locator in lower case, stored in capitals", () => {
    expect(checkHeard(batch({ me: "en52" }), NOW_S)).toEqual({ ok: true, record: batch() });
  });

  it("an operator callsign with a prefix or suffix, as sent", () => {
    for (const call of ["Q0TEST/P", "VE3/Q0TEST"]) expect(checkHeard(batch({ call }), NOW_S)).toEqual({ ok: true, record: batch({ call }) });
  });

  it("the edges of every range", () => {
    expect(why(checkHeard(slots({ t: NOW_S - 7 * 86400, dec: [decode({ df: 0, snr: -40, dt: -5 }), decode({ df: 6000, snr: 60, dt: 5, msg: "x".repeat(40) })] }), NOW_S))).toBe("accepted");
    expect(why(checkHeard(slots({ t: NOW_S + 600, dec: Array.from({ length: HEARD_MAX_DECODES }, () => decode()) }), NOW_S))).toBe("accepted");
    expect(why(checkHeard(slots(...Array.from({ length: HEARD_MAX_SLOTS }, (_, i) => ({ t: NOW_S - 15 * i, dec: [] }))), NOW_S))).toBe("accepted");
    expect(why(checkHeard(batch({ dial: 14_000_000 }), NOW_S))).toBe("accepted");
    expect(why(checkHeard(batch({ dial: 14_350_999 }), NOW_S))).toBe("accepted");
  });

  it("an inferred empty slot and marked decodes, kept as sent", () => {
    const sent = slots({ t: NOW_S - 30, dec: [], inf: true }, { t: NOW_S - 15, dec: [decode({ ap: true }), decode({ lowq: true }), decode({ ap: true, lowq: true })] });
    expect(checkHeard(sent, NOW_S)).toEqual({ ok: true, record: sent });
  });

  // Decision 202: a transmitting slot may carry what was sent, its audio offset and its power.
  const sent = { t: NOW_S - 15, tx: true, msg: "Q2DX Q0TEST -03", df: 1500, powerW: 50, powerSrc: "radio" };
  it("a transmitting slot with its message, offset and power, kept as sent", () => {
    expect(checkHeard(slots(sent), NOW_S)).toEqual({ ok: true, record: slots(sent) });
  });

  it("each of them alone, typed power, and the edges of their ranges", () => {
    for (const extra of [{ msg: "CQ Q0TEST EN52" }, { df: 0 }, { df: 6000 }, { msg: "x".repeat(40) }, { powerW: 100, powerSrc: "typed" }, { powerW: 0.01, powerSrc: "radio" }, { powerW: 2000, powerSrc: "typed" }]) {
      const s = { t: NOW_S - 15, tx: true, ...extra };
      expect(checkHeard(slots(s), NOW_S), JSON.stringify(extra)).toEqual({ ok: true, record: slots(s) });
    }
  });

  it("a transmitting slot is stored in one key order, whatever order it was sent in", () => {
    const got = checkHeard(slots({ powerSrc: "radio", powerW: 50, df: 1500, msg: "Q2DX Q0TEST -03", tx: true, t: NOW_S - 15 }), NOW_S);
    expect(got.ok && JSON.stringify(got.record.slots[0])).toBe(JSON.stringify(sent));
  });

  it("a slot with only tx: true is accepted and stored exactly as before", () => {
    const got = checkHeard(slots({ t: NOW_S - 15, tx: true }), NOW_S);
    expect(got.ok && JSON.stringify(got.record.slots)).toBe(`[{"t":${NOW_S - 15},"tx":true}]`);
  });

  it("free text and a message with an AP mark, as printed", () => {
    expect(why(checkHeard(slots({ t: NOW_S - 15, dec: [decode({ msg: "TNX 73 GL" }), decode({ msg: "Q0TEST Q0ABC -12  a1" })] }), NOW_S))).toBe("accepted");
  });
});

describe("checkHeard: each malformed field is refused with a clear reason", () => {
  const cases: [string, unknown, RegExp][] = [
    ["not an object", [batch()], /^not an object$/],
    ["null", null, /^not an object$/],
    ["v of 2", batch({ v: 2 }), /^v: must be one of 1$/],
    ["kind outcome", batch({ kind: "call" }), /^kind: must be one of heard$/],
    ["a lower-case callsign", batch({ call: "q0test" }), /^call: must be an amateur callsign/],
    ["an 11-metre group number", batch({ call: "14QQ999" }), /^call: must be an amateur callsign/],
    ["callsign left out", batch({ call: undefined }), /^call: /],
    ["a six-character locator", batch({ me: "EN52wa" }), /^me: must be a four-character locator$/],
    ["no locator", batch({ me: null }), /^me: must be a four-character locator$/],
    ["a locator out of range", batch({ me: "ZZ52" }), /^me: /],
    ["an empty app", batch({ app: "" }), /^app: must be 1 to 40 printable characters$/],
    ["an app of 41 characters", batch({ app: "x".repeat(41) }), /^app: /],
    ["another decoding program", batch({ src: "fldigi" }), /^src: must be WSJT-X, JTDX or Nexus, with its version after a space if known$/],
    ["Nexus in lower case", batch({ src: "nexus" }), /^src: must be WSJT-X, JTDX or Nexus, with its version after a space if known$/],
    ["Nexus with a trailing space", batch({ src: "Nexus " }), /^src: must be WSJT-X, JTDX or Nexus, with its version after a space if known$/],
    ["Nexus run into another word", batch({ src: "NexusX" }), /^src: must be WSJT-X, JTDX or Nexus, with its version after a space if known$/],
    ["a program name in lower case", batch({ src: "wsjt-x" }), /^src: /],
    ["a band not on the list", batch({ band: "11m", dial: 27_255_000 }), /^band: must be one of 160m, /],
    ["the dial outside the band", batch({ dial: 7_074_000 }), /^dial: 7074000 Hz is not in 20m$/],
    ["a dial not in whole Hz", batch({ dial: 14_074_000.5 }), /^dial: must be a whole number/],
    ["WSPR", batch({ mode: "WSPR" }), /^mode: must be one of FT8, FT4$/],
    ["JT65", batch({ mode: "JT65" }), /^mode: must be one of FT8, FT4$/],
    ["mode in lower case", batch({ mode: "ft8" }), /^mode: must be one of FT8, FT4$/],
    ["a noise floor (not sent)", batch({ nf: -110 }), /^nf: not a known field$/],
    ["the history mark (its own route, later)", batch({ hist: true }), /^hist: not a known field$/],
    ["the history count of decodes left out (history only, decision 212)", batch({ left: 3 }), /^left: not a known field$/],
    ["slots not a list", batch({ slots: {} }), /^slots: must be a list of 1 to \d+ slots$/],
    ["no slots", batch({ slots: [] }), /^slots: must be a list of 1 to \d+ slots$/],
    ["too many slots", slots(...Array.from({ length: HEARD_MAX_SLOTS + 1 }, (_, i) => ({ t: NOW_S - 15 * i, dec: [] }))), /^slots: must be a list of 1 to \d+ slots$/],
    ["a slot that is not an object", slots(7), /^slots\[0\]: not an object$/],
    // Decision 202: what a transmitting slot may carry, and nowhere else.
    ["a transmitted message that is empty", slots({ t: NOW_S - 15, tx: true, msg: "" }), /^slots\[0\]\.msg: must be 1 to 40 printable characters$/],
    ["a transmitted message of 41 characters", slots({ t: NOW_S - 15, tx: true, msg: "x".repeat(41) }), /^slots\[0\]\.msg: must be 1 to 40 printable characters$/],
    ["a transmitted message with a tab", slots({ t: NOW_S - 15, tx: true, msg: "CQ\tQ0TEST" }), /^slots\[0\]\.msg: must be 1 to 40 printable characters$/],
    ["a transmitted message with a non-ASCII character", slots({ t: NOW_S - 15, tx: true, msg: "CQ Q0TEST EN52é" }), /^slots\[0\]\.msg: must be 1 to 40 printable characters$/],
    ["a transmitted message as a number", slots({ t: NOW_S - 15, tx: true, msg: 73 }), /^slots\[0\]\.msg: must be 1 to 40 printable characters$/],
    ["a transmitted message as null", slots({ t: NOW_S - 15, tx: true, msg: null }), /^slots\[0\]\.msg: must be 1 to 40 printable characters$/],
    ["a transmit offset below 0", slots({ t: NOW_S - 15, tx: true, df: -1 }), /^slots\[0\]\.df: must be a whole number from 0 to 6000$/],
    ["a transmit offset over 6000", slots({ t: NOW_S - 15, tx: true, df: 6001 }), /^slots\[0\]\.df: must be a whole number from 0 to 6000$/],
    ["a transmit offset not whole", slots({ t: NOW_S - 15, tx: true, df: 1500.5 }), /^slots\[0\]\.df: must be a whole number from 0 to 6000$/],
    ["a transmit offset as text", slots({ t: NOW_S - 15, tx: true, df: "1500" }), /^slots\[0\]\.df: must be a whole number from 0 to 6000$/],
    ["a transmit offset as null", slots({ t: NOW_S - 15, tx: true, df: null }), /^slots\[0\]\.df: must be a whole number from 0 to 6000$/],
    ["no power", slots({ t: NOW_S - 15, tx: true, powerW: 0, powerSrc: "radio" }), /^slots\[0\]\.powerW: must be a number from 0.01 to 2000$/],
    ["power over 2000 W", slots({ t: NOW_S - 15, tx: true, powerW: 2001, powerSrc: "radio" }), /^slots\[0\]\.powerW: must be a number from 0.01 to 2000$/],
    ["power as text", slots({ t: NOW_S - 15, tx: true, powerW: "50", powerSrc: "typed" }), /^slots\[0\]\.powerW: must be a number from 0.01 to 2000$/],
    ["power as null", slots({ t: NOW_S - 15, tx: true, powerW: null, powerSrc: "typed" }), /^slots\[0\]\.powerW: must be a number from 0.01 to 2000$/],
    ["a power source not listed", slots({ t: NOW_S - 15, tx: true, powerW: 50, powerSrc: "cat" }), /^slots\[0\]\.powerSrc: must be one of radio, typed$/],
    ["a power source in capitals", slots({ t: NOW_S - 15, tx: true, powerW: 50, powerSrc: "Radio" }), /^slots\[0\]\.powerSrc: must be one of radio, typed$/],
    ["a power source as null", slots({ t: NOW_S - 15, tx: true, powerW: 50, powerSrc: null }), /^slots\[0\]\.powerSrc: must be one of radio, typed$/],
    ["power without its source", slots({ t: NOW_S - 15, tx: true, powerW: 50 }), /^slots\[0\]: powerW and powerSrc go together$/],
    ["a power source without power", slots({ t: NOW_S - 15, tx: true, powerSrc: "typed" }), /^slots\[0\]: powerW and powerSrc go together$/],
    ["a transmitted message on a decoding slot", slots({ t: NOW_S - 15, dec: [], msg: "CQ Q0TEST EN52" }), /^slots\[0\]: msg, df, powerW and powerSrc only on a slot with tx: true$/],
    ["a transmit offset on a slot with decodes", slots({ t: NOW_S - 15, dec: [decode()], df: 1500 }), /^slots\[0\]: msg, df, powerW and powerSrc only on a slot with tx: true$/],
    ["power on an inferred slot", slots({ t: NOW_S - 15, dec: [], inf: true, powerW: 50, powerSrc: "typed" }), /^slots\[0\]: msg, df, powerW and powerSrc only on a slot with tx: true$/],
    ["power on a decode", slots({ t: NOW_S - 15, dec: [decode({ powerW: 50 })] }), /^slots\[0\]\.dec\[0\]\.powerW: not a known field$/],
    ["a power source on a decode", slots({ t: NOW_S - 15, dec: [decode({ powerSrc: "radio" })] }), /^slots\[0\]\.dec\[0\]\.powerSrc: not a known field$/],
    ["tx as false", slots({ t: NOW_S - 15, tx: false, dec: [] }), /^slots\[0\]\.tx: must be true or left out$/],
    ["tx as text", slots({ t: NOW_S - 15, tx: "yes" }), /^slots\[0\]\.tx: must be true or left out$/],
    ["decodes in a transmitting slot", slots({ t: NOW_S - 15, tx: true, dec: [decode()] }), /^slots\[0\]: a slot with tx: true carries no dec$/],
    ["a slot with neither", slots({ t: NOW_S - 15 }), /^slots\[0\]: needs dec \(a list, empty when nothing was decoded\) or tx: true$/],
    ["dec not a list", slots({ t: NOW_S - 15, dec: "CQ" }), /^slots\[0\]\.dec: must be a list of at most 150 decodes$/],
    ["too many decodes", slots({ t: NOW_S - 15, dec: Array.from({ length: HEARD_MAX_DECODES + 1 }, () => decode()) }), /^slots\[0\]\.dec: must be a list of at most 150 decodes$/],
    ["a slot off the FT8 grid", slots({ t: NOW_S - 52.5, dec: [] }), /^slots\[0\]\.t: must start an FT8 slot \(a multiple of 15 s\)$/],
    ["a slot off the FT4 grid", batch({ mode: "FT4", slots: [{ t: NOW_S - 50, dec: [] }] }), /^slots\[0\]\.t: must start an FT4 slot \(a multiple of 7\.5 s\)$/],
    ["a slot time as text", slots({ t: String(NOW_S), dec: [] }), /^slots\[0\]\.t: must be a number$/],
    ["a slot over seven days old", slots({ t: NOW_S - 7 * 86400 - 15, dec: [] }), /^slots\[0\]\.t: more than seven days old$/],
    ["a slot in the future", slots({ t: NOW_S + 615, dec: [] }), /^slots\[0\]\.t: in the future$/],
    ["the same slot twice", slots({ t: NOW_S - 15, dec: [] }, { t: NOW_S - 15, tx: true }), /^slots\[1\]\.t: the same slot twice$/],
    ["a decode that is not an object", slots({ t: NOW_S - 15, dec: ["CQ"] }), /^slots\[0\]\.dec\[0\]: not an object$/],
    ["an unknown decode field", slots({ t: NOW_S - 15, dec: [decode({ freq: 14_075_234 })] }), /^slots\[0\]\.dec\[0\]\.freq: not a known field$/],
    ["df below 0", slots({ t: NOW_S - 15, dec: [decode(), decode({ df: -1 })] }), /^slots\[0\]\.dec\[1\]\.df: must be a whole number from 0 to 6000$/],
    ["df over 6000", slots({ t: NOW_S - 15, dec: [decode({ df: 6001 })] }), /^slots\[0\]\.dec\[0\]\.df: /],
    ["df not whole", slots({ t: NOW_S - 15, dec: [decode({ df: 1234.5 })] }), /^slots\[0\]\.dec\[0\]\.df: /],
    ["snr below -40", slots({ t: NOW_S - 15, dec: [decode({ snr: -41 })] }), /^slots\[0\]\.dec\[0\]\.snr: must be a whole number from -40 to 60$/],
    ["snr over 60", slots({ t: NOW_S - 15, dec: [decode({ snr: 61 })] }), /^slots\[0\]\.dec\[0\]\.snr: /],
    ["snr not whole", slots({ t: NOW_S - 15, dec: [decode({ snr: -12.5 })] }), /^slots\[0\]\.dec\[0\]\.snr: /],
    ["dt below -5", slots({ t: NOW_S - 15, dec: [decode({ dt: -5.1 })] }), /^slots\[0\]\.dec\[0\]\.dt: must be a number from -5 to 5$/],
    ["dt over 5", slots({ t: NOW_S - 15, dec: [decode({ dt: 5.1 })] }), /^slots\[0\]\.dec\[0\]\.dt: /],
    ["no message", slots({ t: NOW_S - 15, dec: [decode({ msg: undefined })] }), /^slots\[0\]\.dec\[0\]\.msg: must be 1 to 40 printable characters$/],
    ["an empty message", slots({ t: NOW_S - 15, dec: [decode({ msg: "" })] }), /^slots\[0\]\.dec\[0\]\.msg: /],
    ["a message of 41 characters", slots({ t: NOW_S - 15, dec: [decode({ msg: "x".repeat(41) })] }), /^slots\[0\]\.dec\[0\]\.msg: /],
    ["a message with a control character", slots({ t: NOW_S - 15, dec: [decode({ msg: "CQ\tQ0ABC" })] }), /^slots\[0\]\.dec\[0\]\.msg: /],
    ["a message with a non-ASCII character", slots({ t: NOW_S - 15, dec: [decode({ msg: "CQ Q0ABC EN52é" })] }), /^slots\[0\]\.dec\[0\]\.msg: /],
    ["inf as false", slots({ t: NOW_S - 15, dec: [], inf: false }), /^slots\[0\]\.inf: must be true or left out$/],
    ["inf as null", slots({ t: NOW_S - 15, dec: [], inf: null }), /^slots\[0\]\.inf: must be true or left out$/],
    ["inf on a slot with decodes", slots({ t: NOW_S - 15, dec: [decode()], inf: true }), /^slots\[0\]: inf: true only on a slot with dec: \[\] and no tx$/],
    ["inf on a transmitting slot", slots({ t: NOW_S - 15, tx: true, inf: true }), /^slots\[0\]: inf: true only on a slot with dec: \[\] and no tx$/],
    ["ap as false", slots({ t: NOW_S - 15, dec: [decode({ ap: false })] }), /^slots\[0\]\.dec\[0\]\.ap: must be true or left out$/],
    ["ap as null", slots({ t: NOW_S - 15, dec: [decode({ ap: null })] }), /^slots\[0\]\.dec\[0\]\.ap: must be true or left out$/],
    ["lowq as text", slots({ t: NOW_S - 15, dec: [decode({ lowq: "?" })] }), /^slots\[0\]\.dec\[0\]\.lowq: must be true or left out$/],
    ["lowq as 1", slots({ t: NOW_S - 15, dec: [decode({ lowq: 1 })] }), /^slots\[0\]\.dec\[0\]\.lowq: must be true or left out$/],
  ];
  it.each(cases)("%s", (_, json, reason) => {
    expect(why(checkHeard(json, NOW_S))).toMatch(reason);
  });
});

/** Storage that holds nothing and never reaches a limit. */
const rows: IntakeRows = {
  insertOutcome: () => true, putStation: () => {}, count: () => 0, bump: () => {}, dropCountsBefore: () => {}, dropSaltsBefore: () => {},
  outcomesAfter: () => [], stations: () => [], insertScore: () => {}, scoresAfter: () => [], dropScoresBefore: () => {},
};

describe("POST /v0/check takes heard batches", () => {
  const intake = () => new Intake({ now: () => NOW_S * 1000, rows });

  it("a valid batch is accepted, a bad one refused with its reason, beside an outcome record", () => {
    const record = { v: 1, kind: "call", call: "Q0TEST", app: "x/1", t: NOW_S - 700, band: "20m", mode: "FT8", me: "EN52", dx: "Q1DX", snr: -10, snrAge: 30, ntx: 3, init: "me", p: null, shown: null, ok: false, logged: false };
    expect(intake().checkOutcomes([batch(), batch({ mode: "WSPR" }), record], "m")).toEqual({ accepted: 2, refused: [{ i: 1, why: "mode: must be one of FT8, FT4" }] });
  });

  it("POST /v0/outcome stores no heard batch, and says where it goes", () => {
    const got = intake().addOutcomes([batch()], "m");
    expect(got).toEqual({ accepted: 0, refused: [{ i: 0, why: "kind: heard batches go to POST /v0/heard" }] });
  });
});
