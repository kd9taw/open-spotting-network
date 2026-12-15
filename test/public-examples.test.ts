// Keeps the public examples (examples/v0) and schemas (schema/v0) true: each example request
// goes through the server's own validation, and the schemas must give the same accept or
// refuse answer as that validation on a table of altered records.
import { describe, expect, it } from "vitest";
import { Intake, checkOutcome, checkScore, checkStation, type IntakeRows } from "../src/intake";
import outcomeRequest from "../examples/v0/outcome-request.json";
import outcomeReply from "../examples/v0/outcome-reply.json";
import refusedRequest from "../examples/v0/outcome-refused-request.json";
import refusedReply from "../examples/v0/outcome-refused-reply.json";
import stationRequest from "../examples/v0/station-request.json";
import scoreRequest from "../examples/v0/score-request.json";
import scoreRequestSnr from "../examples/v0/score-request-snr.json";
import scoreReply from "../examples/v0/score-reply.json";
import statsReply from "../examples/v0/stats-reply.json";
import outcomeRequestSchema from "../schema/v0/outcome-request.schema.json";
import outcomeReplySchema from "../schema/v0/outcome-reply.schema.json";
import stationRequestSchema from "../schema/v0/station-request.schema.json";
import scoreRequestSchema from "../schema/v0/score-request.schema.json";
import scoreReplySchema from "../schema/v0/score-reply.schema.json";
import statsReplySchema from "../schema/v0/stats-reply.schema.json";
import { valid } from "./json-schema";

/** The examples' clock: every `t` in them is within the seven days before this. */
const NOW_S = 1_796_346_000;

/** Storage that holds nothing and never reaches a limit. */
const rows: IntakeRows = {
  insertOutcome: () => true,
  putStation: () => {},
  count: () => 0,
  bump: () => {},
  dropCountsBefore: () => {},
  dropSaltsBefore: () => {},
  outcomesAfter: () => [],
  stations: () => [],
  insertScore: () => {},
  scoresAfter: () => [],
  dropScoresBefore: () => {},
};
const intake = () => new Intake({ now: () => NOW_S * 1000, rows });

describe("the public examples", () => {
  it("outcome-request is accepted in full, as outcome-reply says", () => {
    expect(intake().addOutcomes(outcomeRequest.records, "m")).toEqual(outcomeReply);
  });

  it("outcome-refused-request gets exactly outcome-refused-reply", () => {
    expect(intake().addOutcomes(refusedRequest.records, "m")).toEqual(refusedReply);
  });

  it("station-request is accepted", () => {
    expect(checkStation(stationRequest)).toEqual({ ok: true, record: stationRequest });
    expect(intake().setStation(stationRequest, "m")).toEqual({});
  });

  it("score-request gets exactly score-reply while the score is being learned", () => {
    expect(checkScore(scoreRequest)).toEqual({ ok: true, request: scoreRequest });
    expect(intake().score(scoreRequest, "m")).toEqual({ reply: scoreReply });
  });

  // Decision 117: the dB changes nothing in the reply.
  it("score-request-snr, with a dB for one station, gets exactly the same score-reply", () => {
    expect(checkScore(scoreRequestSnr)).toMatchObject({ ok: true, request: { targets: ["Q1DX", "Q2DX"], snr: [-12, null] } });
    expect(intake().score(scoreRequestSnr, "m")).toEqual({ reply: scoreReply });
  });

  it("each example is valid against its schema", () => {
    expect(valid(outcomeRequestSchema, outcomeRequest)).toBe(true);
    expect(valid(outcomeReplySchema, outcomeReply)).toBe(true);
    expect(valid(outcomeReplySchema, refusedReply)).toBe(true);
    expect(valid(outcomeReplySchema, { why: "body is not JSON" })).toBe(true);
    expect(valid(stationRequestSchema, stationRequest)).toBe(true);
    expect(valid(scoreRequestSchema, scoreRequest)).toBe(true);
    expect(valid(scoreRequestSchema, scoreRequestSnr)).toBe(true);
    expect(valid(scoreReplySchema, scoreReply)).toBe(true);
    expect(valid(statsReplySchema, statsReply)).toBe(true);
  });

  // A schema's $id is where it can be fetched: the public repository, which holds every one.
  it("each schema's $id is its own file in the public repository", () => {
    const schemas = { "outcome-request": outcomeRequestSchema, "outcome-reply": outcomeReplySchema, "station-request": stationRequestSchema, "score-request": scoreRequestSchema, "score-reply": scoreReplySchema, "stats-reply": statsReplySchema };
    for (const [name, s] of Object.entries(schemas)) {
      expect((s as { $id: string }).$id).toBe(`https://raw.githubusercontent.com/kd9taw/open-spotting-network/main/schema/v0/${name}.schema.json`);
    }
  });

  // test/stats.test.ts checks that the server's real reply has exactly this example's keys.
  it("stats-reply: the schema takes null sections and refuses anything that could name someone", () => {
    const ok = (over: Record<string, unknown>) => valid(statsReplySchema, { ...statsReply, ...over });
    const records = statsReply.records as Record<string, unknown>;
    const feed = statsReply.feed as Record<string, unknown>;
    expect(ok({ feed: null, records: null, gate: null })).toBe(true);
    expect(ok({ records: { ...records, byBand: [{ band: "Q9ZZQ", calls: 5, contacts: 1 }] } })).toBe(false);
    expect(ok({ records: { ...records, calls_by: { Q9ZZQ: 3 } } })).toBe(false);
    const today = records.today as Record<string, unknown>;
    expect(ok({ records: { ...records, today: { ...today, calls: null, contacts: null } } })).toBe(true);
    expect(ok({ records: { ...records, today: { ...today, calls: 94 } } })).toBe(false);
    expect(ok({ records: { ...records, today: { ...today, call: "Q9ZZQ" } } })).toBe(false);
    expect(ok({ records: { ...records, today: { ...today, operators: 6 } } })).toBe(false);
    expect(ok({ records: { ...records, byDay: [{ day: "2026-12-04", calls: 5, contacts: 1, call: "Q9ZZQ" }] } })).toBe(false);
    expect(ok({ feed: { ...feed, bands: [{ band: "20m", reports: 1, senders: 1, receivers: 1, top: "QL9ZZZ" }] } })).toBe(false);
    expect(ok({ feed: { ...feed, perMinute: [{ minute: "2026-12-04T00:01:30Z", reports: 1 }] } })).toBe(false);
    expect(ok({ score: { state: "testing", bandsScored: [], modesScored: ["CW"] } })).toBe(false);
  });

  // The shared library writes p and shown together: both null with no score, both set with one.
  it("every example record has p and shown both null or both set, as a real client sends", () => {
    const records = [...outcomeRequest.records, ...refusedRequest.records] as Record<string, unknown>[];
    for (const r of records) expect([r.p === null, r.shown === null], JSON.stringify(r)).toEqual([r.p === null, r.p === null]);
  });

  it("the refused example's records get the same answers from the schema", () => {
    const one = (r: unknown) => valid(outcomeRequestSchema, { records: [r] });
    expect(refusedRequest.records.map(one)).toEqual([true, false, false]);
    expect(valid(outcomeRequestSchema, refusedRequest)).toBe(false);
  });
});

describe("the schemas agree with the server's validation", () => {
  const [call] = outcomeRequest.records as [Record<string, unknown>];
  // Withdrawn, and in no example; the server still answers one, so the schema still takes it.
  const qsy: Record<string, unknown> = {
    v: 1, kind: "qsy", call: "Q0TEST", app: "example-logger/1.0", t: call.t, band: "17m", mode: "FT8", me: "EN52", dx: "Q2DX",
    surface: "spots", rule: "nearRx", p: null, shown: null, ok: false, logged: false, decoded: true,
  };
  const station = stationRequest as Record<string, unknown>;
  const score = scoreRequest as Record<string, unknown>;
  const drop = (o: Record<string, unknown>, key: string) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));
  const antenna = (extra: Record<string, unknown>) => ({ ...station, antenna: { ...(station.antenna as object), ...extra } });

  const records: [string, unknown][] = [
    ["a call record as given", call],
    ["a qsy record as given", qsy],
    ["a band over 8 characters", { ...call, band: "160 metres" }],
    ["an empty band", { ...call, band: "" }],
    ["a band with a non-ASCII character", { ...call, band: "20m°" }],
    ["a lower-case callsign", { ...call, call: "q0test" }],
    ["a callsign with no digit", { ...call, dx: "QQDX" }],
    ["a callsign over 11 characters", { ...call, dx: "Q1DX/ABCDEFG" }],
    ["a portable callsign", { ...call, dx: "Q1DX/P" }],
    ["an operator's call of digits, letters, digits", { ...call, call: "14QQ999" }],
    ["an operator's call with six digits in a row", { ...call, call: "Q999999QQ" }],
    ["an operator's call with a prefix", { ...call, call: "VE3/Q0TEST" }],
    ["a station called of digits, letters, digits", { ...call, dx: "14QQ999" }],
    ["a qsy record's operator call of digits, letters, digits", { ...qsy, call: "14QQ999" }],
    ["an unknown key", { ...call, power: 100 }],
    ["a call-only key on a qsy record", { ...qsy, snr: -10 }],
    ["snr below -40", { ...call, snr: -41 }],
    ["snr above 60", { ...call, snr: 61 }],
    ["snr not whole", { ...call, snr: -3.5 }],
    ["snr null", { ...call, snr: null, snrAge: null }],
    ["snr left out", drop(drop(call, "snr"), "snrAge")],
    ["snrAge over 600", { ...call, snrAge: 601 }],
    ["ntx left out", drop(call, "ntx")],
    ["ntx of 1", { ...call, ntx: 1 }],
    ["decoded left out of a qsy record", drop(qsy, "decoded")],
    ["mode CW", { ...call, mode: "CW" }],
    ["mode in lower case", { ...call, mode: "ft8" }],
    ["kind spot", { ...call, kind: "spot" }],
    ["kind left out", drop(call, "kind")],
    ["v of 2", { ...call, v: 2 }],
    ["init other", { ...call, init: "them" }],
    ["logged without a contact", { ...call, ok: false, logged: true }],
    ["a contact not logged", { ...call, ok: true, logged: false }],
    ["ok null", { ...call, ok: null }],
    ["a six-character me", { ...call, me: "EN52wa" }],
    ["me in lower case", { ...call, me: "en52" }],
    ["p above 1", { ...call, p: 1.5 }],
    ["p of 0", { ...call, p: 0 }],
    ["shown as text", { ...call, shown: "no" }],
    ["app empty", { ...call, app: "" }],
    ["app of 41 characters", { ...call, app: "x".repeat(41) }],
    ["t not whole", { ...call, t: NOW_S - 600.5 }],
    ["surface over 24 characters", { ...qsy, surface: "s".repeat(25) }],
    ["a list, not a record", [call]],
    ["null", null],
  ];
  it.each(records)("outcome record: %s", (_, record) => {
    const server = checkOutcome(record, NOW_S).ok;
    expect(valid(outcomeRequestSchema, { records: [record] })).toBe(server);
  });

  const stations: [string, unknown][] = [
    ["as given", station],
    ["call only", { v: 1, call: "Q0TEST" }],
    ["everything null", { v: 1, call: "Q0TEST", powerW: null, antenna: null, grid: null }],
    ["call left out", drop(station, "call")],
    ["a lower-case call", { ...station, call: "q0test" }],
    ["a call of digits, letters, digits", { ...station, call: "14QQ999" }],
    ["a call with six digits in a row", { ...station, call: "Q999999QQ" }],
    ["a call with five digits in a row", { ...station, call: "Q00000X" }],
    ["a portable call", { ...station, call: "Q0TEST/P" }],
    ["powerW of 0", { ...station, powerW: 0 }],
    ["powerW over 2000", { ...station, powerW: 2001 }],
    ["an unknown key", { ...station, height: 10 }],
    ["an antenna kind not on the list", antenna({ kind: "beam" })],
    ["an unknown antenna key", antenna({ colour: "grey" })],
    ["an antenna with no note", { ...station, antenna: { kind: "dipole" } }],
    ["an empty note", antenna({ note: "" })],
    ["a note with accents", antenna({ note: "Kabelführung über das Dach" })],
    ["a note with a control character", antenna({ note: "line\none" })],
    ["a note of 81 characters", antenna({ note: "n".repeat(81) })],
    ["a note of 80 emoji", antenna({ note: "\u{1F4E1}".repeat(80) })],
    ["a note of 81 emoji", antenna({ note: "\u{1F4E1}".repeat(81) })],
    ["a note of 80 accented letters", antenna({ note: "é".repeat(80) })],
    ["app null", { ...station, app: null }],
    ["antenna direction null", antenna({ direction: null })],
    ["antenna direction other", antenna({ direction: "up" })],
    ["radials not whole", antenna({ radials: 3.5 })],
    ["heightM over 300", antenna({ heightM: 301 })],
    ["a six-character grid in lower case", { ...station, grid: "en52wa" }],
    ["an eight-character grid", { ...station, grid: "EN52wa12" }],
  ];
  it.each(stations)("station: %s", (_, body) => {
    expect(valid(stationRequestSchema, body)).toBe(checkStation(body).ok);
  });

  // The server counts a note's length in characters, as JSON Schema does.
  it("station: a note is counted in characters, an emoji as one", () => {
    expect(checkStation(antenna({ note: "\u{1F4E1}".repeat(80) })).ok).toBe(true);
    expect(checkStation(antenna({ note: "\u{1F4E1}".repeat(81) })).ok).toBe(false);
  });

  const scores: [string, unknown][] = [
    ["as given", score],
    ["no targets", { ...score, targets: [] }],
    ["a lower-case target", { ...score, targets: ["q1dx"] }],
    ["a call of digits, letters, digits", { ...score, call: "14QQ999" }],
    ["a call that ends in a digit", { ...score, call: "Q0TEST1" }],
    ["a target of digits, letters, digits", { ...score, targets: ["14QQ999", { call: "Q999999QQ", snr: -3 }] }],
    ["101 targets", { ...score, targets: Array.from({ length: 101 }, (_, i) => `Q${i % 10}DX${i}`) }],
    ["targets not a list", { ...score, targets: "Q1DX" }],
    ["targets with a dB", { ...score, targets: [{ call: "Q1DX", snr: -12 }, "Q2DX"] }],
    ["a target with a null dB", { ...score, targets: [{ call: "Q1DX", snr: null }] }],
    ["a target object with no dB", { ...score, targets: [{ call: "Q1DX" }] }],
    ["a target with a dB of -40 and 60", { ...score, targets: [{ call: "Q1DX", snr: -40 }, { call: "Q2DX", snr: 60 }] }],
    ["a target dB below -40", { ...score, targets: [{ call: "Q1DX", snr: -41 }] }],
    ["a target dB above 60", { ...score, targets: [{ call: "Q1DX", snr: 61 }] }],
    ["a target dB not whole", { ...score, targets: [{ call: "Q1DX", snr: -12.5 }] }],
    ["a target dB as text", { ...score, targets: [{ call: "Q1DX", snr: "-12" }] }],
    ["a target object with another key", { ...score, targets: [{ call: "Q1DX", snr: -12, age: 30 }] }],
    ["a target object with no call", { ...score, targets: [{ snr: -12 }] }],
    ["a target object with a lower-case call", { ...score, targets: [{ call: "q1dx", snr: -12 }] }],
    ["a null target", { ...score, targets: [null] }],
    ["keep left out", drop(score, "keep")],
    ["keep as text", { ...score, keep: "yes" }],
    ["grid left out", drop(score, "grid")],
    ["grid null", { ...score, grid: null }],
    ["a six-character grid", { ...score, grid: "en52wa" }],
    ["band left out", drop(score, "band")],
    ["mode FT2", { ...score, mode: "FT2" }],
    ["an unknown key", { ...score, dial: 14074000 }],
    ["app null", { ...score, app: null }],
    ["app of 40 characters", { ...score, app: "x".repeat(40) }],
  ];
  it.each(scores)("score request: %s", (_, body) => {
    expect(valid(scoreRequestSchema, body)).toBe(checkScore(body).ok);
  });

  // Decision 121. The operator's own callsign is judged by its base, the longest part between
  // slashes shaped as an amateur callsign (the later, on a tie), so some part must be so
  // shaped. Letters, digits and slashes each act alike in the rule, so
  // every string of A, 1 and / up to 11 characters covers every case it has.
  it("the operator's callsign: the schemas agree with the server on every string of A, 1 and / up to 11 characters", () => {
    const own = (s: unknown) => ((s as { properties: { call: { pattern: string } } }).properties.call.pattern);
    const pattern = own(stationRequestSchema);
    expect(own(scoreRequestSchema)).toBe(pattern);
    expect(outcomeRequestSchema.$defs.ownCallsign.pattern).toBe(pattern);
    const differ: string[] = [];
    const walk = (s: string) => {
      if (valid(stationRequestSchema, { v: 1, call: s }) !== checkStation({ v: 1, call: s }).ok) differ.push(s);
      if (s.length < 11) for (const c of ["A", "1", "/"]) walk(s + c);
    };
    walk("");
    expect(differ).toEqual([]);
  });
});
