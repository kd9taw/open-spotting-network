// S3 of the heard design (tasks/heard-design.md, sections 2 and 6): the offline
// feed-confirmation tool. Promises:
//  2. a receiver whose decodes match the feed's spots under its callsign is confirmed; one
//     whose decodes contradict the feed is refused; one whose decodes are only missing from
//     the feed, or too little overlap, stays undecided;
//  3. no receiver is confirmed from its own data alone;
//  4. the output lists confirmed, undecided and refused receivers with counts.
// Heard lines are in the shape src/heard-object.ts stores; spots in the capture's shape.
// Made-up Q0 calls only.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { MIN_CONTRADICTED, MIN_MATCHED, MIN_SENDERS, confirm } from "./heard-confirm.mjs";

const T0 = 1_796_342_400; // a whole minute
const SENDERS = ["Q0SA", "Q0SB", "Q0SC", "Q0SD", "Q0SE", "Q0SF", "Q0SG", "Q0SH"];
const snrOf = (sender: string) => -20 + SENDERS.indexOf(sender);

type Opt = { call?: string; from?: string; band?: string; mode?: string; minutes?: number; start?: number; senders?: string[]; msg?: (s: string) => string };
/** One receiver's stored lines: one a minute, 4 FT8 slots each, every sender decoded every other slot. */
function heard({ call = "Q0RX", from = "m1", band = "20m", mode = "FT8", minutes = 30, start = T0, senders = SENDERS, msg = (s) => `CQ ${s} EN52` }: Opt = {}) {
  const lines = [];
  for (let m = 0; m < minutes; m++) {
    const slots = [0, 15, 30, 45].map((o) => {
      const t = start + m * 60 + o;
      // Even slots: the senders; odd slots: this station transmits or hears nothing.
      if (o % 30) return o === 15 ? { t, tx: true } : { t, dec: [] };
      return { t, dec: senders.map((s, i) => ({ df: 500 + 100 * i, snr: snrOf(s), dt: 0.2, msg: msg(s) })) };
    });
    lines.push({ at: (start + m * 60 + 60) * 1000, from, confirmed: false, v: 1, kind: "heard", call, me: "EN52", app: "OSN Companion 0.4.0", src: "WSJT-X", band, dial: 14_074_000, mode, slots });
  }
  return lines;
}

type SpotOpt = { receiver?: string; band?: string; minutes?: number; start?: number; senders?: string[]; snr?: (s: string) => number; shift?: number; noTx?: boolean };
let sq = 1;
/** What the feed would hold: each sender once every five minutes under the receiver, at a slot it was heard in. */
function spots({ receiver = "Q0RX", band = "20m", minutes = 30, start = T0, senders = SENDERS, snr = snrOf, shift = 0, noTx = false }: SpotOpt = {}) {
  const out = [];
  for (let m = 0; m < minutes; m += 5) {
    for (const [i, s] of senders.entries()) {
      const txTime = start + (m + (i % 4)) * 60 + 30 + shift;
      out.push({ sq: sq++, freqHz: 14_074_500 + 100 * i, band, mode: "FT8", snrDb: snr(s), rxTime: txTime + 13, senderCall: s, senderGrid: "EN52", senderDxcc: 1, receiverCall: receiver, receiverGrid: "EN52", receiverDxcc: 1, ...(!noTx && { txTime }) });
    }
  }
  return out;
}

const only = (lines: unknown[], feed: unknown[], call = "Q0RX") => confirm(lines, feed).receivers.find((r: { call: string }) => r.call === call);

describe("promise 2: decodes against the feed under the same callsign", () => {
  it("a receiver whose decodes match the feed is confirmed", () => {
    const r = only(heard(), spots());
    expect(r).toMatchObject({ call: "Q0RX", status: "confirmed", covered: 48, matched: 48, senders: 8, confirmedFrom: ["m1"] });
  });

  it("matched also without the feed's slot time, from when the spot was received", () => {
    expect(only(heard(), spots({ noTx: true }))).toMatchObject({ status: "confirmed", matched: 48 });
  });

  it("one whose decodes the feed does not have, at times the feed reports others under its callsign, stays undecided", () => {
    // Absence is not contradiction: another receiver may upload under the same base call.
    const feed = spots({ senders: ["Q0XA", "Q0XB", "Q0XC", "Q0XD", "Q0XE", "Q0XF", "Q0XG", "Q0XH"] });
    expect(only(heard(), feed)).toMatchObject({ status: "undecided", covered: 48, matched: 0, shared: 0, contradicted: 0, refusedFrom: [] });
  });

  it("a skimmer uploading many more spots under the same base call does not refuse the rig that matches", () => {
    const skimmer = spots({ senders: Array.from({ length: 16 }, (_, i) => `Q0K${String.fromCharCode(65 + i)}`) });
    const r = only(heard(), [...spots(), ...skimmer]);
    expect(r).toMatchObject({ status: "undecided", covered: 144, matched: 48, shared: 48, contradicted: 0 });
  });

  it("a second station uploading under the same base call, same band and mode, does not refuse the one that matches", () => {
    // Q0RX/P (a second rig) hears the same senders 8 dB stronger: each sender in each slot
    // has two feed spots, one matching and one not. Counted per (slot, sender) pair, the pair
    // is matched by the spot that agrees, so nothing is contradicted.
    const second = spots({ receiver: "Q0RX/P", snr: (s) => snrOf(s) + 8 });
    expect(only(heard(), [...spots(), ...second])).toMatchObject({ status: "confirmed", covered: 48, matched: 48, shared: 48, contradicted: 0 });
  });

  it("one sender with two feed spots in one slot counts once", () => {
    const again = (feed: ReturnType<typeof spots>) => feed.map((s) => ({ ...s, sq: sq++ }));
    const feed = spots();
    expect(only(heard(), [...feed, ...again(feed)])).toMatchObject({ status: "confirmed", covered: 48, matched: 48, shared: 48 });
    const far = spots({ snr: (s) => snrOf(s) + 15 });
    expect(only(heard(), [...far, ...again(far)])).toMatchObject({ status: "refused", covered: 48, shared: 48, contradicted: 48 });
    // A sender the unit did not decode, spotted twice in one slot, is covered once.
    const other = spots({ senders: ["Q0XA"] });
    expect(only(heard(), [...other, ...again(other)])).toMatchObject({ covered: 6, shared: 0 });
  });

  it("the same senders in the same slots at strengths far from the feed's are refused", () => {
    expect(only(heard(), spots({ snr: (s) => snrOf(s) + 15 }))).toMatchObject({ status: "refused", matched: 0, shared: 48, contradicted: 48, refusedFrom: ["m1"] });
  });

  it("refused only from MIN_CONTRADICTED contradictions up", () => {
    const far = spots({ snr: (s) => snrOf(s) + 15 });
    expect(only(heard(), far.slice(0, MIN_CONTRADICTED - 1))).toMatchObject({ status: "undecided", contradicted: MIN_CONTRADICTED - 1 });
    expect(only(heard(), far.slice(0, MIN_CONTRADICTED))).toMatchObject({ status: "refused", contradicted: MIN_CONTRADICTED });
  });

  it("contradictions in under half of the pairs both sides saw do not refuse", () => {
    const feed = spots().map((s, i) => (i % 3 === 0 ? { ...s, snrDb: s.snrDb + 15 } : s));
    expect(only(heard(), feed)).toMatchObject({ status: "undecided", shared: 48, contradicted: 16, matched: 32 });
  });

  it("the same senders minutes away from the feed's times are not matched", () => {
    expect(only(heard(), spots({ shift: 60 * 2 + 15 }))).toMatchObject({ status: "undecided", matched: 0 });
  });

  it("an FT8 spot stamped a second or two before its slot is in that slot", () => {
    expect(only(heard(), spots({ shift: -1 }))).toMatchObject({ status: "confirmed", matched: 48 });
    expect(only(heard(), spots({ shift: -2 }))).toMatchObject({ status: "confirmed", matched: 48 });
  });

  it("an FT4 spot whose whole-second txTime is half a second before its slot is in that slot", () => {
    // FT4 slots start at :00, :07.5, :15, ...; the feed's txTime N+7 is the slot N+7.5.
    const lines = heard({ mode: "FT4" }).map((l) => ({
      // The decodes are in the :07.5 slots only; the slots before them are empty.
      ...l, slots: l.slots.flatMap((s: { t: number }) => [{ t: s.t, dec: [] }, { ...s, t: s.t + 7.5 }]),
    }));
    const feed = spots().map((s) => ({ ...s, mode: "FT4", txTime: s.txTime! + 7, rxTime: s.txTime! + 13 }));
    expect(only(lines, feed)).toMatchObject({ status: "confirmed", covered: 48, matched: 48 });
  });

  it("two programs at one address on one band: the later line's decodes add to the earlier's", () => {
    const other = heard({ senders: ["Q0XA", "Q0XB", "Q0XC", "Q0XD", "Q0XE", "Q0XF", "Q0XG", "Q0XH"] });
    const r = only([...heard(), ...other], spots());
    expect(r).toMatchObject({ status: "confirmed", covered: 48, matched: 48, slots: 90, decodes: 960 });
    // The same batch stored twice counts its decodes once.
    expect(only([...heard(), ...heard()], spots())).toMatchObject({ status: "confirmed", slots: 90, decodes: 480 });
  });

  it("decodes the feed never reports (no upload under this callsign) stay undecided", () => {
    expect(only(heard(), [])).toMatchObject({ status: "undecided", covered: 0, matched: 0 });
  });

  it("feed spots at times the receiver sent nothing do not count either way", () => {
    expect(only(heard(), spots({ start: T0 + 3600 }))).toMatchObject({ status: "undecided", covered: 0 });
  });

  it("too little overlap stays undecided, however well it matches", () => {
    const r = only(heard({ minutes: 10 }), spots({ minutes: 10 }));
    expect(r.matched).toBeLessThan(MIN_MATCHED);
    expect(r).toMatchObject({ status: "undecided", matched: r.covered });
  });

  it("too few different senders stays undecided", () => {
    const few = SENDERS.slice(0, MIN_SENDERS - 1);
    const r = only(heard({ minutes: 120, senders: few }), spots({ minutes: 120, senders: few }));
    expect(r.matched).toBeGreaterThanOrEqual(MIN_MATCHED);
    expect(r).toMatchObject({ status: "undecided", senders: MIN_SENDERS - 1 });
  });

  it("a mostly matching receiver with a few misses is still confirmed; half missing is not", () => {
    const feed = spots();
    const some = feed.map((s, i) => (i % 8 === 0 ? { ...s, senderCall: "Q0XZ" } : s));
    expect(only(heard(), some)).toMatchObject({ status: "confirmed", covered: 48, matched: 42 });
    const half = feed.map((s, i) => (i % 2 === 0 ? { ...s, senderCall: "Q0XZ" } : s));
    expect(only(heard(), half)).toMatchObject({ status: "undecided", matched: 24 });
  });

  it("the feed's band must be the band heard", () => {
    expect(only(heard(), spots({ band: "40m" }))).toMatchObject({ status: "undecided", covered: 0 });
  });

  it("a portable form of the callsign is the same receiver, and each message form names its sender", () => {
    const r = only(heard({ call: "Q0RX/P", msg: (s) => `Q0ZZ ${s} R-12` }), spots({ receiver: "Q0RX" }));
    expect(r).toMatchObject({ call: "Q0RX", status: "confirmed" });
  });

  it("is judged per address marker: a second sender under a confirmed callsign is not confirmed with it", () => {
    const fake = heard({ from: "m2", start: T0 + 3600 });
    const feed = [...spots(), ...spots({ start: T0 + 3600, snr: (s) => snrOf(s) + 15 })];
    const r = only([...heard(), ...fake], feed);
    expect(r).toMatchObject({ status: "confirmed", confirmedFrom: ["m1"], refusedFrom: ["m2"] });
  });
});

describe("promise 3: never confirmed from its own data alone", () => {
  it("other receivers' heard lines agreeing with it do not confirm it", () => {
    const lines = [...heard(), ...heard({ call: "Q0RY", from: "m9" }), ...heard({ call: "Q0RZ", from: "m8" })];
    for (const call of ["Q0RX", "Q0RY", "Q0RZ"]) expect(only(lines, [], call)).toMatchObject({ status: "undecided", matched: 0 });
  });

  it("the feed's spots of it as a sender, or under another receiver, do not confirm it", () => {
    const asSender = spots({ receiver: "Q0OTHER", senders: SENDERS }).map((s) => ({ ...s, senderCall: "Q0RX" }));
    const otherReceiver = spots({ receiver: "Q0OTHER" });
    expect(only(heard(), [...asSender, ...otherReceiver])).toMatchObject({ status: "undecided", covered: 0, matched: 0 });
  });

  it("the stored confirmed field is never trusted", () => {
    const lines = heard().map((l) => ({ ...l, confirmed: true }));
    expect(only(lines, [])).toMatchObject({ status: "undecided" });
  });
});

describe("promise 4: the output", () => {
  it("lists every receiver with its counts, by status", () => {
    const lines = [...heard(), ...heard({ call: "Q0RY", from: "m2" }), ...heard({ call: "Q0RZ", from: "m3" })];
    const feed = [...spots(), ...spots({ receiver: "Q0RY", snr: (s) => snrOf(s) + 15 })];
    const out = confirm(lines, feed);
    expect(out.counts).toEqual({ confirmed: 1, undecided: 1, refused: 1 });
    expect(out.receivers.map((r: { call: string; status: string }) => [r.call, r.status])).toEqual([["Q0RX", "confirmed"], ["Q0RY", "refused"], ["Q0RZ", "undecided"]]);
    expect(out.receivers[0]).toEqual({
      call: "Q0RX", status: "confirmed", slots: 90, decodes: 480, covered: 48, matched: 48, shared: 48, contradicted: 0, senders: 8, confirmedFrom: ["m1"], refusedFrom: [],
      units: [{ from: "m1", status: "confirmed", slots: 90, decodes: 480, covered: 48, matched: 48, shared: 48, contradicted: 0, senders: 8 }],
    });
    expect(out.rule).toMatchObject({ minMatched: MIN_MATCHED, minSenders: MIN_SENDERS, minContradicted: MIN_CONTRADICTED });
  });

  it("the command reads stored heard objects and the capture from folders and prints the list", () => {
    const dir = mkdtempSync(join(tmpdir(), "heard-confirm-"));
    mkdirSync(join(dir, "heard", "2026-12-01"), { recursive: true });
    mkdirSync(join(dir, "capture"));
    const lines = heard();
    writeFileSync(join(dir, "heard", "2026-12-01", "1-1.gz"), gzipSync(lines.slice(0, 15).map((l) => JSON.stringify(l)).join("\n") + "\n"));
    writeFileSync(join(dir, "heard", "2026-12-01", "2-2.gz"), gzipSync(lines.slice(15).map((l) => JSON.stringify(l)).join("\n") + "\n"));
    const feed = spots();
    writeFileSync(join(dir, "capture", `${(T0 + 1800) * 1000}.gz`), gzipSync(feed.map((s) => JSON.stringify(s)).join("\n") + "\n"));
    // A spot seen twice (the same sq) counts once.
    writeFileSync(join(dir, "capture", `${(T0 + 1830) * 1000}.gz`), gzipSync(JSON.stringify(feed[0]) + "\n"));
    // A file written days away is not read: were it read, these spots would refuse it.
    const far = spots({ senders: ["Q0XA", "Q0XB", "Q0XC", "Q0XD", "Q0XE", "Q0XF", "Q0XG", "Q0XH"] });
    writeFileSync(join(dir, "capture", `${(T0 + 3 * 86400) * 1000}.gz`), gzipSync(far.map((s) => JSON.stringify(s)).join("\n") + "\n"));
    const out = JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, "heard-confirm.mjs"), join(dir, "heard"), join(dir, "capture")], { encoding: "utf8" }));
    expect(out.counts).toEqual({ confirmed: 1, undecided: 0, refused: 0 });
    expect(out.receivers[0]).toMatchObject({ call: "Q0RX", covered: 48, matched: 48 });
  });

  it("the command handles a folder with hundreds of thousands of slots", () => {
    const dir = mkdtempSync(join(tmpdir(), "heard-confirm-big-"));
    mkdirSync(join(dir, "capture"));
    const [line] = heard({ minutes: 1 });
    const slots = Array.from({ length: 300_000 }, (_, i) => ({ t: T0 + 15 * i, dec: [] }));
    writeFileSync(join(dir, "big.gz"), gzipSync(JSON.stringify({ ...line, slots }) + "\n"));
    const out = JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, "heard-confirm.mjs"), dir, join(dir, "capture")], { encoding: "utf8", maxBuffer: 1 << 26 }));
    expect(out.receivers[0]).toMatchObject({ call: "Q0RX", status: "undecided", slots: 300_000 });
  });
});
