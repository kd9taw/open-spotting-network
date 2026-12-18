// The `heard` record (decisions 160 and 167, the owner's answers of
// 2026-12-12): what a receiver decoded, one batch a minute for one program, band and mode.
// The whole message as decoded; the operator's own transmissions as a flag per slot, with
// what was sent, its audio offset and its power when the program gives them (decision 202);
// FT8 and FT4 only; a four-character locator only. Checked field by field and rebuilt from
// the known fields, as src/intake.ts does for outcome records.

import { WORKED_HEARD_S, called, cutLocators, decodedSender } from "./cut-locators";
import { check, oneOf, ownCall, text, whole, within, type Checked, type Field } from "./intake";

/** At most this many batches in one request. */
export const HEARD_MAX_BATCHES = 15;
/** Slots in one batch: a batch holds a minute, 4 FT8 or 8 FT4 slots; this leaves room for a late one. */
export const HEARD_MAX_SLOTS = 40;
export const HEARD_MAX_DECODES = 150;
/** Requests an hour from one callsign at one address, and from one address. */
export const HEARD_CALL_PER_HOUR = 90;
export const HEARD_IP_PER_HOUR = 300;
/** Bands one callsign at one address may send at once (within HEARD_BANDS_WINDOW_MS). */
export const HEARD_BANDS_AT_ONCE = 4;

/** The answer, with a 503, while the server is not collecting (HEARD_ON, src/heard-object.ts). */
export const HEARD_OFF_WHY = "heard: not being collected now; keep the batches and send them later";

const OLDEST_S = 7 * 86400;
const AHEAD_S = 600;

/** The bands and their edges in kHz, as the shared crate's band_of names them (crates/osn-wsjtx/src/lib.rs). */
const BANDS: [number, number, string][] = [
  [1_800, 2_000, "160m"], [3_500, 4_000, "80m"], [5_250, 5_450, "60m"], [7_000, 7_300, "40m"],
  [10_100, 10_150, "30m"], [14_000, 14_350, "20m"], [18_068, 18_168, "17m"], [21_000, 21_450, "15m"],
  [24_890, 24_990, "12m"], [28_000, 29_700, "10m"], [50_000, 54_000, "6m"], [70_000, 70_500, "4m"],
  [144_000, 148_000, "2m"], [222_000, 225_000, "1.25m"], [420_000, 450_000, "70cm"], [1_240_000, 1_300_000, "23cm"],
];

export interface HeardDecode {
  df: number;
  snr: number;
  dt: number;
  msg: string;
  /** Decoded with a-priori information (the program's "a" mark, taken out of `msg`). */
  ap?: true;
  /** WSJT-X's "?" low-confidence mark, taken out of `msg`. */
  lowq?: true;
}
/**
 * A slot the receiver decoded in (`dec`, empty when it heard nothing) or transmitted in
 * (`tx`). `inf` marks an empty slot inferred from a short gap in a file, not seen decoding.
 * A transmitting slot may say what was sent (decision 202): `msg`, `df`, and `powerW` with
 * `powerSrc`, "radio" when read from the radio, "typed" when the operator entered it.
 */
export interface HeardSlot {
  t: number;
  dec?: HeardDecode[];
  tx?: true;
  inf?: true;
  msg?: string;
  df?: number;
  powerW?: number;
  powerSrc?: "radio" | "typed";
}
/**
 * One row of the owner's private count (decision 203): what was stored for one decoding program
 * (`src` without its version), sending app and band. `app` is as sent here; the Heard object
 * counts it by its listed program name (programOf, src/outcomes.ts), so no free text is kept.
 * `slots` counts every slot stored, transmitting ones included; `decodes` only what is in `dec`.
 */
export type HeardTally = {
  src: string;
  app: string;
  band: string;
  batches: number;
  slots: number;
  decodes: number;
};

/** Adds one batch's stored slots to `into`, keyed by program, app and band. */
export function addTally(into: Map<string, HeardTally>, batch: HeardBatch, slots: HeardSlot[]): void {
  const src = batch.src.split(" ")[0]!;
  const key = JSON.stringify([src, batch.app, batch.band]);
  const t = into.get(key) ?? { src, app: batch.app, band: batch.band, batches: 0, slots: 0, decodes: 0 };
  t.batches++;
  t.slots += slots.length;
  for (const s of slots) t.decodes += s.dec?.length ?? 0;
  into.set(key, t);
}

/** What a transmitting slot may carry beyond tx: true, in the order stored. */
export const SENT = ["msg", "df", "powerW", "powerSrc"] as const;
export interface HeardBatch {
  v: 1;
  kind: "heard";
  /** The receiver's own callsign, as sent. Nothing proves it. */
  call: string;
  me: string;
  app: string;
  src: string;
  band: string;
  dial: number;
  mode: "FT8" | "FT4";
  slots: HeardSlot[];
  /** History upload only: true. */
  hist?: true;
  /** History upload only: the callsign and locator are today's settings, not that day's transmissions. */
  settings?: true;
  /**
   * History upload only (decision 212): decodes of the day the sender left out because their
   * band was not certain (WSJT-X 1.8.0 to 2.0.0, dial not proven); left out when none.
   */
  left?: number;
}

interface Fields {
  batch: Record<string, Field>;
  slot: Record<string, Field>;
  decode: Record<string, Field>;
}
// Built on first use: src/intake.ts imports this module, so its helpers are not ready while
// this one loads.
let fields: Fields | undefined;
const FIELDS = (): Fields =>
  (fields ??= {
    // The key order here is the order batches are stored in.
    batch: {
      v: oneOf(1), kind: oneOf("heard"), call: ownCall,
      me: { test: (v) => typeof v === "string" && /^[A-Ra-r]{2}\d{2}$/.test(v), want: "a four-character locator", tidy: (v) => (v as string).toUpperCase() },
      app: text(40),
      src: { test: (v) => typeof v === "string" && /^(WSJT-X|JTDX|Nexus)( [\x21-\x7e]{1,20})?$/.test(v), want: "WSJT-X, JTDX or Nexus, with its version after a space if known" },
      band: oneOf(...BANDS.map((b) => b[2])),
      dial: whole(0, 1_300_999_999),
      mode: oneOf("FT8", "FT4"),
      slots: { test: (v) => Array.isArray(v) && v.length >= 1 && v.length <= HEARD_MAX_SLOTS, want: `a list of 1 to ${HEARD_MAX_SLOTS} slots` },
    },
    slot: {
      t: { test: (v) => typeof v === "number" && Number.isFinite(v), want: "a number" },
      dec: { test: (v) => Array.isArray(v) && v.length <= HEARD_MAX_DECODES, want: `a list of at most ${HEARD_MAX_DECODES} decodes`, nullable: true },
      tx: { test: (v) => v === true, want: "true or left out", nullable: true },
      inf: MARK,
      // Decision 202: on a transmitting slot only. Left out when not known: null is refused.
      msg: { ...text(40), nullable: true },
      df: { ...whole(0, 6000), nullable: true },
      powerW: { ...within(0.01, 2000), nullable: true },
      powerSrc: { ...oneOf("radio", "typed"), nullable: true },
    },
    decode: { df: whole(0, 6000), snr: whole(-40, 60), dt: within(-5, 5), msg: text(40), ap: MARK, lowq: MARK },
  });
// A mark is true or absent, one encoding only: false and null are refused (`marked` below).
const MARK: Field = { test: (v) => v === true, want: "true or left out", nullable: true };
/** The first of `keys` given in `json` as anything but true. */
const badMark = (json: unknown, keys: string[]) => keys.find((k) => Object.hasOwn(json as object, k) && (json as Record<string, unknown>)[k] !== true);

/**
 * `json` as a heard batch, or the first thing wrong with it. `nowS` is the server's clock.
 * `history`: a batch of the history upload (decisions 165 and 167 e), which must carry
 * `hist: true`, may carry `settings: true` (its callsign and locator are today's settings,
 * not that day's transmissions) and `left`, a whole number (decodes left out, decision 212),
 * and is not held to seven days. `earlier`: for a live batch, the latest slot (s) in which the
 * receiver `me` decoded `sender` sending in the batches before it, if the caller keeps them.
 */
export function checkHeard(json: unknown, nowS: number, history = false, earlier?: (me: string, sender: string) => number | undefined): Checked<HeardBatch> {
  const F = FIELDS();
  let marks: Pick<HeardBatch, "hist" | "settings" | "left"> = {};
  if (history && typeof json === "object" && json !== null && !Array.isArray(json)) {
    const { hist, settings, left, ...rest } = json as Record<string, unknown>;
    if (hist !== true) return { ok: false, why: "hist: must be true" };
    if (Object.hasOwn(json, "settings") && settings !== true) return { ok: false, why: "settings: must be true or left out" };
    if (Object.hasOwn(json, "left") && !(Number.isSafeInteger(left) && (left as number) >= 0)) return { ok: false, why: "left: a whole number of 0 or more, or left out" };
    marks = { hist, ...(settings === true && { settings }), ...(typeof left === "number" && { left }) };
    json = rest;
  }
  const got = check(json, F.batch);
  if (!got.ok) return got;
  const batch = got.record as unknown as HeardBatch;
  const khz = Math.floor(batch.dial / 1000);
  if (!BANDS.some(([lo, hi, name]) => name === batch.band && khz >= lo && khz <= hi)) return { ok: false, why: `dial: ${batch.dial} Hz is not in ${batch.band}` };
  // FT8 slots start every 15 s, FT4 slots every 7.5 s, from the minute.
  const step = batch.mode === "FT8" ? 15 : 7.5;
  const seen = new Set<number>();
  const slots: HeardSlot[] = [];
  for (const [i, given] of (batch.slots as unknown[]).entries()) {
    const at = `slots[${i}]`;
    const s = check(given, F.slot);
    if (!s.ok) return { ok: false, why: s.why === "not an object" ? `${at}: not an object` : `${at}.${s.why}` };
    const notMark = badMark(given, ["inf"]);
    if (notMark) return { ok: false, why: `${at}.${notMark}: must be true or left out` };
    const nulled = SENT.find((k) => Object.hasOwn(given as object, k) && (given as Record<string, unknown>)[k] === null);
    if (nulled) return { ok: false, why: `${at}.${nulled}: must be ${F.slot[nulled]!.want}` };
    const { t, dec, tx, inf } = s.record as { t: number; dec: unknown[] | null; tx: true | null; inf: true | null };
    if ((t * 2) % (step * 2) !== 0) return { ok: false, why: `${at}.t: must start an ${batch.mode} slot (a multiple of ${step} s)` };
    if (!history && t < nowS - OLDEST_S) return { ok: false, why: `${at}.t: more than seven days old` };
    if (t > nowS + AHEAD_S) return { ok: false, why: `${at}.t: in the future` };
    if (seen.has(t)) return { ok: false, why: `${at}.t: the same slot twice` };
    seen.add(t);
    const sent = Object.fromEntries(SENT.filter((k) => s.record[k] !== null).map((k) => [k, s.record[k]])) as Partial<HeardSlot>;
    if (!tx && Object.keys(sent).length) return { ok: false, why: `${at}: msg, df, powerW and powerSrc only on a slot with tx: true` };
    if (("powerW" in sent) !== ("powerSrc" in sent)) return { ok: false, why: `${at}: powerW and powerSrc go together` };
    if (tx && dec) return { ok: false, why: `${at}: a slot with tx: true carries no dec` };
    if (inf && (tx || dec?.length !== 0)) return { ok: false, why: `${at}: inf: true only on a slot with dec: [] and no tx` };
    if (tx) {
      slots.push({ t, tx, ...sent });
      continue;
    }
    if (!dec) return { ok: false, why: `${at}: needs dec (a list, empty when nothing was decoded) or tx: true` };
    const decodes: HeardDecode[] = [];
    for (const [j, d] of dec.entries()) {
      const got = check(d, F.decode);
      if (!got.ok) return { ok: false, why: got.why === "not an object" ? `${at}.dec[${j}]: not an object` : `${at}.dec[${j}].${got.why}` };
      const notMark = badMark(d, ["ap", "lowq"]);
      if (notMark) return { ok: false, why: `${at}.dec[${j}].${notMark}: must be true or left out` };
      const { df, snr, dt, msg, ap, lowq } = got.record as unknown as HeardDecode;
      decodes.push({ df, snr, dt, msg, ...(ap && { ap }), ...(lowq && { lowq }) });
    }
    slots.push({ t, dec: decodes, ...(inf && { inf }) });
  }
  // Decision 210, whichever program sent it: a locator of 6 characters or more in what was sent
  // is stored cut to 4 (src/cut-locators.ts).
  for (const s of slots) if (s.msg !== undefined) s.msg = sentAsStored(s.msg, batch.call, s.t, slots, earlier);
  batch.slots = slots;
  return { ok: true, record: { ...batch, ...marks } };
}

/**
 * A transmitting slot's `msg` (at `t`) cut as the OSN Companion cuts it. The station being worked
 * is, as there, the one the message calls when it was decoded sending in the WORKED_HEARD_S
 * before: in this batch's slots, or in an earlier batch (`earlier`). Never word 1 by its place.
 */
function sentAsStored(msg: string, me: string, t: number, slots: HeardSlot[], earlier?: (me: string, sender: string) => number | undefined): string {
  const to = called(msg, me);
  const within = (h: number | undefined) => h !== undefined && h <= t && t <= h + WORKED_HEARD_S;
  const heard = to !== undefined && (slots.some((s) => s.dec?.some((d) => decodedSender(d.msg) === to) && within(s.t)) || within(earlier?.(me, to)));
  return cutLocators(msg, me, heard ? to : "");
}
