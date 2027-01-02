// What clients may send in, and the limits on it: outcome records for Gate 0 (decisions
// 15, 16 and 20), a station's own description (decision 23) and score requests. The record
// shapes are those of crates/osn-outcome. Everything is checked field by field and rebuilt
// from the known fields only, so nothing a client adds is ever stored.

import { AMATEUR, base } from "./gate0";
import { checkHeard } from "./heard";
import { inputsOf, type KeptInputs } from "./score-inputs";
import { formP, noScore, type Form } from "./score-form";

/** The calls anyone may make, from a web page too, and the method each takes. */
export const PUBLIC: Record<string, string> = {
  "/health": "GET", "/status": "GET", "/v0/outcome": "POST", "/v0/station": "POST",
  "/v0/score": "POST", "/v0/check": "POST", "/v0/programs": "GET", "/v0/stats": "GET",
  "/v0/fingerprints": "GET", "/v0/bands/now": "GET", "/v0/dxcc/next": "GET", "/v0/dxcc/heard": "GET", "/v0/reach": "GET", "/v0/heard": "POST", "/v0/heard/history": "POST",
  // Made for the website's front page, not for programs to build on (src/front-page.ts).
  "/v0/bands/world": "GET", "/v0/space": "GET", "/v0/bands/days": "GET",
  // The station report card (src/cards.ts): {call} and {other} stand for a callsign.
  "/v0/stations/{call}/card": "GET", "/v0/stations/{call}/at/{other}": "GET", "/v0/cards/check": "GET",
};
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_RECORDS = 50;
export const MAX_TARGETS = 250;
export const CALL_PER_HOUR = 200;
export const IP_PER_HOUR = 600;
/** A description changes rarely. This only stops one address filling the table with made-up installs. */
export const STATIONS_PER_HOUR = 20;
// A client asks once a minute.
export const SCORES_PER_HOUR = 240;
// Decision 21: the share of stations each operator is kept from seeing. Half during the trial.
const HIDDEN_SHARE = 0.5;
/** From version 1's start, a fifth (decision 159). */
export const HIDDEN_SHARE_V1 = 0.2;
const HOUR_MS = 3600_000;
const DAY_MS = 86_400_000;
/** The capture the records are scored against keeps seven days. */
const OLDEST_S = 7 * 86400;
/** Room for a client's clock running fast. */
const AHEAD_S = 600;
/** A copy of a score reply is kept this long: a record may arrive seven days late, and a day to spare. */
export const SCORES_KEPT_MS = 8 * DAY_MS;
/** The copy a call is checked against was made at most this long before it (as in `gate0.ts`). */
export const SCORE_USED_MS = 180_000;

/** The credit shown wherever figures are shown: OSN's own (its terms of use), then the one the feed's terms ask for, word for word. Score replies, GET /v0/stats, GET /status, bands-now and the cards. */
export const ATTRIBUTION = "Data from the Open Spotting Network (openspotting.org). Data from PSK Reporter by Philip Gladstone. Live spots from mqtt.pskreporter.info by Tom Fanning M0LTE.";

interface Common {
  v: 1;
  /** The sender's callsign, as they give it. Nothing proves it in phase 0. */
  call: string;
  app: string;
  t: number;
  band: string;
  mode: "FT8" | "FT4";
  me: string;
  dx: string;
  p: number | null;
  shown: boolean | null;
  /** A contact was made: logged, or the other station ended the exchange with a 73. */
  ok: boolean;
  /** It went into the log (decision 40). */
  logged: boolean;
}
export type CallOutcome = Common & { kind: "call"; snr: number | null; snrAge: number | null; ntx: number; init: "me" | "cq" | "tail" };
/** A band change: withdrawn on 2026-12-15. Still answered, and stored nowhere. */
export type QsyOutcome = Common & { kind: "qsy"; surface: string; rule: string; decoded: boolean };
export type Outcome = CallOutcome | QsyOutcome;

/** Self-declared and unverified: no callsign is proven in phase 0. */
export interface Station {
  v: 1;
  call: string;
  powerW: number | null;
  antenna: { kind: string; note: string; heightM?: number | null; direction?: string | null; gainDbi?: number | null; mount?: string | null; radials?: number | null } | null;
  grid: string | null;
}

export interface ScoreRequest {
  v: 1;
  call: string;
  grid: string;
  band: string;
  mode: "FT8" | "FT4";
  targets: string[];
  /** True when the operator sends outcomes, and so has agreed to a copy of the reply being kept. */
  keep: boolean;
  /**
   * Decision 117: the operator's own decode strength of each target, in whole dB, by index,
   * null where none was sent. Absent when the request sent none at all.
   */
  snr?: (number | null)[];
  /** The program that sent it, as name/version, checked as an outcome record's `app`. Absent when it named none. */
  app?: string;
}

/** The server's own copy of a reply (decision 31). */
export interface ScoreNote {
  call: string;
  band: string;
  mode: string;
  /** The program that asked, as the request named it; absent when it named none, and on copies made before it was kept. */
  app?: string;
  /**
   * `p` is what the reply carried. `h` is the chance, as the server saw it, that the
   * station would decode the operator, and `basis` what it rested on: "own" when the
   * station's own reception reports were used, "area" when only its area's were. `x`
   * holds the inputs `h` was worked out from, so a different curve can be applied to
   * the same request afterwards. All three are absent on copies made before the live
   * score. `snr` is the dB the request sent for the station (decision 117), absent when
   * it sent none. `version` is the score version that gave `p` (decision 118), absent on
   * copies made before versions, which were all version 0.
   */
  scores: { call: string; p: number | null; show: boolean; h?: number | null; basis?: "own" | "area" | null; x?: number[]; snr?: number; version?: number }[];
  /** Score version 1's inputs for the same stations (decision 154). No score uses them. Absent on copies made before. */
  inputs?: KeptInputs;
  /** Set once the hourly sweep has cut a kept copy to the stations called (decision 78). */
  cut?: true;
}

export type Checked<T, K extends string = "record"> = ({ ok: true } & Record<K, T>) | { ok: false; why: string };

export interface Field {
  test(v: unknown): boolean;
  want: string;
  /** A missing or null value is kept as null. */
  nullable?: true;
  /** The form an accepted value is stored in, when that differs from what was given. */
  tidy?(v: unknown): unknown;
}

export const whole = (lo: number, hi: number): Field => ({
  test: (v) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi,
  want: `a whole number from ${lo} to ${hi}`,
});
export const within = (lo: number, hi: number): Field => ({
  test: (v) => typeof v === "number" && v >= lo && v <= hi,
  want: `a number from ${lo} to ${hi}`,
});
export const text = (max: number): Field => ({
  test: (v) => typeof v === "string" && v.length >= 1 && v.length <= max && /^[\x20-\x7e]+$/.test(v),
  want: `1 to ${max} printable characters`,
});
export const oneOf = (...values: unknown[]): Field => ({ test: (v) => values.includes(v), want: `one of ${values.join(", ")}` });
const matching = (re: RegExp, want: string): Field => ({ test: (v) => typeof v === "string" && re.test(v), want });
const orNull = (f: Field): Field => ({ ...f, want: `null or ${f.want}`, nullable: true });
const yesNo: Field = { test: (v) => typeof v === "boolean", want: "true or false" };

export const isCall = (v: unknown) => typeof v === "string" && /^(?=.*[A-Z])(?=.*\d)[A-Z0-9/]{3,11}$/.test(v);
const callsign: Field = { test: isCall, want: "a callsign in capitals, at most 11 characters" };
// Decision 121: the operator's own callsign must be shaped as an amateur callsign can be
// (ITU Radio Regulations, Article 19; AMATEUR in ./gate0). Its base is the longest part so
// shaped when one is (./gate0 base), so this asks that some part between slashes be. This
// turns away 11-metre group numbers and listener numbers; it proves nothing about a licence.
export const ownCall: Field = { test: (v) => isCall(v) && AMATEUR.test(base(v as string)), want: "an amateur callsign in capitals, at most 11 characters" };
const version = oneOf(1);
const mode = oneOf("FT8", "FT4");
const band = text(8);
// Six characters, about 5 by 8 km, is as fine as anyone may give. Finer points at a house.
// Either case is taken, and the stored form is the usual one: EN52 or EN52wa.
const usual = (v: unknown) => { const g = v as string; return g.slice(0, 4).toUpperCase() + g.slice(4).toLowerCase(); };
const locator: Field = { ...matching(/^[A-Ra-r]{2}\d{2}([A-Xa-x]{2})?$/, "a locator of 4 or 6 characters"), tidy: usual };
const ANTENNAS = ["dipole", "vertical", "yagi", "loop", "endfed", "magloop", "other"];

const COMMON = {
  v: version, kind: oneOf("call", "qsy"), call: ownCall, app: text(40), t: whole(0, Number.MAX_SAFE_INTEGER), band, mode,
  me: { ...matching(/^[A-Ra-r]{2}\d{2}$/, "a four-character locator"), tidy: usual }, dx: callsign,
};
const SCORED = { p: orNull(within(0, 1)), shown: orNull(yesNo), ok: yesNo, logged: yesNo };
// The key order here is the order records are stored in, and matches the clients'.
const FIELDS: Record<string, Record<string, Field>> = {
  call: { ...COMMON, snr: orNull(whole(-40, 60)), snrAge: orNull(whole(0, 600)), ntx: whole(2, 500), init: oneOf("me", "cq", "tail"), ...SCORED },
  qsy: { ...COMMON, surface: text(24), rule: text(24), ...SCORED, decoded: yesNo },
};
const STATION: Record<string, Field> = {
  v: version, call: ownCall, powerW: orNull(within(0.01, 2000)),
  antenna: orNull({
    test: (v) => check(v, {
      kind: oneOf(...ANTENNAS),
      note: { test: (n) => typeof n === "string" && [...n].length <= 80 && /^[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}]*$/u.test(n), want: "" },
      // Decision 38. Height above ground in metres; gain in dBi. All three may be left out.
      heightM: orNull(within(0, 300)), direction: orNull(oneOf("omni", "fixed", "rotatable")), gainDbi: orNull(within(-30, 40)),
      // For a vertical: on the ground or raised, and how many radials.
      mount: orNull(oneOf("ground", "raised")), radials: orNull(whole(0, 500)),
    }).ok,
    want: `{kind: one of ${ANTENNAS.join(", ")}; note: at most 80 visible characters; heightM: 0 to 300; direction: omni, fixed or rotatable; gainDbi: -30 to 40; mount: ground or raised; radials: 0 to 500}`,
  }),
  grid: orNull(locator),
};
// Decision 117: a target is a callsign, or {call, snr} with the operator's own decode strength.
const decodeDb = orNull(whole(-40, 60));
const target = (v: unknown) =>
  isCall(v) ||
  (typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).every((k) => k === "call" || k === "snr") &&
    isCall((v as { call?: unknown }).call) && (((v as { snr?: unknown }).snr ?? null) === null || decodeDb.test((v as { snr: unknown }).snr)));
const SCORE: Record<string, Field> = {
  v: version, call: ownCall, grid: locator, band, mode,
  targets: {
    test: (v) => Array.isArray(v) && v.length <= MAX_TARGETS && v.every(target),
    want: `a list of at most ${MAX_TARGETS} items, each a callsign in capitals or {call, snr} with snr a whole number from -40 to 60`,
  },
  keep: { test: (v) => typeof v === "boolean", want: "true or false" },
};

/** The known fields of `json` and nothing else, or the first thing wrong with it. */
export function check(json: unknown, fields: Record<string, Field>): Checked<Record<string, unknown>> {
  if (typeof json !== "object" || json === null || Array.isArray(json)) return { ok: false, why: "not an object" };
  const given = json as Record<string, unknown>;
  for (const key of Object.keys(given)) if (!Object.hasOwn(fields, key)) return { ok: false, why: `${key}: not a known field` };
  const record: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(fields)) {
    const value = given[key] ?? null;
    if (!(field.nullable && value === null) && !field.test(value)) return { ok: false, why: `${key}: must be ${field.want}` };
    record[key] = field.tidy && value !== null ? field.tidy(value) : value;
  }
  return { ok: true, record };
}

export function checkOutcome(json: unknown, nowS: number): Checked<Outcome> {
  const kind = typeof json === "object" && json !== null ? (json as { kind?: unknown }).kind : undefined;
  const got = check(json, FIELDS[kind === "qsy" ? "qsy" : "call"]!);
  if (!got.ok) return got;
  const record = got.record as unknown as Outcome;
  if (record.t < nowS - OLDEST_S) return { ok: false, why: "t: more than seven days old" };
  if (record.t > nowS + AHEAD_S) return { ok: false, why: "t: in the future" };
  if (record.logged && !record.ok) return { ok: false, why: "logged: a logged contact is a contact, so ok must be true" };
  // Held under the base callsign, as score copies are, so K1ABC/P is stored, matched,
  // limited and removed as K1ABC. The station called is kept as sent.
  record.call = base(record.call);
  return { ok: true, record };
}

// A station or score request may name the program that sent it, as an outcome record
// does. It is checked the same way and counted. A station's is then dropped; a score
// request's is kept with the server's copy of the reply.
const APP = { app: orNull(text(40)) };

export function checkStation(json: unknown): Checked<Station> {
  const got = check(json, { ...STATION, ...APP });
  if (!got.ok) return got;
  delete got.record.app;
  got.record.call = base(got.record.call as string);
  return { ok: true, record: got.record as unknown as Station };
}

export function checkScore(json: unknown): Checked<ScoreRequest, "request"> {
  const got = check(json, { ...SCORE, ...APP });
  if (!got.ok) return got;
  if (got.record.app === null) delete got.record.app;
  // The callsigns go on as before; the dB, where any was sent, is held beside them.
  const items = got.record.targets as (string | { call: string; snr?: number | null })[];
  got.record.targets = items.map((t) => (typeof t === "string" ? t : t.call));
  const snr = items.map((t) => (typeof t === "string" ? null : t.snr ?? null));
  if (snr.some((s) => s !== null)) got.record.snr = snr;
  return { ok: true, request: got.record as unknown as ScoreRequest };
}

/**
 * Whether `call` is shown the score for `station`. A fixed, public rule, so the answer
 * never changes and needs no secret: what matters is that the server gives it, not that
 * it cannot be guessed.
 */
export function shows(call: string, station: string, share = HIDDEN_SHARE): boolean {
  // FNV-1a, then a final mix so that near-identical callsigns land far apart.
  // The longest part between slashes is the station itself, as the clients take it.
  const base = station.split("/").reduce((a, b) => (b.length > a.length ? b : a));
  let h = 0x811c9dc5;
  for (const c of `${call} ${base}`) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193);
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 2 ** 32 >= share;
}

/** How likely a station is to decode the operator, and what that rests on. Null when unknown. */
export type Estimate = { h: number; basis: "own" | "area"; x?: number[] } | null;

/**
 * The step from "the station hears you" to "the call ends in a contact", fitted on
 * outcome records by tools/fit-contact.mjs and then frozen: contact = logistic(a + b *
 * logit(h)), with its own a and b for each basis. Decision 117: where the request sent the
 * operator's dB for the station and the curve has `snr`, contact = logistic(a + b *
 * logit(h) + c * dB / 10) with `snr`'s [a, b, c] for the basis instead.
 */
export interface ContactCurve {
  own: number[];
  area: number[];
  snr?: { own: number[]; area: number[] };
}

/** The frozen curve from the CONTACT_CURVE setting, or undefined while there is none. */
export function parseContact(text: string | undefined): ContactCurve | undefined {
  const terms = (n: number) => (v: unknown): v is number[] => Array.isArray(v) && v.length === n && v.every((x) => typeof x === "number" && Number.isFinite(x));
  const pair = terms(2), triple = terms(3);
  try {
    const got = JSON.parse(text ?? "") as { own?: unknown; area?: unknown; snr?: { own?: unknown; area?: unknown } | null } | null;
    if (!got || !pair(got.own) || !pair(got.area)) return undefined;
    if (!("snr" in got)) return { own: got.own, area: got.area };
    const snr = got.snr;
    return snr && triple(snr.own) && triple(snr.area) ? { own: got.own, area: got.area, snr: { own: snr.own, area: snr.area } } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The reply to a score request, and the copy the server keeps of it, each entry naming
 * the score `version` that gave it (decision 118). Without a `contact` curve the score is
 * still being learned: nothing is shown to anyone, and the copy holds what the server
 * thought. With one, each station gets the chance of a contact, shown or hidden by the
 * fixed rule.
 */
export function scoreReply(request: ScoreRequest, nowS: number, estimates: Estimate[] = [], contact?: ContactCurve, version = 0, form?: { form: Form; inputs?: KeptInputs }) {
  // Decision 153: from version 1 a form may take the contact step's place, its p from the inputs
  // the copy keeps, or none and why.
  const none = form ? noScore(form.inputs, form.form.needsHistory) : null;
  const share = version >= 1 ? HIDDEN_SHARE_V1 : HIDDEN_SHARE;
  const kept = request.targets.map((call, i) => {
    const est = estimates[i] ?? null;
    const db = request.snr?.[i] ?? null;
    let p: number | null = null;
    if (est && contact) {
      const withDb = db !== null && contact.snr;
      const [a, b, c] = (withDb ? contact.snr![est.basis] : contact[est.basis]) as [number, number, number?];
      const h = Math.min(1 - 1e-6, Math.max(1e-6, est.h));
      p = 1 / (1 + Math.exp(-(a + b * Math.log(h / (1 - h)) + (withDb ? c! * db / 10 : 0))));
    }
    const entry = { call, p, show: contact || form ? shows(request.call, call, share) : false, h: est?.h ?? null, basis: est?.basis ?? null, ...(est?.x && { x: est.x }), ...(db !== null && { snr: db }), version };
    if (!form) return entry;
    const why = none ?? (est ? null : "no h");
    return why ? { ...entry, why } : { ...entry, p: formP(form.form, inputsOf(entry, form.inputs!)) };
  });
  return {
    reply: { v: 1, asOf: nowS, ttl: 120, me: null, scores: kept.map(({ call, p, show }) => ({ call, p, show })), attribution: ATTRIBUTION },
    kept,
  };
}

export interface Refusal {
  status: 400 | 413 | 429 | 503;
  why: string;
  /** Seconds to wait, on a 503. */
  retryAfter?: number;
}

/** The body as JSON, read no further than `max` bytes whatever its declared length. */
export async function readCapped(request: Request, max: number): Promise<{ json: unknown; error?: undefined } | { error: Refusal }> {
  const tooBig = { error: { status: 413 as const, why: `body over ${max} bytes` } };
  if (Number(request.headers.get("content-length")) > max) return tooBig;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  for (;;) {
    const { value, done } = (await reader?.read()) ?? { done: true, value: undefined };
    if (done || !value) break;
    size += value.length;
    if (size > max) {
      void reader!.cancel().catch(() => {});
      return tooBig;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  try {
    return { json: JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)) };
  } catch {
    return { error: { status: 400, why: "body is not JSON" } };
  }
}

/**
 * A record as text with its fields in a fixed order, so that two records are the same
 * exactly when every field is. Nothing proves a callsign, so "a repeat" cannot mean "the
 * same callsign, time and station": anyone could then send a false record first and have
 * the real one dropped.
 */
export function canonical(record: Outcome | Station): string {
  const sorted = (v: unknown): unknown =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)]))
      : v;
  return JSON.stringify(sorted(record));
}

/**
 * A marker for where a request came from: the same for one address while `salt` lasts,
 * and of no use for finding the address once the salt is gone. The salt is random, kept
 * for one day and then deleted. An IPv6 address counts by its /64, since one line or
 * machine holds a whole /64; anything else is marked as given.
 */
export async function markerFor(salt: string, ip: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt} ${slash64(ip) ?? ip}`)));
  return [...hash.subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The first four groups of a plain IPv6 address, written out in full, or null for anything else. */
function slash64(ip: string): string | null {
  const halves = ip.toLowerCase().split("::");
  if (halves.length > 2) return null;
  const groups = halves.map((h) => (h === "" ? [] : h.split(":")));
  if (!groups.flat().every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  const given = groups.flat().length;
  if (halves.length === 1 ? given !== 8 : given > 7) return null;
  const full = halves.length === 1 ? groups[0]! : [...groups[0]!, ...Array<string>(8 - given).fill("0"), ...groups[1]!];
  return `${full.slice(0, 4).map((g) => g.padStart(4, "0")).join(":")}::/64`;
}

export interface StoredOutcome {
  id: number;
  at: number;
  /** The day's marker for where it came from (decision 34). Not an address. */
  from: string;
  record: Outcome;
}

export interface IntakeRows {
  /** Stores the record. False, and nothing stored, when one the same in every field is held. */
  insertOutcome(at: number, record: Outcome, from: string): boolean;
  /** Adds the declaration unless one the same in every field is held. Nothing is replaced. */
  putStation(at: number, record: Station): void;
  count(key: string, hour: number): number;
  bump(key: string, hour: number): void;
  dropCountsBefore(hour: number): void;
  dropSaltsBefore(day: number): void;
  /** Records with an id above `id`, in id order. */
  outcomesAfter(id: number, limit: number): StoredOutcome[];
  stations(): { at: number; record: Station }[];
  insertScore(at: number, note: ScoreNote): void;
  /** Notes with an id above `id`, in id order. */
  scoresAfter(id: number, limit: number): { id: number; at: number; note: ScoreNote }[];
  /**
   * Deletes the notes made before `before`, except those a stored call record of the same
   * callsign, band and mode followed within `windowMs`. Those are what the test uses.
   */
  dropScoresBefore(before: number, windowMs: number): void;
}

export interface AddResult {
  accepted: number;
  refused: { i: number; why: string }[];
  /** Records accepted as exact repeats of one held: counted in `accepted`, not stored again. */
  repeats?: number[];
  /** Set when the body as a whole was refused, or a limit was reached part-way. */
  error?: Refusal;
}

export class Intake {
  /** `contact` is the frozen curve; without it every score is hidden and none is replied. */
  constructor(private o: { now: () => number; rows: IntakeRows; contact?: ContactCurve }) {}

  /**
   * A repeat counts as accepted, so a client that never saw the reply can send again and
   * then let go of the record. It still counts against the limits, so resending is not
   * free. Each record is judged on its own: one over a limit is refused, to be sent again
   * later, and the reply is a 429, while the others in the batch are still taken.
   */
  /** `from` is the day's marker of the sender's address (decision 34), never the address. */
  addOutcomes(records: unknown, from: string): AddResult {
    const now = this.o.now();
    return this.take(records, from, "", (r) => this.o.rows.insertOutcome(now, r, from));
  }

  /**
   * The same checks and limits as `addOutcomes`, with nothing stored, so a developer can
   * try records without sending them. Its limits are counted apart, so checking does not
   * use up what may be sent. Nothing is stored to tell a repeat by, so every record checked
   * counts towards them, and none is a repeat.
   */
  checkOutcomes(records: unknown, from: string): AddResult {
    return this.take(records, from, "k", () => true);
  }

  /**
   * The same checks and limits as `addOutcomes`, nothing stored: `seen` is given each record that
   * passes. Counted apart, as checks are.
   */
  tryOutcomes(records: unknown, from: string, seen: (record: Outcome) => void): AddResult {
    return this.take(records, from, "h", (r) => (seen(r), true));
  }

  /** `store` keeps a record and says whether it was new; `prefix` keeps its counts apart. */
  private take(records: unknown, from: string, prefix: string, store: (record: Outcome) => boolean): AddResult {
    const out: AddResult = { accepted: 0, refused: [] };
    if (!Array.isArray(records)) return { ...out, error: { status: 400, why: "records: must be a list" } };
    if (records.length > MAX_RECORDS) return { ...out, error: { status: 400, why: `records: at most ${MAX_RECORDS} in one request` } };
    const now = this.o.now();
    const hour = this.hour(now);
    const { rows } = this.o;
    records.forEach((json, i) => {
      // A heard batch may be tried here (POST /v0/check); it is sent to POST /v0/heard.
      const heard = (json as { kind?: unknown } | null)?.kind === "heard";
      const got = !heard ? checkOutcome(json, Math.floor(now / 1000))
        : prefix === "k" ? checkHeard(json, Math.floor(now / 1000))
        : { ok: false as const, why: "kind: heard batches go to POST /v0/heard" };
      if (!got.ok) return void out.refused.push({ i, why: got.why });
      // Counted per callsign at one address, so that records sent under someone's callsign
      // from elsewhere cannot use up what the operator may send.
      const sender = `${prefix}c:${got.record.call} ${from}`;
      const address = `${prefix}i:${from}`;
      const over =
        rows.count(sender, hour) >= CALL_PER_HOUR ? `limit: ${CALL_PER_HOUR} records an hour from one callsign at one address`
        : rows.count(address, hour) >= IP_PER_HOUR ? `limit: ${IP_PER_HOUR} records an hour from one address`
        : "";
      if (over) {
        out.refused.push({ i, why: over });
        out.error = { status: 429, why: over };
        return;
      }
      // Withdrawn on 2026-12-15: accepted, so a program that still sends it is done with it,
      // but neither stored nor counted.
      if (got.record.kind === "qsy") return void out.accepted++;
      if (!store(got.record as Outcome)) (out.repeats ??= []).push(i);
      rows.bump(sender, hour);
      rows.bump(address, hour);
      out.accepted++;
    });
    return out;
  }

  setStation(json: unknown, from: string): { error?: Refusal } {
    const got = checkStation(json);
    if (!got.ok) return { error: { status: 400, why: got.why } };
    const now = this.o.now();
    const hour = this.hour(now);
    const { rows } = this.o;
    if (rows.count(`s:${from}`, hour) >= STATIONS_PER_HOUR) return { error: { status: 429, why: `limit: ${STATIONS_PER_HOUR} station updates an hour from one address` } };
    rows.bump(`s:${from}`, hour);
    rows.putStation(now, got.record);
    return {};
  }

  /**
   * Whether a score request may be answered: it is well formed and its address is within
   * the hour's limit. Counts it. This comes first, so that a refused request costs the
   * bridge nothing.
   */
  admitScore(json: unknown, from: string): { request?: ScoreRequest; error?: Refusal } {
    const asked = checkScore(json);
    if (!asked.ok) return { error: { status: 400, why: asked.why } };
    const hour = this.hour(this.o.now());
    const { rows } = this.o;
    if (rows.count(`q:${from}`, hour) >= SCORES_PER_HOUR) return { error: { status: 429, why: `limit: ${SCORES_PER_HOUR} score requests an hour from one address` } };
    rows.bump(`q:${from}`, hour);
    return { request: asked.request };
  }

  /**
   * The reply to an admitted request, keeping a copy of it if the request says to. Scored
   * by `version`'s contact step, or its form; by default version 0, whose step is `contact`.
   * `inputs` gives what is kept beside the scores, as of the copy's time: a form's p is worked
   * out from the same, whether or not a copy is kept.
   */
  answerScore(request: ScoreRequest, estimates: Estimate[] = [], version: { id: number; contact?: ContactCurve; form?: Form } = { id: 0, contact: this.o.contact }, inputs?: (now: number) => KeptInputs) {
    const now = this.o.now();
    const held = inputs && (request.keep || version.form) ? inputs(now) : undefined;
    const { reply, kept } = scoreReply(request, Math.floor(now / 1000), estimates, version.contact, version.id, version.form && { form: version.form, inputs: held });
    // Kept under the base callsign, as outcome records carry it, so that a request made as
    // K1ABC/P is found by the records of its calls and by a removal of K1ABC.
    if (request.keep) this.o.rows.insertScore(now, { call: base(request.call), band: request.band, mode: request.mode, ...(request.app !== undefined && { app: request.app }), scores: kept, ...(held && { inputs: held }) });
    return reply;
  }

  /** Both steps at once. */
  score(json: unknown, from: string, estimates: Estimate[] = []): { reply?: ReturnType<typeof scoreReply>["reply"]; error?: Refusal } {
    const { request, error } = this.admitScore(json, from);
    return request ? { reply: this.answerScore(request, estimates) } : { error };
  }

  listScores(after: number, limit: number) {
    return this.o.rows.scoresAfter(after, limit);
  }

  listOutcomes(after: number, limit: number): StoredOutcome[] {
    return this.o.rows.outcomesAfter(after, limit);
  }

  listStations(): { at: number; record: Station }[] {
    return this.o.rows.stations();
  }

  /**
   * Drops the counts of hours that are over, the salts of days that are over, and the
   * copies of score replies that no call can be checked against any more, whether or not
   * anything has been sent in since. Returns when it is next due: the next hour.
   */
  sweep(): number {
    const now = this.o.now();
    const hour = this.hour(now);
    this.o.rows.dropSaltsBefore(Math.floor(now / DAY_MS));
    this.o.rows.dropScoresBefore(now - SCORES_KEPT_MS, SCORE_USED_MS);
    return (hour + 1) * HOUR_MS;
  }

  /** The hour's number. Counts for earlier hours go here. */
  private hour(now: number): number {
    const hour = Math.floor(now / HOUR_MS);
    this.o.rows.dropCountsBefore(hour);
    return hour;
  }
}
