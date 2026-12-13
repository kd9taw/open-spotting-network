// Feed confirmation of heard receivers (decision 167, the owner's rule of 2026-12-12: a
// receiver's decodes are used in live products only once it is confirmed against the feed).
// Offline: reads the stored heard minute objects (heard/v1/live/<day>/*.gz, as
// src/heard-object.ts writes them) and the PSK Reporter capture (data/capture/*.gz), and
// says for each receiver callsign whether its decodes match what the feed reports under
// that callsign. It writes nothing back; no live product reads its output yet.
//
//   node tools/heard-confirm.mjs <folder of heard objects> [capture folder=data/capture]
//
// Prints JSON: the rule below, counts by status, and one entry per receiver callsign.
//
// THE RULE
// - A receiver is a base callsign (Q0RX/P is Q0RX). It is judged per unit: its lines from
//   one address marker (`from`, one address on one UTC day), so a second sender under a
//   confirmed callsign is not confirmed with it.
// - An observed slot is one the unit sent with `dec` (empty or not), not `tx`, not `inf`.
//   Each decode's sender is what src/heard-message.ts parses as `from`; a decode with no
//   named sender (free text, <...>) is never a match.
//   One unit's lines for the same slot (a batch sent again, or two programs at one address
//   on one band) add their decodes together; a decode stored twice counts once.
// - A feed spot is under the receiver when its receiverCall has the same base callsign, and
//   it is on the same band and mode. Its slot is the slot start nearest its txTime, from up
//   to SNAP_S seconds before it (the feed's txTime is whole seconds, so FT4's :07.5 arrives
//   as :07, and some FT8 spots are stamped a second or two early); without a txTime, the
//   slot holding its rxTime or the one before (the feed stamps a spot when it was decoded,
//   at most a slot after the slot began). Spots with the same `sq` count once.
// - Counting is per (slot, sender) PAIR, not per feed spot: a second station uploading under
//   the same base call (Q0RX/P, a second rig) gives each sender two spots in one slot, and
//   that is one pair. A pair is COVERED by a unit when the feed has a spot of that sender in
//   one of those slots and the unit observed the slot: the receiver claims it was listening
//   then. Spots at times it sent nothing, or was transmitting, do not count either way.
// - A covered pair is SHARED when the unit has a decode from that sender in that slot: both
//   sides saw that sender then. A shared pair is MATCHED when any of its feed spots has an
//   SNR within SNR_DB of one of those decodes (WSJT-X reports the decode's own SNR, so a true
//   match is close), and CONTRADICTED when none has. With two candidate slots (no txTime),
//   the pair's slot is the one with a matching decode, else one with a decode of that
//   sender, else the first observed.
// - A unit is CONFIRMED when matched >= MIN_MATCHED, the matched pairs name at least
//   MIN_SENDERS different senders, and matched >= CONFIRM_SHARE of covered. It is REFUSED
//   only on contradiction: contradicted >= MIN_CONTRADICTED and contradicted >=
//   REFUSE_SHARE of shared, so the same senders in the same slots at strengths the feed
//   disagrees with, again and again. Spots the unit did not decode never refuse it: another
//   receiver (a 24/7 skimmer, say) may upload under the same base call. MIN_CONTRADICTED is
//   half of MIN_MATCHED, so a handful of odd strengths (a second program's decode, an
//   a-priori decode) does not refuse; at REFUSE_SHARE most of what both sides saw disagrees,
//   which an honest receiver does not do. Otherwise it is UNDECIDED (too little overlap,
//   decodes the feed lacks, or a share in between); its covered and matched counts show how
//   far it is.
// - A callsign is confirmed when any of its units is; its `confirmedFrom` lists those
//   units, and only their lines may be used. It is refused when a unit is refused and none
//   is confirmed; otherwise undecided.
// - Only feed spots can confirm. Heard lines never confirm one another, a spot of the
//   receiver as a sender does not count, and the stored `confirmed` field is not read.
//
// Confirmation proves the sender's data contains what the feed has under that call; it does
// not prove that its decodes beyond the feed's are real.
//
// What this does not prove either: someone reading the public feed for a callsign could send
// decodes copied from it. That is accepted (a faker would have to fake PSK Reporter too);
// receivers that do not upload to PSK Reporter stay undecided here (a check against
// neighbouring receivers is not built).
//
// One edge is open: a receiver that does not upload to PSK Reporter itself, while a second
// station under the same base call does and reports the same senders in the same slots more
// than SNR_DB from its decodes, can be refused.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { base } from "../src/gate0.ts";
import { parseMessage } from "../src/heard-message.ts";

export const MIN_MATCHED = 20;
export const MIN_SENDERS = 5;
export const CONFIRM_SHARE = 0.8;
export const REFUSE_SHARE = 0.5;
export const SNR_DB = 3;
export const MIN_CONTRADICTED = 10;
export const SNAP_S = 2;
const STEP = { FT8: 15, FT4: 7.5 };

const slotOf = (t, step) => Math.floor(t / step) * step;
/** The slot a feed txTime stands for: the nearest slot start at or up to SNAP_S s after it. */
const txSlotOf = (t, step) => Math.floor((t + SNAP_S) / step) * step;

/**
 * The receivers in `heardLines` (stored heard lines), judged against `spots` (capture lines;
 * any iterable, read once, so a large capture can be streamed).
 */
export function confirm(heardLines, spots) {
  // `${call}|${band}|${mode}` -> [unit]; unit.slots: slot -> decode -> { sender, snr };
  // unit.pairs: `${slot}|${sender}` -> { sender, shared, matched }
  const byKey = new Map();
  const units = new Map(); // `${call}|${from}` -> unit
  for (const line of heardLines) {
    const step = STEP[line.mode];
    if (!step || !Array.isArray(line.slots)) continue;
    const call = base(line.call);
    const id = `${call}|${line.from}`;
    const unit = units.get(id) ?? units.set(id, { call, from: line.from, slots: new Map(), pairs: new Map(), covered: 0, matched: 0, shared: 0, contradicted: 0, senders: new Set() }).get(id);
    const key = `${call}|${line.band}|${line.mode}`;
    const list = byKey.get(key) ?? byKey.set(key, []).get(key);
    if (!list.includes(unit)) list.push(unit);
    for (const s of line.slots) {
      if (s.tx || s.inf || !Array.isArray(s.dec)) continue;
      const slot = `${line.band}|${line.mode}|${s.t}`;
      const decodes = unit.slots.get(slot) ?? unit.slots.set(slot, new Map()).get(slot);
      // Decodes add up; the same decode stored twice (a batch sent again) is kept once.
      for (const d of s.dec) decodes.set(`${d.msg}|${d.snr}|${d.df}`, { sender: senderOf(d.msg), snr: d.snr });
    }
  }

  const seen = new Set();
  for (const spot of spots) {
    const step = STEP[spot.mode];
    if (!step || typeof spot.receiverCall !== "string" || typeof spot.senderCall !== "string") continue;
    const list = byKey.get(`${base(spot.receiverCall)}|${spot.band}|${spot.mode}`);
    if (!list) continue;
    if (seen.has(spot.sq)) continue;
    seen.add(spot.sq);
    const at = typeof spot.txTime === "number" ? [txSlotOf(spot.txTime, step)] : [slotOf(spot.rxTime, step), slotOf(spot.rxTime, step) - step];
    const sender = base(spot.senderCall);
    for (const unit of list) {
      const observed = at.filter((t) => unit.slots.has(`${spot.band}|${spot.mode}|${t}`));
      if (!observed.length) continue;
      // The pair's slot: the observed one where the unit decoded this sender, else the first.
      const fromSender = (t) => [...unit.slots.get(`${spot.band}|${spot.mode}|${t}`).values()].filter((d) => d.sender === sender);
      const t = observed.find((x) => fromSender(x).some((d) => Math.abs(d.snr - spot.snrDb) <= SNR_DB)) ?? observed.find((x) => fromSender(x).length) ?? observed[0];
      const id = `${spot.band}|${spot.mode}|${t}|${sender}`;
      const decodes = fromSender(t);
      const pair = unit.pairs.get(id) ?? unit.pairs.set(id, { sender, shared: decodes.length > 0, matched: false }).get(id);
      if (decodes.some((d) => Math.abs(d.snr - spot.snrDb) <= SNR_DB)) pair.matched = true;
    }
  }
  for (const unit of units.values()) {
    for (const p of unit.pairs.values()) {
      unit.covered++;
      if (!p.shared) continue;
      unit.shared++;
      if (p.matched) {
        unit.matched++;
        unit.senders.add(p.sender);
      } else unit.contradicted++;
    }
  }

  const byCall = new Map();
  for (const u of units.values()) (byCall.get(u.call) ?? byCall.set(u.call, []).get(u.call)).push(u);
  const receivers = [...byCall].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([call, list]) => {
    const judged = list.sort((a, b) => (a.from < b.from ? -1 : 1)).map((u) => ({
      from: u.from, status: statusOf(u), slots: u.slots.size,
      decodes: [...u.slots.values()].reduce((n, d) => n + d.size, 0),
      covered: u.covered, matched: u.matched, shared: u.shared, contradicted: u.contradicted, senders: u.senders.size,
    }));
    const confirmedFrom = judged.filter((u) => u.status === "confirmed").map((u) => u.from);
    const refusedFrom = judged.filter((u) => u.status === "refused").map((u) => u.from);
    const sum = (k) => judged.reduce((n, u) => n + u[k], 0);
    return {
      call, status: confirmedFrom.length ? "confirmed" : refusedFrom.length ? "refused" : "undecided",
      slots: sum("slots"), decodes: sum("decodes"), covered: sum("covered"), matched: sum("matched"),
      shared: sum("shared"), contradicted: sum("contradicted"),
      senders: new Set(list.flatMap((u) => [...u.senders])).size, confirmedFrom, refusedFrom, units: judged,
    };
  });
  const counts = { confirmed: 0, undecided: 0, refused: 0 };
  for (const r of receivers) counts[r.status]++;
  return {
    rule: { minMatched: MIN_MATCHED, minSenders: MIN_SENDERS, confirmShare: CONFIRM_SHARE, refuseShare: REFUSE_SHARE, minContradicted: MIN_CONTRADICTED, snrDb: SNR_DB, slot: `the slot start at or up to ${SNAP_S} s after txTime, else rxTime's slot or the one before` },
    counts, receivers,
  };
}

function senderOf(msg) {
  const p = typeof msg === "string" ? parseMessage(msg) : undefined;
  return p && "from" in p && p.from ? base(p.from) : undefined;
}

function statusOf(u) {
  if (u.matched >= MIN_MATCHED && u.senders.size >= MIN_SENDERS && u.matched >= CONFIRM_SHARE * u.covered) return "confirmed";
  if (u.contradicted >= MIN_CONTRADICTED && u.contradicted >= REFUSE_SHARE * u.shared) return "refused";
  return "undecided";
}

/** Every .gz file under `dir`, in name order. */
function gzFiles(dir) {
  return readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".gz")).sort().map((f) => join(dir, f));
}
function* jsonLines(files) {
  for (const f of files) {
    for (const line of gunzipSync(readFileSync(f)).toString().split("\n")) if (line) yield JSON.parse(line);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [heardDir, captureDir = "data/capture"] = process.argv.slice(2);
  if (!heardDir) {
    console.error("usage: node tools/heard-confirm.mjs <folder of heard objects> [capture folder=data/capture]");
    process.exit(2);
  }
  const lines = [...jsonLines(gzFiles(heardDir))];
  // Capture files are named by when they were written, in ms: only those within an hour of
  // the heard slots are read (the whole capture takes minutes). Other names are all read.
  // A loop, not Math.min(...ts): spreading hundreds of thousands of slots overflows the stack.
  let first = Infinity, last = -Infinity;
  for (const l of lines) {
    if (!Array.isArray(l.slots)) continue;
    for (const s of l.slots) if (typeof s.t === "number") { first = Math.min(first, s.t); last = Math.max(last, s.t); }
  }
  const from = (first - 3600) * 1000, to = (last + 3600) * 1000;
  const near = (f) => {
    const ms = Number(f.match(/(\d+)\.gz$/)?.[1] ?? NaN);
    return !Number.isFinite(ms) || (ms >= from && ms <= to);
  };
  console.log(JSON.stringify(confirm(lines, jsonLines(gzFiles(captureDir).filter(near))), null, 1));
}
