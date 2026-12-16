// Keeps the heard example and schemas (examples/v0/heard-*.json, schema/v0/heard-*.schema.json)
// true: the example goes through the server's own checks, and the schema gives the same
// accept or refuse answer as those checks on a table of altered batches.
import { describe, expect, it } from "vitest";
import { checkHeard } from "../src/heard";
import heardRequest from "../examples/v0/heard-request.json";
import heardReply from "../examples/v0/heard-reply.json";
import heardRequestSchema from "../schema/v0/heard-request.schema.json";
import heardReplySchema from "../schema/v0/heard-reply.schema.json";
import { valid } from "./json-schema";

/** The examples' clock, as in test/public-examples.test.ts. */
const NOW_S = 1_796_346_000;

describe("the heard example", () => {
  it("every batch in heard-request is accepted as it is", () => {
    for (const b of heardRequest.batches) expect(checkHeard(b, NOW_S)).toEqual({ ok: true, record: b });
  });

  it("the example request and reply are valid against their schemas, and so is a reply with only a why", () => {
    expect(valid(heardRequestSchema, heardRequest)).toBe(true);
    expect(valid(heardReplySchema, heardReply)).toBe(true);
    expect(valid(heardReplySchema, { accepted: 0, refused: [{ i: 0, why: "mode: must be one of FT8, FT4" }] })).toBe(true);
    expect(valid(heardReplySchema, { why: "heard: not being collected now" })).toBe(true);
  });

  it("each schema's $id is its own file in the public repository", () => {
    for (const [name, s] of Object.entries({ "heard-request": heardRequestSchema, "heard-reply": heardReplySchema })) {
      expect(s.$id).toBe(`https://raw.githubusercontent.com/kd9taw/open-spotting-network/main/schema/v0/${name}.schema.json`);
    }
  });
});

describe("the heard schema agrees with the server's checks", () => {
  const b = heardRequest.batches[0] as Record<string, unknown>;
  const [rx, tx] = b.slots as [Record<string, unknown>, Record<string, unknown>];
  const d = (rx.dec as Record<string, unknown>[])[0]!;
  const withSlot = (slot: unknown) => ({ ...b, slots: [slot] });
  const withDecode = (extra: Record<string, unknown>) => withSlot({ ...rx, dec: [{ ...d, ...extra }] });
  const drop = (o: Record<string, unknown>, key: string) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));

  const cases: [string, unknown][] = [
    ["as given", b],
    ["FT4 on the half slot", { ...b, mode: "FT4", slots: [{ ...rx, t: (rx.t as number) + 7.5 }] }],
    ["FT8 on the half slot", withSlot({ ...rx, t: (rx.t as number) + 7.5 })],
    ["FT4 off the grid", { ...b, mode: "FT4", slots: [{ ...rx, t: (rx.t as number) + 5 }] }],
    ["JTDX without a version", { ...b, src: "JTDX" }],
    ["Nexus without a version", { ...b, src: "Nexus" }],
    ["Nexus with its version", { ...b, src: "Nexus 1.27.0-beta.1" }],
    ["Nexus in lower case", { ...b, src: "nexus" }],
    ["Nexus with a trailing space", { ...b, src: "Nexus " }],
    ["Nexus run into another word", { ...b, src: "NexusX" }],
    ["another program", { ...b, src: "MSHV" }],
    ["a lower-case locator", { ...b, me: "en52" }],
    ["a six-character locator", { ...b, me: "EN52wa" }],
    ["a lower-case callsign", { ...b, call: "q0test" }],
    ["an 11-metre group number", { ...b, call: "14QQ999" }],
    ["a prefixed callsign", { ...b, call: "VE3/Q0TEST" }],
    ["WSPR", { ...b, mode: "WSPR" }],
    ["a band not listed", { ...b, band: "11m", dial: 27_255_000 }],
    ["the dial outside the band", { ...b, dial: 7_074_000 }],
    ["the dial at the band's top kHz", { ...b, dial: 14_350_999 }],
    ["the dial just past it", { ...b, dial: 14_351_000 }],
    ["the dial not whole", { ...b, dial: 14_074_000.5 }],
    ["an unknown key", { ...b, nf: -110 }],
    ["hist", { ...b, hist: true }],
    ["kind left out", drop(b, "kind")],
    ["no slots", { ...b, slots: [] }],
    ["41 slots", { ...b, slots: Array.from({ length: 41 }, (_, i) => ({ t: (rx.t as number) - 15 * i, dec: [] })) }],
    ["a transmitting slot", withSlot(tx)],
    ["tx false", withSlot({ t: rx.t, tx: false })],
    ["tx with decodes", withSlot({ ...rx, tx: true })],
    ["tx with dec null", withSlot({ ...tx, dec: null })],
    ["dec with tx null", withSlot({ ...rx, tx: null })],
    ["neither dec nor tx", withSlot({ t: rx.t })],
    ["a transmitting slot with only tx", withSlot({ t: rx.t, tx: true })],
    ["the text of a transmission", withSlot({ t: rx.t, tx: true, msg: "CQ Q0TEST EN52" })],
    ["a transmitted message of 41", withSlot({ t: rx.t, tx: true, msg: "x".repeat(41) })],
    ["a transmitted message with a tab", withSlot({ t: rx.t, tx: true, msg: "CQ\tQ0TEST" })],
    ["a transmitted message null", withSlot({ t: rx.t, tx: true, msg: null })],
    ["a transmit offset", withSlot({ t: rx.t, tx: true, df: 6000 })],
    ["a transmit offset of 6001", withSlot({ t: rx.t, tx: true, df: 6001 })],
    ["a transmit offset not whole", withSlot({ t: rx.t, tx: true, df: 12.5 })],
    ["power read from the radio", withSlot({ t: rx.t, tx: true, powerW: 0.01, powerSrc: "radio" })],
    ["power typed", withSlot({ t: rx.t, tx: true, powerW: 2000, powerSrc: "typed" })],
    ["power of 0", withSlot({ t: rx.t, tx: true, powerW: 0, powerSrc: "typed" })],
    ["power of 2001", withSlot({ t: rx.t, tx: true, powerW: 2001, powerSrc: "typed" })],
    ["power null", withSlot({ t: rx.t, tx: true, powerW: null, powerSrc: "typed" })],
    ["a power source not listed", withSlot({ t: rx.t, tx: true, powerW: 50, powerSrc: "cat" })],
    ["power without its source", withSlot({ t: rx.t, tx: true, powerW: 50 })],
    ["a power source without power", withSlot({ t: rx.t, tx: true, powerSrc: "radio" })],
    ["a transmitted message on a decoding slot", withSlot({ t: rx.t, dec: [], msg: "CQ Q0TEST EN52" })],
    ["a transmit offset on a slot with decodes", withSlot({ ...rx, df: 1500 })],
    ["power on an inferred slot", withSlot({ t: rx.t, dec: [], inf: true, powerW: 50, powerSrc: "typed" })],
    ["power on a decode", withDecode({ powerW: 50 })],
    ["an empty dec", withSlot({ t: rx.t, dec: [] })],
    ["151 decodes", withSlot({ ...rx, dec: Array.from({ length: 151 }, () => d) })],
    ["a decode key unknown", withDecode({ freq: 1 })],
    ["df of 6001", withDecode({ df: 6001 })],
    ["df not whole", withDecode({ df: 12.5 })],
    ["snr of -41", withDecode({ snr: -41 })],
    ["snr not whole", withDecode({ snr: -1.5 })],
    ["dt of 5.1", withDecode({ dt: 5.1 })],
    ["dt of -5", withDecode({ dt: -5 })],
    ["a message of 40", withDecode({ msg: "x".repeat(40) })],
    ["a message of 41", withDecode({ msg: "x".repeat(41) })],
    ["an empty message", withDecode({ msg: "" })],
    ["a message with a tab", withDecode({ msg: "CQ\tQ1DX" })],
    ["msg left out", withSlot({ ...rx, dec: [drop(d, "msg")] })],
    ["an inferred empty slot", withSlot({ t: rx.t, dec: [], inf: true })],
    ["inf false", withSlot({ t: rx.t, dec: [], inf: false })],
    ["inf null", withSlot({ t: rx.t, dec: [], inf: null })],
    ["inf with decodes", withSlot({ ...rx, inf: true })],
    ["inf on a transmitting slot", withSlot({ ...tx, inf: true })],
    ["inf with tx and an empty dec", withSlot({ ...tx, dec: [], inf: true })],
    ["inf with tx null", withSlot({ t: rx.t, dec: [], tx: null, inf: true })],
    ["ap and lowq", withDecode({ ap: true, lowq: true })],
    ["ap false", withDecode({ ap: false })],
    ["lowq null", withDecode({ lowq: null })],
    ["a list, not a batch", [b]],
    ["null", null],
  ];
  it.each(cases)("batch: %s", (_, batch) => {
    expect(valid(heardRequestSchema, { batches: [batch] })).toBe(checkHeard(batch, NOW_S).ok);
  });
});
