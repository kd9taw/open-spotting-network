// The read of a version (decision 118): graded from the owner's private export through
// src/gate0.ts's own counting, checked row for row against the published read, then the
// score's Brier against both baselines, worked out both ways, under operators-redrawn and
// days-redrawn bootstraps, and the 6% bar. Made-up records only. The copies are the
// entries the server's scoreReply keeps, and the read is built as the server's chain builds
// its rows (src/outcomes.ts chainHours and readOut).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { blind, canonicalJson, gradingRow, hourName, midnightLine, publicPart } from "../src/fingerprints";
import { base, countCalls, noteIndex, scoreFor } from "../src/gate0";
import { scoreReply, type ContactCurve, type ScoreRequest } from "../src/intake";
import type { Form } from "../src/score-form";
import { gradeVersion, gradedCalls, loadFormRule, checkRead, BAR, SIZE } from "./grade-version.mjs";
import formGolden from "../test/score-form-golden.json";
import { MIN_ATTEMPTS, MIN_USERS } from "../src/gate0";
import { READ_BY_MS, READ_FROM_MS } from "../src/versions";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const START = 1_800_000_000_000 - (1_800_000_000_000 % DAY_MS); // a 00:00 UTC, ms
const S0 = START / 1000;
/** p = h, to the last bit or so: the step changes nothing, so a call's p is chosen by its h. */
const CONTACT: ContactCurve = { own: [0, 1], area: [0, 1] };
const DOC = { contact: CONTACT, hearsYou: {}, baseline: { rate: 0.5, snr: { a: 0, b: 0, none: 0.5 } } };
/**
 * The size before decision 151 (1,000 counted calls from 25 operators, no shortest length),
 * so that the grading itself is tested on worlds of 25 to 45 operators: leave-one-out
 * regrades once per operator. Decision 151's size, the grader's default, is tested on its
 * own below ("decision 151's read").
 */
const SMALL = { calls: 1000, operators: 25, days: 1 };
type Size = typeof SMALL;

/** A made-up call: by `user`, at `t` seconds, scored `h` (null: no score; undefined: no copy). */
interface Call {
  user: string; t: number; h?: number | null; ok: boolean; db?: number | null;
  marker?: string; delay?: number; version?: number; ntx?: number; init?: string; app?: string; dx?: string;
  /** Under a form: the estimate's basis, and the ten values the copy keeps for the station (src/score-inputs.ts keepInputs). */
  basis?: "own" | "area"; of?: (number | null)[];
}

/**
 * The owner's export (what GET /v0/outcomes and GET /v0/scores give) and the read the
 * server would publish for `version`, its graded hours from START to `to`.
 */
function world(calls: Call[], o: { version?: number; contact?: ContactCurve; form?: Form; to?: number; size?: Size } = {}) {
  const version = o.version ?? 1;
  const contact = o.contact ?? CONTACT;
  const outcomes = [], notes = [];
  for (const [i, c] of calls.entries()) {
    const dx = c.dx ?? `JA${i}ABC`;
    let entry = null;
    if (c.h !== undefined) {
      const request: ScoreRequest = { v: 1, call: c.user, grid: "EN52", band: "20m", mode: "FT8", keep: true, targets: [dx], ...(c.db != null && { snr: [c.db] }) };
      const estimates = c.h === null ? [] : [{ h: c.h, basis: c.basis ?? "own" }];
      // Under a form the copy keeps the inputs beside its scores, and p comes from them (src/intake.ts answerScore).
      const inputs = o.form && { at: c.t - 20, row: i + 1, window: "ready" as const, history: "ready" as const, of: { [base(dx)]: c.of ?? Array(10).fill(null) } };
      entry = (o.form ? scoreReply(request, c.t - 20, estimates, undefined, c.version ?? version, { form: o.form, inputs }) : scoreReply(request, c.t - 20, estimates, contact, c.version ?? version)).kept[0]!;
      notes.push({ id: i + 1, at: (c.t - 20) * 1000, note: { call: c.user, band: "20m", mode: "FT8", scores: [entry], ...(inputs && { inputs }) } });
    }
    const record = {
      v: 1, kind: "call", call: c.user, app: c.app ?? "osn-companion/0.2.3", t: c.t, band: "20m", mode: "FT8", me: "EN52", dx,
      snr: c.db ?? null, snrAge: 10, ntx: c.ntx ?? 3, init: c.init ?? "me", p: entry?.p ?? null, shown: entry?.show ?? false, ok: c.ok, logged: c.ok,
    };
    outcomes.push({ id: i + 1, at: (c.t + (c.delay ?? 30)) * 1000, from: c.marker ?? `m-${c.user}`, record });
  }
  const readAt = serverRead(outcomes, notes, version, o.size ?? SMALL);
  const to = o.to ?? readAt ?? Math.ceil((Math.max(...calls.map((c) => c.t + (c.delay ?? 30))) * 1000 + 1) / DAY_MS) * DAY_MS;
  return { outcomes, notes, readAt, read: readOf(outcomes, notes, version, to, START, o.size ?? SMALL) };
}

/** As src/outcomes.ts versionSize counts it: the calls and operators at midnight `m`. */
function sizeAt(outcomes: { at: number; record: { kind: string; t: number } }[], notes: unknown[], version: number, m: number) {
  const since = outcomes.filter((o) => o.record.kind === "call" && o.at >= START && o.at < m && o.record.t * 1000 < m && o.record.t * 1000 >= START);
  const { counted } = countCalls(since as never, notes as never, S0, undefined, version);
  return { calls: counted.length, operators: new Set(counted.map((a) => a.user)).size };
}
/**
 * As src/outcomes.ts checkReads finds it: the first midnight after START at which `size` holds
 * (at least `days` full UTC days, and the count), or null.
 */
function serverRead(outcomes: { at: number; record: { kind: string; t: number } }[], notes: unknown[], version: number, size: Size) {
  const met = (m: number) => {
    const s = sizeAt(outcomes, notes, version, m);
    return m >= START + size.days * DAY_MS && s.calls >= size.calls && s.operators >= size.operators;
  };
  for (let m = START + DAY_MS; m <= START + 56 * DAY_MS; m += DAY_MS) if (met(m)) return m;
  return null;
}

/** GET /v0/versions as the server would give it for this world. */
function versionsOf(w: { readAt: number | null; read: { version: number } }, doc: object = DOC, o: { read?: number | null; withdrawn?: string | null; undecided?: string | null } = {}) {
  const read = o.read === undefined ? w.readAt : o.read;
  return {
    attempts: 1,
    versions: [{
      version: w.read.version, hash: createHash("sha256").update(canonicalJson(doc)).digest("hex"), start: hourName(START), announced: new Date(START - 8 * DAY_MS).toISOString(),
      withdrawn: o.withdrawn ?? null, read: read === null ? null : hourName(read), undecided: o.undecided ?? null, params: doc,
    }],
  };
}

/** Each hour's blind salt, made up; the server's are random. */
const blindSalt = (hour: number) => createHash("sha256").update(`blind ${hour}`).digest("hex");
/** src/fingerprints.ts's blind, synchronously (a test below holds the two together). */
const blindOf = (salt: string, record: unknown, copy: unknown, marker: string) =>
  createHash("sha256").update(`${salt}\n${canonicalJson({ record, copy, marker })}`).digest("hex");

/**
 * As src/outcomes.ts builds a read: per stored hour, the rows of `version`, the others by
 * hash; with the owner's blind salts of the graded hours, as POST /v0/versions/read gives them,
 * and each midnight's count line, from `size`'s first day on, in the hour before it.
 */
function readOf(outcomes: ReturnType<typeof world>["outcomes"], notes: ReturnType<typeof world>["notes"], version: number, to: number, from = START, size: Size = SMALL) {
  const index = noteIndex(notes as never);
  const numbers = new Map<string, number>();
  const graded = [];
  for (let hour = from; hour < to; hour += HOUR_MS) {
    const rows: string[] = [], others: { version: number; row: string }[] = [];
    for (const o of outcomes.filter((x) => x.at >= hour && x.at < hour + HOUR_MS)) {
      const r = o.record as never as Parameters<typeof scoreFor>[1]["record"];
      const copy = scoreFor(index, { at: o.at, record: r });
      const v = copy ? (copy.version ?? 0) : r.t * 1000 >= START ? version : 0;
      if (!numbers.has(r.call)) numbers.set(r.call, 500 - numbers.size * 7);
      const row = gradingRow(publicPart(numbers.get(r.call)!, v, r, copy), blindOf(blindSalt(hour), r, copy, o.from));
      if (v === version) rows.push(row);
      else others.push({ version: v, row: `${o.id}` });
    }
    graded.push({ hour: hourName(hour), salt: "0".repeat(64), rows: rows.sort(), others, gone: [] as string[], line_salt: "0".repeat(64), lines: [] as string[] });
    const m = hour + HOUR_MS;
    if (m % DAY_MS === 0 && m >= START + size.days * DAY_MS) {
      const s = sizeAt(outcomes, notes, version, m);
      graded.at(-1)!.lines.push(midnightLine(version, hourName(m), ...(s.operators >= 5 ? [s.calls, s.operators] as const : [null, null] as const)));
    }
  }
  const salts = Object.fromEntries(graded.map((e) => [e.hour, blindSalt(Date.parse(e.hour))]));
  return { v: 1, version, from: hourName(from), to: hourName(to), until: hourName(to), at: hourName(to), graded, after: [], owner_only: { blind_salts: salts } };
}

/** `ops` operators, 40 calls each over 10 days, half contacts; p is `e` closer to the truth than a coin. */
function exact(skill: number, ops = 30): Call[] {
  return bySkill(Array(ops).fill(skill));
}
/** As `exact`, operator K{k+1}OP's score with its own edge `skills[k]` (negative: worse than a coin). */
function bySkill(skills: number[]): Call[] {
  const calls: Call[] = [];
  skills.forEach((skill, k) => {
    const op = k + 1;
    const e = 0.5 - Math.sqrt((1 - skill) / 4);
    for (let i = 0; i < 40; i++) {
      const y = Math.floor(i / 10) % 2 === 0; // two of each on every day
      calls.push({ user: `K${op}OP`, t: S0 + (i % 10) * 86400 + ((op * 3600) % 86400) + i, h: y ? 0.5 + e : 0.5 - e, ok: y });
    }
  });
  return calls;
}

function rng(seed: number) {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
/** Noisy made-up calls: contact follows a hidden chance; the score sees it, blurred; the dB a little. */
function noisy(seed = 3): Call[] {
  const rnd = rng(seed);
  const calls: Call[] = [];
  for (let op = 1; op <= 30; op++)
    for (let i = 0; i < 40; i++) {
      const q = 0.1 + 0.8 * rnd();
      const y = rnd() < q;
      const h = Math.min(0.99, Math.max(0.01, q + (rnd() - 0.5) * 0.5));
      calls.push({ user: `K${op}OP`, t: S0 + Math.floor(rnd() * 14) * 86400 + Math.floor(rnd() * 24) * 3600 + i, h, ok: y, db: Math.round(-20 + 20 * q + 10 * (rnd() - 0.5)) });
    }
  return calls;
}

const grade = async (w: ReturnType<typeof world>, o: Record<string, unknown> = {}) =>
  gradeVersion(w.read, { doc: DOC, versions: versionsOf(w, (o.doc as object) ?? DOC), outcomes: w.outcomes, notes: w.notes, resamples: 200, size: SMALL, ...o });

describe("grade-version: what is graded", { timeout: 120_000 }, () => {
  /**
   * The review's probe: 30 operators with 120 scored calls each, 5 of them with 30 unscored
   * calls first; and, beside them, every kind of record Gate 0 does not count. A grader that
   * caps before dropping the unscored grades 2,850, and gives coverage over the capped calls.
   */
  function probe(): Call[] {
    const calls: Call[] = [];
    for (let op = 1; op <= 30; op++)
      for (let i = 0; i < (op <= 5 ? 150 : 120); i++) {
        const t = S0 + i * 500 + op; // all on the first day, so the read is at the midnight after it
        calls.push({ user: `K${op}OP`, t, h: op <= 5 && i < 30 ? null : 0.3 + 0.4 * ((i * 7 + op) % 10) / 10, ok: (i + op) % 3 === 0, db: -10 });
      }
    const t = S0 + 5250;
    calls.push(
      { user: "K1OP", t: t + 1, h: 0.5, ok: true, ntx: 1 }, // one transmission
      { user: "K2OP", t: t + 2, h: 0.5, ok: true, init: "cq" }, // answering their own CQ
      { user: "K3OP", t: t + 3, h: 0.5, ok: true, app: "wsjt-x/2.7.0" }, // init rule not certain (decision 112)
      { user: "Q0TEST", t: t + 4, h: 0.5, ok: true }, { user: "Q0TEST", t: t + 5, h: 0.4, ok: false }, // the test callsign (stored as a base callsign)
      { user: "K4OP", t: t + 6, h: 0.5, ok: true, dx: "JA9DUP" }, { user: "K4OP", t: t + 6, h: 0.5, ok: false, dx: "JA9DUP" }, // decision 43
      { user: "K6OP", t: t + 7, ok: true }, // no copy
    );
    return calls;
  }

  it("grades exactly the calls src/gate0.ts counts on the same export, cap after the unscored are dropped, coverage uncapped", async () => {
    const w = world(probe());
    const r = await grade(w);
    const gate = countCalls(w.outcomes as never, w.notes as never, S0, undefined, 1);
    expect(gate.counted.length).toBe(3000);
    expect(r.calls).toBe(3000);
    expect(r.unscored).toBe(150);
    expect(r.coverage).toBeCloseTo(3600 / 3750, 12);
    expect(r.coverage).toBe(gate.attempts.length / (gate.attempts.length + gate.noScore));
    expect(r.operators).toBe(30);
    expect(r.capped).toBe(600);
  });

  it("refuses a read missing a counted call", async () => {
    const w = world(probe());
    // A row with a score, by an operator with fewer than 100 calls before it: a graded call.
    const e = w.read.graded.find((x) => x.rows.some((r) => JSON.parse(r).pub.p !== null))!;
    e.rows = e.rows.filter((r) => r !== e.rows.find((x) => JSON.parse(x).pub.p !== null));
    await expect(grade(w)).rejects.toThrow(/not in the read \(1 of them graded\)/);
  });

  it("refuses a read holding a row of the version that no record of the export makes", async () => {
    const w = world(probe());
    const e = w.read.graded.find((x) => x.rows.length > 0)!;
    const o = JSON.parse(e.rows[0]!);
    e.rows.push(canonicalJson({ blind: "f".repeat(64), pub: { ...o.pub, called: "ZZ9ZZZ" } }));
    await expect(grade(w)).rejects.toThrow(/rows of version 1 that no record of the export makes/);
  });

  it("refuses a read that numbers one operator twice", async () => {
    const w = world(probe());
    const e = w.read.graded.find((x) => x.rows.length > 1)!;
    const o = JSON.parse(e.rows[0]!);
    e.rows[0] = canonicalJson({ ...o, pub: { ...o.pub, op: 9999 } });
    await expect(grade(w)).rejects.toThrow(/does not number operators one to one/);
  });

  it("does not grade calls made before the start, even when stored after it under the version", async () => {
    const calls = probe();
    const r0 = await grade(world(calls));
    // 40 calls by five new operators, made an hour before the start, stored after it, their copies naming version 1.
    const early: Call[] = Array.from({ length: 40 }, (_, i) => ({ user: `N${i % 5}EW`, t: S0 - 3600 + i, h: 0.6, ok: i % 2 === 0, delay: 7200 }));
    const w = world([...calls, ...early]);
    expect(w.read.graded.flatMap((e) => e.rows).filter((x) => x.includes('"hour":"' + hourName(START - HOUR_MS))).length).toBe(40);
    const r = await grade(w);
    expect(r.calls).toBe(r0.calls);
    expect(r.operators).toBe(r0.operators);
  });

  it("neither grades nor expects a call made after the start but stored before it (the second review's Q1)", async () => {
    const calls = exact(0.1);
    const r0 = await grade(world(calls));
    // Made 2 minutes after the start, stored 1 minute before it (t 3 minutes ahead, within intake's 600 s).
    const r = await grade(world([...calls, { user: "K1OP", t: S0 + 120, h: 0.6, ok: true, delay: -180 }]));
    expect(r.calls).toBe(r0.calls);
    expect(r.graded).toEqual(r0.graded);
  });

  it("refuses when a copy's p does not come out again from its h, basis, dB and the version's numbers", async () => {
    const w = world(exact(0.1));
    (w.notes[5]!.note.scores[0] as { p: number }).p += 1e-9;
    // The read is rebuilt from the copies, as the server's chain would have it.
    const tampered = { ...w, read: readOf(w.outcomes, w.notes, 1, Date.parse(w.read.to)) };
    await expect(grade(tampered)).rejects.toThrow(/worked out again/);
  });

  it("grades at most 100 calls a day from one marker, by src/gate0.ts's own rule, and lists operators graded from more than one marker in a day", async () => {
    const calls = exact(0.1);
    // Operators 1 to 3 send through one marker; they make 12 calls on day 0 between them.
    const shared = calls.map((c) => (["K1OP", "K2OP", "K3OP"].includes(c.user) ? { ...c, marker: "shared" } : c));
    // 95 more calls on day 0 through that marker, by operator 4 (so operator 4 has two markers that day).
    const more: Call[] = Array.from({ length: 95 }, (_, i) => ({ user: "K4OP", t: S0 + 80000 + i, h: 0.6, ok: true, marker: "shared" }));
    const w = world([...shared, ...more]);
    const r = await grade(w);
    const to = Date.parse(w.read.to);
    const gate = countCalls(w.outcomes.filter((o) => o.at < to && o.record.t * 1000 < to) as never, w.notes as never, S0, undefined, 1);
    expect(r.calls).toBe(gate.graded.length);
    expect(r.markerCapped).toBe(gate.counted.length - gate.graded.length);
    expect(r.markerCapped).toBe(7);
    expect(r.manyMarkers.length).toBe(1);
    expect(typeof r.manyMarkers[0].op).toBe("number");
  });

  it("counts records whose p or shown differs from their copy, per operator, and grades them by the copy", async () => {
    const w = world(exact(0.1));
    const r0 = await grade(w);
    for (const o of w.outcomes.slice(0, 3)) o.record.p = 0.123;
    // As stored, and so as hashed: the read is built from these records.
    w.read = readOf(w.outcomes, w.notes, 1, Date.parse(w.read.to));
    const r = await grade(w);
    expect(r.margin).toBe(r0.margin);
    expect(Object.values(r.disagree as Record<string, number>)).toEqual([3]);
  });

  it("gives the SHA-256 of each graded row", async () => {
    const w = world(exact(0.1));
    const r = await grade(w);
    expect(r.graded.length).toBe(r.calls);
    expect(new Set(r.graded).size).toBe(r.calls);
    expect(r.graded.every((h: string) => /^[0-9a-f]{64}$/.test(h))).toBe(true);
  });

  it("binds the export's private fields to the chain through each row's blind (D3)", async () => {
    const w = world(exact(0.1));
    // The test's blind is the server's.
    const o = w.outcomes[0]!, copy = scoreFor(noteIndex(w.notes as never), o as never);
    expect(blindOf("ab".repeat(32), o.record, copy, o.from)).toBe(await blind("ab".repeat(32), o.record as never, copy, o.from));
    expect((await grade(w)).verdict).toBe("pass");
    // Each of these changes nothing published, so only the blind can show it.
    const changes: [string, (r: Record<string, unknown>, o: { from: string }) => void][] = [
      ["init", (r) => (r.init = "cq")], ["app", (r) => (r.app = "nexus/1.25.0")], ["ntx", (r) => (r.ntx = 1)],
      ["logged", (r) => (r.logged = !r.logged)], ["exact time", (r) => (r.t = (r.t as number) + 1)], ["marker", (_r, o) => (o.from = "elsewhere")],
    ];
    for (const [what, change] of changes) {
      const v = world(exact(0.1));
      for (const x of v.outcomes.slice(0, 3)) change(x.record as never, x);
      await expect(grade(v), what).rejects.toThrow(/the read and the export disagree/);
    }
  });

  it("refuses a read without the owner's blind salts, or missing one of its hours", async () => {
    const w = world(exact(0.1));
    const { owner_only: _o, ...published } = w.read;
    await expect(grade({ ...w, read: published as never })).rejects.toThrow(/blind salts/);
    const salts = { ...w.read.owner_only.blind_salts };
    delete salts[w.read.graded.find((e) => e.rows.length)!.hour];
    await expect(grade({ ...w, read: { ...w.read, owner_only: { blind_salts: salts } } })).rejects.toThrow(/blind salt/);
  });

  it("refuses a read whose version is not a whole number", async () => {
    const w = world(exact(0.1));
    await expect(grade({ ...w, read: { ...w.read, version: "1" as never } })).rejects.toThrow(/whole number/);
  });
});

/**
 * Score version 1 (decision 153): a form takes the contact step's place, and each copy's p comes
 * from the inputs kept beside it. The made-up form and rows are test/score-form-golden.json's, a
 * fit by the frozen test's own Python; each row's `pModel` is scikit-learn's p, rounded to 6 places.
 */
describe("grade-version: a version with a form (decision 153)", { timeout: 120_000 }, () => {
  // Version 1's form keeps no p while the called stations' history cannot be read (decision 226 (c)).
  const FORM = { ...formGolden.form, needsHistory: true } as unknown as Form;
  const FORM_DOC = { form: FORM, hearsYou: {}, baseline: { rate: 0.45, snr: { a: -0.3, b: 0.4, none: 0.4 } } };
  type Row = (typeof formGolden.rows)[number];
  /** `ops` operators, 40 calls each over 10 days, call k on golden row k; contact drawn at the row's Python p. */
  function formCalls(ops = 30, seed = 7): { calls: Call[]; rowOf: Row[] } {
    const rnd = rng(seed);
    const calls: Call[] = [], rowOf: Row[] = [];
    for (let op = 1; op <= ops; op++)
      for (let i = 0; i < 40; i++) {
        const row = formGolden.rows[calls.length % formGolden.rows.length]!;
        calls.push({ user: `K${op}OP`, t: S0 + (i % 10) * 86400 + ((op * 3600) % 86400) + i, h: row.h, basis: row.basis as "own" | "area", db: row.snr, of: row.of, ok: rnd() < row.pModel });
        rowOf.push(row);
      }
    return { calls, rowOf };
  }
  const gradeForm = (w: ReturnType<typeof world>, o: Record<string, unknown> = {}) => grade(w, { doc: FORM_DOC, versions: versionsOf(w, FORM_DOC), ...o });
  /** The note of call `i` (each call has its own copy), and the read rebuilt from the copies, as the server's chain would have it. */
  const noteOf = (w: ReturnType<typeof world>, i: number) => w.notes[i]!.note as { scores: { p: number | null; h: number | null }[]; inputs: { window: string; history: string; of: Record<string, (number | null)[]> } };
  const reread = (w: ReturnType<typeof world>) => ({ ...w, read: readOf(w.outcomes, w.notes, 1, Date.parse(w.read.to)) });

  it("grades by the copy's p, which is the frozen Python's on the same made-up rows, and judges it as today's versions", async () => {
    const { calls, rowOf } = formCalls();
    const w = world(calls, { form: FORM });
    const r = await gradeForm(w);
    expect(r.unscored).toBe(0);
    // Every graded call's p is the Python's, to the last digit served.
    const g = gradedCalls(w.read, { doc: FORM_DOC, outcomes: w.outcomes, notes: w.notes, rule: await loadFormRule() });
    expect(g.calls.length).toBe(r.calls);
    const graded = new Set(w.outcomes.filter((o) => o.record.t * 1000 < Date.parse(w.read.to)).map((o) => o.id - 1));
    expect(graded.size).toBe(r.calls);
    const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);
    expect(sorted(g.calls.map((c: { p: number }) => c.p))).toEqual(sorted([...graded].map((i) => rowOf[i]!.pModel)));
    // The score's Brier is the Python's p graded: per operator, then the mean over operators.
    const byOp = new Map<string, number[]>();
    for (const i of graded) (byOp.get(calls[i]!.user) ?? byOp.set(calls[i]!.user, []).get(calls[i]!.user)!).push((rowOf[i]!.pModel - +calls[i]!.ok) ** 2);
    const brier = [...byOp.values()].reduce((s, xs) => s + xs.reduce((a, b) => a + b, 0) / xs.length, 0) / byOp.size;
    for (const b of [r.baselines.today, r.baselines.pastOnly]) {
      expect(b.scoreBrier).toBeCloseTo(brier, 12);
      expect(b.skill).toBeCloseTo(1 - brier / b.baselineBrier, 12);
    }
    // The baselines do not look at the score: the same calls under a contact step, with the same past-only numbers, have the same ones.
    const doc = { ...DOC, baseline: FORM_DOC.baseline };
    const today = world(calls.map(({ basis: _b, of: _o, ...c }) => c));
    const r0 = await grade(today, { doc, versions: versionsOf(today, doc) });
    expect(r0.calls).toBe(r.calls);
    for (const way of ["today", "pastOnly"] as const) {
      expect(r.baselines[way].rule).toBe(r0.baselines[way].rule);
      expect(r.baselines[way].baselineBrier).toBe(r0.baselines[way].baselineBrier);
    }
  });

  it("refuses a copy whose p does not come out again, at 6 places, from its kept inputs under the version's form", async () => {
    const { calls } = formCalls();
    const fresh = () => world(calls, { form: FORM });
    expect((await gradeForm(fresh())).verdict).toMatch(/pass|fail/);
    // The p moved in its 6th place.
    const moved = fresh();
    noteOf(moved, 5).scores[0]!.p! += 1e-6;
    await expect(gradeForm(reread(moved))).rejects.toThrow(/^1 graded calls' p does not come out the same, to the form's 6 places, when worked out again from the copy's kept inputs/);
    // An input changed, the p left: the called station had not reported the operator after all.
    const input = fresh();
    const of = Object.values(noteOf(input, 7).inputs.of)[0]!;
    expect(of[3]).toBe(1);
    of[3] = 0;
    await expect(gradeForm(input)).rejects.toThrow(/worked out again/);
    // No inputs kept at all (call 8, on a day before the read; call 9 is on the read's day).
    const none = fresh();
    delete (noteOf(none, 8) as { inputs?: unknown }).inputs;
    await expect(gradeForm(none)).rejects.toThrow(/worked out again/);
    // A p where the rule gives none (decision 226 (c)): the window was not ready.
    const cold = fresh();
    noteOf(cold, 11).inputs.window = "cold";
    await expect(gradeForm(cold)).rejects.toThrow(/worked out again/);
  });

  it("counts a copy with no p under a form, and why, against coverage, as today", async () => {
    const { calls } = formCalls();
    const all = await gradeForm(world(calls, { form: FORM }));
    // Ten calls of one operator, on days before the read, whose copies the server gave no p (an unready window): not graded, unscored.
    const w = world(calls, { form: FORM });
    for (const i of [0, 1, 2, 3, 4, 5, 6, 7, 8, 10]) {
      const n = noteOf(w, i);
      n.inputs.window = "stale";
      Object.assign(n.scores[0]!, { p: null, why: "window: stale" });
      (w.outcomes[i]!.record as { p: number | null }).p = null;
    }
    const r = await gradeForm(reread(w));
    expect(r.unscored).toBe(10);
    expect(r.calls).toBeLessThan(all.calls);
  });

  it("counts a copy whose history was filling, and so has no p, as unscored (decision 227 (a))", async () => {
    const { calls } = formCalls();
    const w = world(calls, { form: FORM });
    for (const i of [0, 1, 2]) {
      const n = noteOf(w, i);
      n.inputs.history = "filling";
      Object.assign(n.scores[0]!, { p: null, why: "history: filling" });
      (w.outcomes[i]!.record as { p: number | null }).p = null;
    }
    const r = await gradeForm(reread(w));
    expect(r.unscored).toBe(3);
  });

  it("refuses a copy with a p though its history was filling", async () => {
    const { calls } = formCalls();
    const w = world(calls, { form: FORM });
    noteOf(w, 4).inputs.history = "filling";
    await expect(gradeForm(w)).rejects.toThrow(/^1 graded calls' p does not come out the same/);
  });

  it("refuses a copy with no h that carries a p, though the rule would give that p from the medians", async () => {
    const { calls } = formCalls();
    const w = world(calls, { form: FORM });
    const n = noteOf(w, 6), s = n.scores[0]!, rule = await loadFormRule();
    s.h = null;
    s.p = rule.formP(FORM, rule.inputsOf(s, n.inputs));
    expect(typeof s.p).toBe("number");
    (w.outcomes[6]!.record as { p: number | null }).p = s.p;
    await expect(gradeForm(reread(w))).rejects.toThrow(/^1 graded calls' p does not come out the same/);
  });

  it("refuses a copy with no p where the version's form gives one", async () => {
    const { calls } = formCalls();
    const w = world(calls, { form: FORM });
    Object.assign(noteOf(w, 3).scores[0]!, { p: null, why: "window: stale" });
    (w.outcomes[3]!.record as { p: number | null }).p = null;
    await expect(gradeForm(reread(w))).rejects.toThrow(/^1 copies of version 1 have no p where the version's form gives one/);
  });

  it("refuses params with both a contact step and a form, or neither", async () => {
    const w = world(formCalls().calls, { form: FORM });
    const both = { ...FORM_DOC, contact: CONTACT };
    await expect(gradeForm(w, { doc: both, versions: versionsOf(w, both) })).rejects.toThrow(/contact step or a form, not both/);
    const neither = { hearsYou: {}, baseline: FORM_DOC.baseline };
    await expect(gradeForm(w, { doc: neither, versions: versionsOf(w, neither) })).rejects.toThrow(/contact step or form/);
  });

  it("grades a form version from the command line, under plain Node", () => {
    const { calls } = formCalls(150, 9);
    const w = world(calls, { form: FORM, size: SIZE });
    const dir = mkdtempSync(join(tmpdir(), "grade-form-cli-"));
    for (const [name, v] of Object.entries({ read: w.read, doc: FORM_DOC, outcomes: w.outcomes, scores: w.notes, versions: versionsOf(w, FORM_DOC) })) writeFileSync(join(dir, `${name}.json`), JSON.stringify(v));
    const file = (name: string) => join(dir, `${name}.json`);
    const out = spawnSync(process.execPath, ["tools/grade-version.mjs", file("read"), file("doc"), "--outcomes", file("outcomes"), "--scores", file("scores"), "--versions", file("versions"), "--resamples", "200"], { encoding: "utf8", timeout: 60_000 });
    expect([out.status, out.stderr]).toEqual([0, ""]);
    expect(out.stdout).toMatch(/version 1: 3000 counted calls/);
    expect(out.stdout).toMatch(/practice only: not a verdict \(no --chain\): (pass|fail)/);
    // A copy that does not come out again stops it.
    noteOf(w, 3).scores[0]!.p! += 1e-6;
    writeFileSync(file("scores"), JSON.stringify(w.notes));
    writeFileSync(file("read"), JSON.stringify(readOf(w.outcomes, w.notes, 1, Date.parse(w.read.to), START, SIZE)));
    const bad = spawnSync(process.execPath, ["tools/grade-version.mjs", file("read"), file("doc"), "--outcomes", file("outcomes"), "--scores", file("scores"), "--versions", file("versions"), "--resamples", "200"], { encoding: "utf8", timeout: 60_000 });
    expect([bad.status, bad.stderr]).toEqual([1, expect.stringMatching(/p does not come out the same/)]);
  });
});

describe("grade-version: the read's window and hash, against GET /v0/versions", { timeout: 120_000 }, () => {
  // The second review's probe: 45 operators, so that a read cut short still has the size.
  const big = () => world(exact(0.1, 45));

  it("grades a read that starts at the version's start and ends at its read", async () => {
    const w = big();
    expect(w.readAt).not.toBeNull();
    expect(Date.parse(w.read.to)).toBe(w.readAt);
    expect((await grade(w)).verdict).toBe("pass");
  });

  it("refuses a read re-cut to start two days late", async () => {
    const w = big();
    const versions = versionsOf(w);
    w.read = readOf(w.outcomes, w.notes, 1, w.readAt!, START + 2 * DAY_MS);
    await expect(grade(w, { versions })).rejects.toThrow(/version 1 starts/);
  });

  it("refuses a read cut to end before the version's read", async () => {
    const w = big();
    const versions = versionsOf(w);
    w.read = readOf(w.outcomes, w.notes, 1, w.readAt! - 3 * DAY_MS);
    await expect(grade(w, { versions })).rejects.toThrow(/was read at/);
  });

  it("refuses when the size is not met at the listed read", async () => {
    const w = big();
    const early = w.readAt! - 3 * DAY_MS;
    w.read = readOf(w.outcomes, w.notes, 1, early);
    await expect(grade(w, { versions: versionsOf(w, DOC, { read: early }) })).rejects.toThrow(/not met at the read/);
  });

  it("refuses when the size was already met at the midnight before the listed read", async () => {
    const w = big();
    const late = w.readAt! + DAY_MS;
    w.read = readOf(w.outcomes, w.notes, 1, late);
    await expect(grade(w, { versions: versionsOf(w, DOC, { read: late }) })).rejects.toThrow(/already met at the midnight/);
  });

  it("refuses params whose hash is not the announced one", async () => {
    const w = big();
    const other = { ...DOC, baseline: { ...DOC.baseline, rate: 0.4 } };
    await expect(grade(w, { doc: other, versions: versionsOf(w, DOC) })).rejects.toThrow(/not version 1's announced hash/);
  });

  it("refuses a withdrawn version, one with no read, one not listed, and no list at all", async () => {
    const w = big();
    await expect(grade(w, { versions: versionsOf(w, DOC, { withdrawn: hourName(START) }) })).rejects.toThrow(/withdrawn/);
    await expect(grade(w, { versions: versionsOf(w, DOC, { read: null }) })).rejects.toThrow(/has no read/);
    await expect(grade({ ...w, read: { ...w.read, version: 2 } }, { versions: versionsOf(w) })).rejects.toThrow(/not in the versions list/);
    await expect(grade(w, { versions: undefined })).rejects.toThrow(/not in the versions list/);
  });
});

describe("grade-version: each count line against the export", { timeout: 120_000 }, () => {
  /** The world of 45 operators, read at its first midnight with 1,000 calls, with one line rewritten. */
  async function rewritten(back: number, change: (l: { calls: number; operators: number | null }) => object) {
    const w = world(exact(0.1, 45));
    const e = w.read.graded.at(-1 - 24 * back)!, l = JSON.parse(e.lines[0]!);
    e.lines[0] = canonicalJson({ ...l, ...change(l) });
    return grade(w);
  }

  it("with no removal near, stops at a line that is one call or one operator off, either way", async () => {
    expect((await rewritten(0, () => ({}))).verdict).toBe("pass");
    for (const back of [0, 1]) {
      for (const change of [(l: { calls: number }) => ({ calls: l.calls + 1 }), (l: { calls: number }) => ({ calls: l.calls - 1 }), () => ({ operators: 46 }), () => ({ operators: 44 }), () => ({ calls: null, operators: null })]) {
        await expect(rewritten(back, change as never), `${back} ${change}`).rejects.toThrow(/cannot be right|size is not met/);
      }
    }
  });

  it("takes the rows removed since as in the count or not, and the calls of an operator put back too", async () => {
    const w = world(exact(0.1, 45));
    const last = w.read.graded.at(-1)!, true14 = JSON.parse(last.lines[0]!);
    // Two rows removed since: up to two more calls, from up to two more operators, not three.
    w.read.graded[3]!.gone.push("a".repeat(64), "b".repeat(64));
    const line = (x: object) => { last.lines[0] = canonicalJson({ ...true14, ...x }); return grade(w); };
    await line({ calls: true14.calls + 2, operators: 47 });
    await expect(line({ calls: true14.calls + 3 })).rejects.toThrow(/cannot be right/);
    await expect(line({ operators: 48 })).rejects.toThrow(/cannot be right/);
    // One of K1OP's rows removed when the line was written: all of that operator's calls may have been out, and no other's.
    const row = w.read.graded.flatMap((e) => e.rows).find((r) => JSON.parse(r).pub.op === 500 && JSON.parse(r).pub.called !== null)!;
    const sha = (t: string) => createHash("sha256").update(t).digest("hex");
    const named = (kind: string) => canonicalJson({ hour: hourName(START), [kind]: sha(`1\n${sha(row)}`) });
    w.read.graded.at(-30)!.lines.push(named("removed"));
    const own = w.outcomes.filter((o) => o.record.call === w.outcomes[0]!.record.call && o.record.t * 1000 < Date.parse(w.read.to)).length;
    await line({ calls: true14.calls - own, operators: 44 });
    await expect(line({ calls: true14.calls - own - 1, operators: 44 })).rejects.toThrow(/cannot be right/);
    await expect(line({ calls: true14.calls - own, operators: 43 })).rejects.toThrow(/cannot be right/);
    // Put back before the line's hour, it was in; removed in that hour or later, too.
    w.read.graded.at(-28)!.lines.push(named("restored"));
    last.lines.push(named("removed"));
    await expect(line({ calls: true14.calls - own, operators: 44 })).rejects.toThrow(/cannot be right/);
  });
});

describe("grade-version: the verdict", { timeout: 120_000 }, () => {
  it(`passes at a margin just over ${BAR * 100}% and fails just under it`, async () => {
    const over = await grade(world(exact(BAR + 0.001)));
    const under = await grade(world(exact(BAR - 0.001)));
    for (const r of [over, under]) {
      // Read at the midnight before the last day: 36 of each operator's 40 calls.
      expect(r.calls).toBe(1080);
      expect(r.operators).toBe(30);
      for (const b of [r.baselines.today, r.baselines.pastOnly]) {
        expect(b.lower.operators).toBeGreaterThan(0);
        expect(b.lower.days).toBeGreaterThan(0);
      }
    }
    expect(over.margin).toBeCloseTo(BAR + 0.001, 9);
    expect(under.margin).toBeCloseTo(BAR - 0.001, 9);
    expect(over.verdict).toBe("pass");
    expect(under.verdict).toBe("fail");
    expect(under.reasons.join(" ")).toMatch(/6\.0% is needed/);
  });

  it("judges the margin over the stricter baseline, and fails when one baseline is not beaten", async () => {
    // The past-only rate is off (0.3 against a true 0.5), so today's way is the stricter.
    const off = { ...DOC, baseline: { rate: 0.3, snr: { a: 0, b: 0, none: 0.3 } } };
    const r = await grade(world(exact(0.08)), { doc: off });
    expect(r.stricter).toBe("today");
    expect(r.baselines.pastOnly.skill).toBeGreaterThan(r.baselines.today.skill);
    expect(r.margin).toBe(r.baselines.today.skill);
    expect(r.verdict).toBe("pass");
    // A flat 0.45 beats the off past-only rate by about 13% but loses to today's 0.5.
    const one = await grade(world(exact(0.08).map((x) => ({ ...x, h: 0.45 }))), { doc: off });
    expect(one.baselines.pastOnly.skill).toBeGreaterThan(0.1);
    expect(one.baselines.today.skill).toBeLessThan(0);
    expect(one.verdict).toBe("fail");
  });

  it("fails a read that passes with operators redrawn but not with days redrawn", async () => {
    // Every contact on even days, none on odd ones: against a past-only rate of 0.3 the gain
    // swings by day, the same for every operator.
    const days = exact(0.08).map((x) => ({ ...x, ok: Math.floor((x.t - S0) / 86400) % 2 === 0 }));
    const fixed = days.map((x) => ({ ...x, h: x.ok ? 0.9 : 0.6 }));
    const r = await grade(world(fixed), { doc: { ...DOC, baseline: { rate: 0.3, snr: { a: 0, b: 0, none: 0.3 } } } });
    expect(r.baselines.pastOnly.skill).toBeGreaterThan(BAR);
    expect(r.baselines.pastOnly.lower.operators).toBeGreaterThan(0);
    expect(r.baselines.pastOnly.lower.days).toBeLessThan(0);
    expect(r.verdict).toBe("fail");
    expect(r.reasons.join(" ")).toMatch(/past-only baseline the 95% lower bound/);
  });

  it("judges the 6% bar once, on every operator: with one taken out only the lower bounds must stay above zero (decision 29, 2026-12-07)", async () => {
    // One operator's score is perfect, 29 have a faint 4% edge: 7.2% on every operator, 4.0%
    // with the perfect one out, under the bar but a gain still sure under both bootstraps.
    const r = await grade(world(bySkill([1, ...Array(29).fill(0.04)])));
    expect(r.margin).toBeGreaterThan(BAR);
    expect(r.leaveOneOut.worst.lower).toBeGreaterThan(0);
    expect(r.leaveOneOut.pass).toBe(true);
    // The 29 alone: under the bar, so the old rule, the bar again with each one out, failed it.
    const rest = await grade(world(bySkill(Array(29).fill(0.04))));
    expect(rest.margin).toBeCloseTo(0.04, 9);
    expect(rest.reasons).toEqual(["the score is 4.0% better than today's baseline (contact rate); 6.0% is needed", "the score is 4.0% better than the past-only baseline (contact rate); 6.0% is needed"]);
    expect(r.reasons).toEqual([]);
    expect(r.verdict).toBe("pass");
  });

  it("fails when one operator carries the gain: with it taken out a lower bound is not above zero (decision 29)", async () => {
    // One operator's score is perfect, 29 have an 8% edge, and one is far worse than a coin
    // (-100%): 7.5% on every operator with a sure gain; with the perfect one out, the gain is
    // no longer sure (operators redrawn).
    const r = await grade(world(bySkill([1, ...Array(29).fill(0.08), -1])));
    for (const b of [r.baselines.today, r.baselines.pastOnly]) {
      expect(b.skill).toBeGreaterThan(BAR);
      expect(Math.min(b.lower.operators, b.lower.days)).toBeGreaterThan(0);
    }
    expect(r.leaveOneOut.worst.margin).toBeCloseTo((29 * 0.08 - 1) / 30, 9);
    expect(r.leaveOneOut.pass).toBe(false);
    expect(r.leaveOneOut.worst.lower).toBeLessThanOrEqual(0);
    expect(r.verdict).toBe("fail");
    expect(r.reasons).toEqual([`it does not pass with operator ${r.leaveOneOut.worst.op} taken out`]);
  });

  // Decision 29 asks every lower bound to stay above zero with one operator out: two
  // baselines, each with two bootstraps. Each test below makes exactly one of the four fail,
  // so a leave-one-out that skipped any one of them would pass the read.
  const four = (r: Awaited<ReturnType<typeof grade>>) => ({
    todayOperators: r.baselines.today.lower.operators, todayDays: r.baselines.today.lower.days,
    pastOperators: r.baselines.pastOnly.lower.operators, pastDays: r.baselines.pastOnly.lower.days,
  });
  /** As `exact`, but every call a contact on even days and none on odd: p is `even` or `odd`. */
  const byDay = (even: number, odd: number) => exact(0.08).map((x) => {
    const ok = Math.floor((x.t - S0) / 86400) % 2 === 0;
    return { ...x, ok, h: ok ? even : odd };
  });
  const off = (rate: number, snr = { a: 0, b: 0, none: rate }) => ({ ...DOC, baseline: { rate, snr } });

  it("checks the operators-redrawn bound against today's baseline with one operator out", async () => {
    // The carried read above, with the past-only rate off (0.3 against a true 0.5): every
    // operator's gain against it is 0.04 higher, so with the perfect operator out only
    // today's bound with operators redrawn falls to zero or below.
    const calls = bySkill([1, ...Array(29).fill(0.08), -1]);
    const out = four(await grade(world(calls.filter((x) => x.user !== "K1OP")), { doc: off(0.3) }));
    expect(out.todayOperators).toBeLessThanOrEqual(0);
    for (const b of [out.todayDays, out.pastOperators, out.pastDays]) expect(b).toBeGreaterThan(0);
    const r = await grade(world(calls), { doc: off(0.3) });
    expect(Object.values(four(r)).every((b) => b > 0)).toBe(true);
    expect(r.leaveOneOut.pass).toBe(false);
    expect(r.reasons).toEqual([`it does not pass with operator ${r.leaveOneOut.worst.op} taken out`]);
  });

  it("checks the operators-redrawn bound against the past-only baseline with one operator out", async () => {
    // Every operator has a 7% edge over a coin. One operator's dB tells its outcome, and only
    // the past-only rule reads dB that way (today's has no other operator's dB to fit), so
    // against the past-only baseline that operator alone loses: the mean gain stays above
    // zero, but not once operators are redrawn.
    const calls = bySkill(Array(30).fill(0.07)).map((x) => (x.user === "K1OP" ? { ...x, db: x.ok ? 20 : -20 } : x));
    const r = await grade(world(calls), { doc: off(0.5, { a: 0, b: 10, none: 0.5 }) });
    const b = four(r);
    expect(b.pastOperators).toBeLessThanOrEqual(0);
    for (const x of [b.todayOperators, b.todayDays, b.pastDays]) expect(x).toBeGreaterThan(0);
    expect(r.leaveOneOut.pass).toBe(false);
  });

  it("checks the days-redrawn bound against today's baseline with one operator out", async () => {
    // Contacts on even days only, and p set so the Brier gain over the past-only rate of 0.3
    // is 0.08 on every day; over today's rate (5/9, from the 9 graded days) the gain swings
    // by day, the same for every operator.
    const r = await grade(world(byDay(0.36, 0.1)), { doc: off(0.3) });
    const b = four(r);
    expect(b.todayDays).toBeLessThanOrEqual(0);
    for (const x of [b.todayOperators, b.pastOperators, b.pastDays]) expect(x).toBeGreaterThan(0);
    expect(r.leaveOneOut.pass).toBe(false);
  });

  it("checks the days-redrawn bound against the past-only baseline with one operator out", async () => {
    // As above, with p set so the Brier gain over today's rate is about 0.02 on every day,
    // and the gain over the past-only rate swings by day.
    const r = await grade(world(byDay(0.58, 0.54)), { doc: off(0.3) });
    const b = four(r);
    expect(b.pastDays).toBeLessThanOrEqual(0);
    for (const x of [b.todayOperators, b.todayDays, b.pastOperators]) expect(x).toBeGreaterThan(0);
    expect(r.leaveOneOut.pass).toBe(false);
  });

  it("tests the size before the marker cap, as the server does, and grades the calls left after it (D2)", async () => {
    // 1,080 counted calls from 30 operators at the read, all through one marker: 100 a day after the cap, 900 from 25 in all.
    const w = world(exact(0.1).map((c) => ({ ...c, marker: "club" })));
    const r = await grade(w);
    expect([r.counted, r.calls, r.operators, r.markerCapped]).toEqual([1080, 900, 25, 180]);
    expect(["pass", "fail"]).toContain(r.verdict);
  });

  it("counts the size as the server does since D1: a record stored before the start makes no size", async () => {
    // 25 operators, 1,000 calls, one of them made after the start but stored before it: neither the server nor the grader counts it.
    const calls = exact(0.1, 25);
    calls.pop();
    const w = world([...calls, { user: "K25OP", t: S0 + 120, h: 0.6, ok: true, delay: -180 }]);
    expect(w.readAt).toBeNull();
    const at = START + 10 * DAY_MS;
    w.read = readOf(w.outcomes, w.notes, 1, at);
    await expect(grade(w, { versions: versionsOf(w, DOC, { read: at }) })).rejects.toThrow(/not met at the read/);
  });

  it("grades nothing short of decision 13's size: such a version has no read", async () => {
    const w = world(exact(0.1).filter((x) => Number(x.user.slice(1, -2)) <= 24));
    expect(w.readAt).toBeNull();
    await expect(grade(w)).rejects.toThrow(/has no read/);
  });

  it("gives the same bootstrap for the same seed, and another for another seed", async () => {
    const w = world(noisy());
    const a = await grade(w, { resamples: 300, seed: 7 });
    const b = await grade(w, { resamples: 300, seed: 7 });
    const c = await grade(w, { resamples: 300, seed: 8 });
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    expect(c.baselines.today.skill).toBe(a.baselines.today.skill);
    expect(c.baselines.today.lower.days).not.toBe(a.baselines.today.lower.days);
    expect(c.baselines.today.lower.operators).not.toBe(a.baselines.today.lower.operators);
  });

  it("counts a call without a score against coverage, and fails under 80%", async () => {
    const calls = exact(0.1, 40).map((x, i) => (i % 4 === 0 ? { ...x, h: null } : x));
    const r = await grade(world(calls));
    // Read at the midnight before the last day, with 26 scored of each operator's 36 calls.
    expect(r.coverage).toBeCloseTo(26 / 36, 9);
    expect(r.verdict).toBe("fail");
    expect(r.reasons.join(" ")).toMatch(/80/);
  });

  it("prints no verdict without --chain", () => {
    // The command line grades at decision 151's size: 150 operators, 3,000 calls, 600 a day here.
    const w = world(exact(0.1, 150), { size: SIZE });
    expect(w.readAt).toBe(START + 5 * DAY_MS);
    const dir = mkdtempSync(join(tmpdir(), "grade-"));
    for (const [name, v] of Object.entries({ read: w.read, doc: DOC, outcomes: w.outcomes, scores: w.notes, versions: versionsOf(w) })) writeFileSync(join(dir, `${name}.json`), JSON.stringify(v));
    const files = [join(dir, "read.json"), join(dir, "doc.json"), "--outcomes", join(dir, "outcomes.json"), "--scores", join(dir, "scores.json"), "--resamples", "50"];
    // Without the versions list nothing is graded.
    expect(spawnSync(process.execPath, ["tools/grade-version.mjs", ...files], { encoding: "utf8" }).status).toBe(2);
    const out = spawnSync(process.execPath, ["tools/grade-version.mjs", ...files, "--versions", join(dir, "versions.json")], { encoding: "utf8" });
    expect(out.status).toBe(0);
    expect(out.stdout).toContain(`from ${w.read.from} to ${w.read.to}`);
    expect(out.stdout).toMatch(/practice only: not a verdict/);
    expect(out.stdout).not.toMatch(/VERDICT/);
  });
});

describe("decision 151's read, as decision 242 changed it: 3 full UTC days, 3,000 counted calls, 150 operators", { timeout: 120_000 }, () => {
  /** `ops` operators from K{from+1}OP, `each` calls apiece, all on the UTC day `day` after START. */
  function crowd(ops: number, each: number, day = 0, from = 0): Call[] {
    const calls: Call[] = [];
    for (let k = from; k < from + ops; k++)
      for (let i = 0; i < each; i++) calls.push({ user: `K${k + 1}OP`, t: S0 + day * 86400 + k * 300 + i, h: 0.6, ok: i % 2 === 0 });
    return calls;
  }
  /** checkRead on an honest server's lines for `calls`, with the version listed as read at `at`. */
  function check(calls: Call[], at: number) {
    const w = world(calls, { size: SIZE, to: at });
    return () => checkRead(w.read, versionsOf(w, DOC, { read: at }), DOC);
  }

  it("is the server's size, and the grader's default", async () => {
    expect(SIZE).toEqual({ calls: 3000, operators: 150, days: 3 });
    expect([MIN_ATTEMPTS, MIN_USERS, READ_FROM_MS]).toEqual([SIZE.calls, SIZE.operators, SIZE.days * DAY_MS]);
    expect(READ_BY_MS).toBe(56 * DAY_MS);
    // A world the old size reads at its first midnight: graded with no size given, it is refused.
    const w = world(crowd(30, 40));
    expect(w.readAt).toBe(START + DAY_MS);
    await expect(gradeVersion(w.read, { doc: DOC, versions: versionsOf(w), outcomes: w.outcomes, notes: w.notes, resamples: 50 })).rejects.toThrow(/not at a midnight from 3/);
  });

  it("reads 150 operators' 3,000 calls of the first day at the 3rd midnight, not before", () => {
    const calls = crowd(150, 20);
    expect(world(calls, { size: SIZE }).readAt).toBe(START + 3 * DAY_MS);
    // The size is met at every midnight from the first; the midnight before the read is 2 days on, so not "already met".
    expect(check(calls, START + 3 * DAY_MS)).not.toThrow();
    expect(check(calls, START + 2 * DAY_MS)).toThrow(/not at a midnight from 3/);
    expect(check(calls, START + 4 * DAY_MS)).toThrow(/already met at the midnight/);
  });

  it("does not read 2,999 calls at 3 days", () => {
    const calls = crowd(150, 20);
    calls.pop();
    expect(world(calls, { size: SIZE }).readAt).toBeNull();
    expect(check(calls, START + 3 * DAY_MS)).toThrow(/not met at the read/);
  });

  it("does not read 149 operators, however many calls", () => {
    const calls = crowd(149, 30);
    expect(world(calls, { size: SIZE }).readAt).toBeNull();
    expect(check(calls, START + 3 * DAY_MS)).toThrow(/not met at the read/);
  });

  it("reads at the first midnight at which all hold, after the 3rd", () => {
    // 140 operators on day 0; the 10 more come on day 20.
    const calls = [...crowd(140, 20), ...crowd(10, 20, 20, 140)];
    expect(world(calls, { size: SIZE }).readAt).toBe(START + 21 * DAY_MS);
    expect(check(calls, START + 21 * DAY_MS)).not.toThrow();
    expect(check(calls, START + 20 * DAY_MS)).toThrow(/not met at the read/);
  });

  it("grades no version undecided at eight weeks", async () => {
    const calls = crowd(149, 30);
    const w = world(calls, { size: SIZE, to: START + 56 * DAY_MS });
    const versions = versionsOf(w, DOC, { read: null, undecided: hourName(START + 56 * DAY_MS) });
    await expect(gradeVersion(w.read, { doc: DOC, versions, outcomes: w.outcomes, notes: w.notes, resamples: 50 })).rejects.toThrow(/has no read \(undecided at/);
  });
});

describe("grade-version: the same output, to the last bit, as before the speed-up of 2026-12-09", { timeout: 900_000 }, () => {
  // tools/grade-version.golden.json was written by the grader as it stood at deea212 (each
  // operator's baselines refitted from cold), with GOLDEN_WRITE=1. Every number of the
  // result must come out the same: JSON.stringify gives a different string for any two
  // different doubles. The graded rows' hashes are kept as one SHA-256 of them all.
  const GOLDEN = new URL("./grade-version.golden.json", import.meta.url);
  /** `ops` operators over 14 days, 10 to 60 calls apiece, a tenth without a dB and a few with none at all. */
  function crowdOf(ops: number, seed: number): Call[] {
    const rnd = rng(seed);
    const calls: Call[] = [];
    for (let op = 1; op <= ops; op++) {
      const each = 10 + Math.floor(rnd() * 51), deaf = op % 37 === 0;
      for (let i = 0; i < each; i++) {
        const q = 0.1 + 0.8 * rnd();
        const h = rnd() < 0.03 ? null : Math.min(0.99, Math.max(0.01, q + (rnd() - 0.5) * 0.6));
        const db = deaf || rnd() < 0.1 ? null : Math.round(-24 + 30 * q + 12 * (rnd() - 0.5));
        calls.push({ user: `K${op}OP`, t: S0 + Math.floor(rnd() * 14) * 86400 + Math.floor(rnd() * 86000), h, ok: rnd() < q, db });
      }
    }
    return calls;
  }
  const off = { ...DOC, baseline: { rate: 0.35, snr: { a: -0.4, b: 0.6, none: 0.42 } } };
  const crowd = (ops: number, seed: number, o: Record<string, unknown>) => {
    const size = { calls: 1000, operators: ops, days: 14 };
    const w = world(crowdOf(ops, seed), { size });
    expect(w.readAt).toBe(START + 14 * DAY_MS);
    return grade(w, { size, ...o });
  };
  const cases: Record<string, () => ReturnType<typeof grade>> = {
    exact: () => grade(world(exact(0.1))),
    noisy: () => grade(world(noisy(3))),
    oneCarries: () => grade(world(bySkill([1, ...Array(29).fill(0.08), -1]))),
    noisyFullBootstrap: () => grade(world(noisy(5)), { resamples: 2000, doc: off }),
    crowd60: () => crowd(60, 11, { resamples: 2000, doc: off }),
    crowd150: () => crowd(150, 12, { resamples: 400 }),
    crowd300: () => crowd(300, 13, { resamples: 200, doc: off }),
  };
  const printable = (r: Awaited<ReturnType<typeof grade>>) => {
    const { graded, midnights: _, ...rest } = r; // the counts at each midnight came later
    return JSON.stringify({ ...rest, graded: createHash("sha256").update(graded.join("\n")).digest("hex") });
  };

  if (process.env.GOLDEN_WRITE === "1") {
    it("writes the goldens", async () => {
      const out: Record<string, string> = {};
      for (const [k, f] of Object.entries(cases)) out[k] = printable(await f());
      writeFileSync(GOLDEN, `${JSON.stringify(out, null, 1)}\n`);
    });
  } else {
    const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as Record<string, string>;
    it("has a golden for every case", () => expect(Object.keys(golden)).toEqual(Object.keys(cases)));
    for (const [name, f] of Object.entries(cases)) it(`grades ${name} as before`, async () => expect(printable(await f())).toBe(golden[name]));
  }
});

describe("grade-version: the readings with one operator out, over worker threads", { timeout: 120_000 }, () => {
  const REAL = new URL("./grade-worker.mjs", import.meta.url).href;
  /** A worker of the test's own. */
  const workerOf = (code: string) => {
    const file = join(mkdtempSync(join(tmpdir(), "grade-worker-")), "worker.mjs");
    writeFileSync(file, `import { parentPort, workerData } from "node:worker_threads";\n${code}\n`);
    return pathToFileURL(file);
  };
  /** What `f` gave or threw, and the worker threads started meanwhile. */
  async function watched(f: () => Promise<any>) {
    const workers: { threadId: number }[] = [];
    const see = (w: { threadId: number }) => workers.push(w);
    process.on("worker" as never, see as never);
    try {
      return { r: await f(), workers };
    } catch (error) {
      return { error: error as Error, workers };
    } finally {
      process.off("worker" as never, see as never);
    }
  }
  /** An ended thread's id is -1. */
  const ended = (workers: { threadId: number }[]) => workers.every((w) => w.threadId === -1);

  const worlds: Record<string, () => Call[]> = {
    noisy: () => noisy(9),
    "all operators alike": () => exact(0.1),
    "a fail with every kind of reason": () => bySkill([1, ...Array(48).fill(0.02), -1]).map((c, i) => (i % 4 === 0 ? { ...c, h: null } : c)),
  };
  for (const [name, calls] of Object.entries(worlds)) it(`gives the same result, to the last bit, on any number of workers: ${name}`, async () => {
    const w = world(calls());
    const alone = await watched(() => grade(w, { workers: 0 }));
    expect(alone.workers.length).toBe(0);
    for (const n of [1, 2, 7, 64]) {
      const { r, workers } = await watched(() => grade(w, { workers: n }));
      expect(workers.length).toBe(Math.min(n, alone.r.operators));
      expect(ended(workers)).toBe(true);
      // Numbers by Object.is, then the keys' order too.
      expect(r).toStrictEqual(alone.r);
      expect(JSON.stringify(r)).toBe(JSON.stringify(alone.r));
    }
  });

  it("names the first reading of those that tie for the worst, though it comes in last", async () => {
    // Every operator alike, so every reading ties: the first one is the worst.
    const w = world(exact(0.1));
    const { worst } = (await grade(w, { workers: 0 })).leaveOneOut;
    const slow = workerOf(`const send = parentPort.postMessage.bind(parentPort);
parentPort.postMessage = (r) => setTimeout(() => send(r), r.op === ${worst.op} ? 1500 : 0);
import(${JSON.stringify(REAL)});`);
    const { r, workers } = await watched(() => grade(w, { workers: 4, worker: slow }));
    expect(workers.length).toBe(4);
    expect(r.leaveOneOut.worst).toStrictEqual(worst);
  });

  it("starts workers of itself from 100 operators up, and none under it", async () => {
    const few = await watched(() => grade(world(exact(0.1, 99)), { resamples: 20 }));
    expect([few.r.operators, few.workers.length]).toEqual([99, 0]);
    const many = await watched(() => grade(world(exact(0.1, 100)), { resamples: 20 }));
    expect([many.r.operators, many.workers.length]).toEqual([100, Math.min(100, availableParallelism())]);
  });

  const failing: Record<string, [string, RegExp]> = {
    "throws as it loads": [`throw new Error("broken on purpose");`, /broken on purpose/],
    "throws at a reading": [`parentPort.on("message", () => { throw new Error("broken on purpose"); });`, /broken on purpose/],
    "exits at a reading as if all were well": [`parentPort.on("message", () => process.exit(0));`, /exit code 0/],
    "exits at a reading": [`parentPort.on("message", () => process.exit(3));`, /exit code 3/],
    "ends without a word": ["", /exit code 0/],
    "exits after some readings": [`import ${JSON.stringify(REAL)};\nlet n = 0;\nparentPort.on("message", () => { if (++n === 3) process.exit(0); });`, /exit code 0/],
    "answers for another operator": [`parentPort.on("message", (op) => parentPort.postMessage({ op: op + 1, lower: 1, margin: 1, pass: true }));`, /another reading/],
    "answers twice": [`parentPort.on("message", (op) => { for (let i = 0; i < 2; i++) parentPort.postMessage({ op, lower: 1, margin: 1, pass: true }); });`, /another reading/],
  };
  for (const [name, [code, error]] of Object.entries(failing)) it(`gives no verdict when a worker ${name}`, async () => {
    const got = await watched(() => grade(world(exact(0.1)), { workers: 3, worker: workerOf(code) }));
    expect(got.r?.verdict).toBeUndefined();
    expect(got.error?.message).toMatch(error);
    expect(got.workers.length).toBe(3);
    expect(ended(got.workers)).toBe(true);
  });

  it("can stop a worker while the grader is still loading in it, as it stops the others when one dies", () => {
    // Node 22's V8 aborts the whole process ("Check failed: (location_) != nullptr" in
    // AsyncModuleExecutionFulfilled) when a worker is ended while a module runs whose import has a
    // top-level await. This worker is the grading worker's shape, held mid-load; in a child
    // process, since that abort would end this one.
    const loading = workerOf(`import ${JSON.stringify(new URL("./grade-version.mjs", import.meta.url).href)};\nparentPort.postMessage("loading");\nfor (;;);`);
    const main = join(mkdtempSync(join(tmpdir(), "grade-main-")), "main.mjs");
    writeFileSync(main, `import { Worker } from "node:worker_threads";\nconst w = new Worker(new URL(${JSON.stringify(loading.href)}));\nw.once("message", () => w.terminate().then((code) => console.log(code)));\n`);
    const out = spawnSync(process.execPath, [main], { encoding: "utf8", timeout: 60_000 });
    expect([out.status, out.stdout, out.stderr]).toEqual([0, "1\n", ""]);
  });

  it("gives no verdict when there is no such worker file", async () => {
    await expect(grade(world(exact(0.1)), { workers: 3, worker: new URL("./no-such-worker.mjs", import.meta.url) })).rejects.toThrow(/no-such-worker/);
  });

  describe("the command line", () => {
    const w = world(bySkill(Array.from({ length: 150 }, (_, k) => 0.02 + 0.03 * (k % 7))), { size: SIZE });
    const dir = mkdtempSync(join(tmpdir(), "grade-cli-"));
    for (const [name, v] of Object.entries({ read: w.read, doc: DOC, other: { ...DOC, hearsYou: { x: 1 } }, outcomes: w.outcomes, scores: w.notes, versions: versionsOf(w) })) writeFileSync(join(dir, `${name}.json`), JSON.stringify(v));
    const file = (name: string) => join(dir, `${name}.json`);
    const run = (doc: string, env: Record<string, string> = {}) => {
      const out = spawnSync(process.execPath, ["tools/grade-version.mjs", file("read"), file(doc), "--outcomes", file("outcomes"), "--scores", file("scores"), "--versions", file("versions"), "--resamples", "200"], { encoding: "utf8", timeout: 60_000, env: { ...process.env, ...env } });
      return { status: out.status, stdout: out.stdout, stderr: out.stderr };
    };

    it("prints the counts, the figures and the verdict, and ends with 0", () => {
      expect(run("doc")).toEqual({ status: 0, stderr: "", stdout: `NOT CHECKED against the outside copy of the chain (no --chain): practice only
version 1: the read's hours from 2027-01-15T00:00:00Z to 2027-01-20T00:00:00Z (the chain until 2027-01-20T00:00:00Z, read at 2027-01-20T00:00:00Z); params sha256 8cbcda75c5ae802925a0a24b0958dc9e1c954e7f51afe5336291914c750fb056, the announced hash
version 1: 3000 counted calls (the size is tested on these), 3000 graded after the marker cap, from 150 operators over 5 days; 0 without a score (coverage 100.0%); 0 past an operator's first 100; 0 past a marker's 100 in a day
the count at each midnight from the 3rd day, beside the scored calls the read shows as received before it (at most 100 an operator). Those can include calls that never count, such as an answer to the operator's CQ, a call from an old program, or two records of one call that disagree; the read alone cannot tell them apart:
  a remark that this check "cannot rule out" something can come after removals, and is not by itself a sign of a fault
  2027-01-18T00:00:00Z: 1800 calls from 150 operators; scored calls shown 1800 from 150; removed rows 0; by the export 1800 to 1800 from 150 to 150, removed rows aside; the grader's own count 1800 from 150
  2027-01-19T00:00:00Z: 2400 calls from 150 operators; scored calls shown 2400 from 150; removed rows 0; by the export 2400 to 2400 from 150 to 150, removed rows aside; the grader's own count 2400 from 150
  2027-01-20T00:00:00Z: 3000 calls from 150 operators; scored calls shown 3000 from 150; removed rows 0; by the export 3000 to 3000 from 150 to 150, removed rows aside; the grader's own count 3000 from 150
count lines late in the chain (one on time is in the hour before its midnight): none
removals and undos committed in the chain from two days before the 3rd midnight to the pull, rows of any version: none
  today's baseline    contact rate: Brier 0.25000, score 0.22280, edge 10.9%; lower bound of the gain, operators redrawn 2.530e-2, days redrawn 2.720e-2
  past-only baseline  contact rate: Brier 0.25000, score 0.22280, edge 10.9%; lower bound of the gain, operators redrawn 2.530e-2, days redrawn 2.720e-2
  margin over the stricter (today's): 10.9%; bar 6.0%
  with one operator out, the smallest lower bound: 2.468e-2 (operator -480, margin 10.8%); it must stay above zero
practice only: not a verdict (no --chain): pass
` });
    });

    it("ends with 1 and the reason when the read is refused", () => {
      const out = run("other");
      expect([out.status, out.stderr]).toEqual([1, expect.stringMatching(/^the params' sha256 .* announced hash .*\n$/)]);
    });

    it("ends with 1 and no verdict when a worker dies", () => {
      // Loaded before the grader: ends the second worker as soon as it starts.
      const kill = join(dir, "kill.mjs");
      writeFileSync(kill, `let n = 0;\nprocess.on("worker", (w) => { if (++n === 2) w.terminate(); });\n`);
      const out = run("doc", { NODE_OPTIONS: `--import ${pathToFileURL(kill).href}` });
      expect([out.status, out.stderr]).toEqual([1, expect.stringMatching(/^a grading worker .*\n$/)]);
      expect(out.stdout).not.toMatch(/practice only: not a verdict|VERDICT/);
    });
  });
});
