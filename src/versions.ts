// Decision 118's scheduled versions, with the owner's answers of 2026-12-07. A version is
// everything that decides the number a request gets: the contact step (`contact`, as
// tools/fit-version.mjs prints it) and the "hears you" curves (`hearsYou`, as
// src/score-curves.ts holds them), with the past-only baseline's numbers (`baseline`) and
// the fit cut (`cut`, since 2026-12-07) under the same hash. It is announced by an
// owner-only call at least a day before its start, a 00:00 UTC, and is fixed from
// then: its numbers are stored once, and its
// hash is SHA-256 of their canonical JSON (src/fingerprints.ts). Every score before
// version 1 starts, and while a withdrawn version would run, is version 0: today's
// learning (the CONTACT_CURVE setting and the bridge's own curves), never graded, never
// read. Each announced version is one attempt at Gate 0, three at most, a limit the verdict
// applies (a later version is taken and reported, not judged); a read short of the size is
// undecided and uses none.

import { canonicalJson, sha256 } from "./fingerprints";
import { parseContact, type ContactCurve } from "./intake";
import type { Curves } from "./live-score";
import { formWrong, type Form } from "./score-form";

const DAY_MS = 86_400_000;
/** An announcement is at least this long before the start: 24 hours (decision 242). */
export const NOTICE_MS = DAY_MS;
/** The read is at the latest this long after the start (decisions 13 and 118). */
export const READ_BY_MS = 56 * DAY_MS;
/** The read is at the earliest this long after the start: 7 full UTC days (decision 243). */
export const READ_FROM_MS = 7 * DAY_MS;

export interface VersionParams {
  /** Today's form, the contact step; or, from version 1 (decision 153), `form` in its place. */
  contact?: ContactCurve;
  form?: Form;
  hearsYou: Curves;
  baseline?: unknown;
  /** The fit cut, under the hash (D5, the owner's call of 2026-12-07): an ISO time, 2027-01-08T00:00:00Z, required and no later than the announcement (decision 120 (7)). */
  cut: string;
}

/** A version as stored; times in ms. */
export interface Version {
  id: number;
  hash: string;
  params: VersionParams;
  start: number;
  announced: number;
  /** When it was withdrawn: a fail (decision 118). */
  withdrawn: number | null;
  /** The 00:00 UTC at which its size was first met: the read. */
  read: number | null;
  /** The 00:00 UTC eight weeks after the start, when it was short of the size. */
  undecided: number | null;
}

/** What scores a request: the version's number, and its numbers (none for version 0). */
export type InForce = { id: number; params?: VersionParams };

const numbers = (v: unknown, n: number) => Array.isArray(v) && v.length === n && v.every((x) => typeof x === "number" && Number.isFinite(x));
const curve = (v: unknown, inputs: number) => {
  const c = v as { weights?: unknown; table?: unknown } | null;
  return typeof c === "object" && c !== null && Object.keys(c).sort().join() === "table,weights" && numbers(c.weights, inputs + 1) &&
    Array.isArray(c.table) && c.table.length >= 2 && numbers(c.table, c.table.length) && (c.table as number[]).every((x) => x >= 0 && x <= 1);
};

/**
 * Milliseconds of an ISO time written as 2027-01-08T00:00:00Z (with or without .mmm), or NaN.
 * The text must be a real time that writes back the same: Date.parse takes 2027-02-30 and
 * T24:00 and moves them on, and what is announced cannot be recalled.
 */
export function strictIso(text: unknown): number {
  if (typeof text !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(text)) return NaN;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) return NaN;
  const back = new Date(ms).toISOString();
  return back === text || back.replace(".000Z", "Z") === text ? ms : NaN;
}

/** The version's numbers, or what is wrong with them. Nothing else is taken. */
export function checkParams(json: unknown): { ok: true; params: VersionParams } | { ok: false; why: string } {
  if (typeof json !== "object" || json === null || Array.isArray(json)) return { ok: false, why: "params: not an object" };
  const p = json as Record<string, unknown>;
  const extra = Object.keys(p).find((k) => !["contact", "form", "hearsYou", "baseline", "cut"].includes(k));
  if (extra) return { ok: false, why: `params.${extra}: not a known field` };
  // Decision 120 (7): the fit cut is required.
  if (!Number.isFinite(strictIso(p.cut))) {
    return { ok: false, why: "params.cut: must be the fit cut as an ISO time, written as 2027-01-08T00:00:00Z" };
  }
  // One step: the contact step, or a form (decision 153) in its place.
  if ("form" in p) {
    if ("contact" in p) return { ok: false, why: "params.contact: not with a form, which takes its place" };
    const wrong = formWrong(p.form);
    if (wrong) return { ok: false, why: wrong };
  } else {
    const contact = parseContact(JSON.stringify(p.contact ?? null));
    if (!contact || Object.keys(p.contact as object).some((k) => !["own", "area", "snr"].includes(k))) {
      return { ok: false, why: "params.contact: must be {own: [a, b], area: [a, b]} with an optional snr: {own: [a, b, c], area: [a, b, c]}, or a form in its place" };
    }
  }
  const h = p.hearsYou as Record<string, unknown> | null;
  if (typeof h !== "object" || h === null || Object.keys(h).sort().join() !== "area,own" || !curve(h.own, 3) || !curve(h.area, 2)) {
    return { ok: false, why: "params.hearsYou: must be {own: {weights: 4 numbers, table}, area: {weights: 3 numbers, table}}, tables of numbers from 0 to 1" };
  }
  return { ok: true, params: json as VersionParams };
}

export const paramsHash = (params: VersionParams) => sha256(canonicalJson(params));

/**
 * The version in force at `ms`: the latest to have started. Before any, or once the latest
 * is withdrawn (its scores hidden until the next starts), version 0.
 */
export function inForce(list: Version[], ms: number): InForce {
  // A version withdrawn before its start never starts, so it takes nothing over.
  const latest = list.filter((v) => v.start <= ms && (v.withdrawn === null || v.withdrawn > v.start)).sort((a, b) => b.start - a.start)[0];
  return latest && (latest.withdrawn === null || latest.withdrawn > ms) ? { id: latest.id, params: latest.params } : { id: 0 };
}

/** Attempts used: every announced version except those read undecided. */
export const attempts = (list: Version[]) => list.filter((v) => v.undecided === null).length;

/** What is wrong with the form of an announcement's `version` and `start`, or null. */
export function badAnnouncement(id: unknown, start: number): { status: 400; why: string } | null {
  if (!Number.isInteger(id) || (id as number) < 1) return { status: 400, why: "version: must be a whole number from 1" };
  if (!Number.isFinite(start) || start % DAY_MS !== 0) return { status: 400, why: "start: must be a 00:00 UTC, written as 2027-01-23T00:00:00Z" };
  return null;
}

/** Why an announcement cannot be taken, with the status to answer; null when it can. */
export function refuseAnnouncement(list: Version[], id: number, start: number, now: number): { status: 400 | 409; why: string } | null {
  const bad = badAnnouncement(id, start);
  if (bad) return bad;
  if (list.some((v) => v.id === id)) return { status: 409, why: `version ${id}: already announced, and its numbers are fixed` };
  const last = list.reduce<Version | undefined>((a, v) => (!a || v.id > a.id ? v : a), undefined);
  if (id !== (last?.id ?? 0) + 1) return { status: 409, why: `version: the next is ${(last?.id ?? 0) + 1}` };
  if (last && last.withdrawn === null && last.read === null && last.undecided === null) {
    return { status: 409, why: `version ${last.id} has not been read or withdrawn: the next is announced only after it` };
  }
  if (start < now + NOTICE_MS) return { status: 409, why: "start: at least one day after the announcement" };
  return null;
}
