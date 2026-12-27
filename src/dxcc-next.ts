// GET /v0/dxcc/next and the cron behind it, on its own trigger 7 minutes after each quarter
// hour, so it never shares a run with bands/now. Each run tallies the quarter that has just
// become complete from the bridge's capture rows (captureList and captureGet only, decision
// 155). Once an hour, on the clock hour, it makes the hour's counts and writes one document
// per field; the hour's other runs build earlier hours the figures read and the bucket lacks
// from the capture's older rows, within a budget of quarters. So a catch-up does not delay the
// figures, save for the one hour that completes a chance (neededFirst); meanwhile they say what
// is held (`next` null until the hours a chance needs are there, `days` the earlier days counted
// so far). A run stopped at any step leaves what it stored, and the next goes on from there. A
// quarter or an hour that cannot be stored is logged and used all the same, and left for a later run
// to make again; a field's document that cannot be is named in the index, and the hour's next run
// writes the hour again.
//
// When many hours are missing (a removal, a cold start, an outage) those runs alone take hours, so a
// rebuild on a trigger of its own, once an hour, makes every hour the next clock hour's figures read
// and the bucket lacks, in one run (rebuildDxcc). The two can run at once, in any order, because they
// never write the same thing: the rebuild writes only dxcc/b/, each hour with the removals it was made
// under, and the quarter's run is the only writer of everything else. It takes an hour from dxcc/b/
// only when that hour was made without every station removed by then, and then deletes it, so an hour
// the rebuild made before a removal and stored after it is never counted.
//
// Everything is kept in the bucket under dxcc/:
//
//   dxcc/q/<end>.json       station hashes by key, one quarter; kept 2 hours, then until its hour is made
//   dxcc/h/<end>.json       counts only, one hour; kept 35 days
//   dxcc/b/<end>.json       one hour the rebuild made and the removals it was made under; until the next quarter's run
//   dxcc/state.json         which hours are held, when each cell was last heard, the removals they were made under, and
//                           how many cells each hour of the last week heard by band (bandPairs), for the trends
//   dxcc/last.json          the last hour's chances, for the live grade
//   dxcc/next/<FIELD>.json  the served figures, one field; dxcc/next.json, written last
//   dxcc/grade/<day>.json   the live grade's sums, private; never deleted
//
// The request reads one field's document and is kept at the edge until the next is due.
//
// Stations under a removal never count. A quarter keeps senders by key, not which receiver
// heard each, and an hourly file keeps counts only, so when the list gains a station every
// file made before is dropped (quarters, hourly files, the known cells, the field documents,
// the last chances) and made again from the capture the bridge still holds (7 days), as at a
// cold start: the hour itself in the first run, the others by the rebuild. What is lost: hours
// before the capture are not made again, so `days` counts only the days since the capture
// began (6 at the first clock hour after the rebuild, 7 at the next) and climbs back to 28 over
// the next 3 weeks; `next` is null until the first of those, under 2 hours after the removal, and
// not corrected for its band's trend for about a day, until enough of the week is made again; the
// hour after the change is not graded. Replies already kept at the edge keep until their max-age
// (at most 69 minutes), as any reply made before a removal.

import { DAY_MS, HOUR_MS, MAX_GAP_MS, NOW_BANDS, QUARTER_MS, chance, fieldCode, fieldIndex, stationId } from "./bands";
import type { Bucket as ReadBucket, Capture } from "./bands-now";
import { quarterRows, reducedModel } from "./bands-now";
import { WITHHELD_KEY } from "./card-shape";
import {
  INPUTS, MIN_24, NEXT_FLOOR, TREND, TREND_HOURS, addDxRow, addGrade, bandPairs, bandTrends, baselineChance, buildTable, dxQuarterToJson, edgeOf, fieldDocs, hourFromJson, hourMaker, hourToJson,
  inputHours, knownKeys, keyParts, newDxQuarter, requiredHours, updateKnown, usualHours, withTrend,
  type DxModel, type DxQuarterJson, type DxSpot, type FieldDoc, type GradeSums, type Hour, type HourJson,
} from "./dxcc";
import entityList from "./dxcc-entities.json";
import { ATTRIBUTION } from "./intake";
import { keepIssued } from "./issued";
import { attempt, putEach, putOnceMore, putThrice } from "./r2-retry";

/** The trigger: 7 minutes after each quarter hour, when the quarter's capture rows are all stored. */
export const DXCC_CRON = "7,22,37,52 * * * *";
/**
 * The rebuild's trigger: once an hour, 5 minutes after the run that gives the hour's figures. An
 * interval of an hour or more is what gives a cron trigger 15 minutes of CPU, not 30 seconds
 * (https://developers.cloudflare.com/workers/platform/limits/#cpu-time, read 2026-12-15).
 */
export const REBUILD_CRON = "12 * * * *";
/**
 * The most quarters of the capture one quarter's run reads, its own included: one earlier hour a run
 * while earlier hours are built, and the fewest that make a whole hour beside the run's own.
 * Measured in workerd on the busiest real quarters (tools/dxcc/README.md): up to 5.8 s of CPU
 * a run, where 9 took up to 11.2 s. The live server took about 3 times the bench, 27.6 s at 9 on
 * 15 Dec 2026, so about 15 s at 5, against the trigger's own 30 s.
 */
export const QUARTERS_PER_RUN = 5;
/**
 * The most runs, the first included, before a fresh server whose capture holds the last day
 * gives a chance, should the rebuild never run: one hour made a run, until those requiredHours
 * names and MIN_24 of the last 24 are held on a clock hour. Measured in test/dxcc.test.ts, from a
 * start on the clock hour, the longest. 6 hours.
 */
export const RUNS_TO_NEXT = 25;
/**
 * The most stored hours one run that gives no figures reads to count their bands' cells, for the trends:
 * the week in an hour's three such runs. Read only while some are not counted, as after the first deploy
 * that counts them; an hour made since is counted as it is made.
 */
export const COUNTED_PER_RUN = 56;
/** Past this the hour forecast is over and the next figures are over 7 minutes late. */
export const STALE_MS = 75 * 60_000;
const QUARTERS_KEPT_MS = 2 * HOUR_MS;
const HOURS_KEPT_MS = 35 * DAY_MS;
const GRADE_DAYS = 7;

/** Wording: why every next is null although the hour was measured. */
export const TEXT = {
  nextWithheld: "withheld by the server: over the last 7 days the forecast did no better than the simple forecast it is checked against.",
  noFigures: "no entity figures yet",
  outOfDate: "the entity figures are out of date",
  rebuilding: "the entity figures for this hour are still being written",
  field: "field: must be a Maidenhead field, two letters A to R, such as EN",
  band: `band: must be one of ${NOW_BANDS.join(", ")}`,
  params: "only field and band are read, each once",
};
// As strict as GET /v0/reach: ASCII only, checked before capitals ("ı".toUpperCase() is "I").
const FIELD = /^[A-Ra-r]{2}$/;
const READ = ["field", "band"];

const qKey = (end: number) => `dxcc/q/${end}.json`;
const hKey = (end: number) => `dxcc/h/${end}.json`;
const BUILT = "dxcc/b/";
const STATE_KEY = "dxcc/state.json";
const LAST_KEY = "dxcc/last.json";
const NEXT_KEY = "dxcc/next.json";
const fieldKey = (f: string) => `dxcc/next/${f}.json`;
const gradeKey = (day: string) => `dxcc/grade/${day}.json`;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export const NAMES = new Map<number, string>(entityList.entities.map((e) => [e[0] as number, e[1] as string]));

interface State {
  v: 1;
  /** Hour ends (ms) whose hourly file is stored. */
  hours: number[];
  /** [key, hour index last heard] repeated. */
  known: number[];
  /** The removals the held hours were made under, as station hashes, sorted; absent for none. */
  rm?: number[];
  /** By hour end, for the last TREND_HOURS: bandPairs of the hour, empty for one that is not a measure. */
  pairs?: Record<string, number[]>;
}
/** An hour the rebuild made, and the removals it was made under, as station hashes. */
interface Built {
  v: 1;
  rm: number[];
  hour: HourJson;
}
interface Last {
  v: 1;
  asOf: number;
  cut: string;
  keys: number[];
  p: number[];
  b: number[];
  /** The days' grades that could not be stored, by day, for the next hour's run to store; absent for none. */
  owed?: Record<string, Grade>;
}
/** Written last each hour: the hour's own figures, and the fields with a document. */
interface NextIndex {
  v: 1;
  asOf: number;
  measured: boolean;
  cut: string;
  modes: string[];
  nextWhy: string | null;
  fields: string[];
  /** Of those, the ones whose document this run could not store; absent for none. */
  missing?: string[];
  /** When the chances were corrected for the bands' trends: [T3, T7] by band, those left as they were not named. No route gives it. */
  trend?: Record<string, number[]>;
}
interface Grade {
  v: 1;
  cuts: Record<string, GradeSums>;
}
const hoursGraded = (g: Grade | null): number => Object.values(g?.cuts ?? {}).reduce((n, s) => n + s.hours.length, 0);

/** The bucket as R2 serves it: the cron also lists and deletes many keys at once. */
interface Bucket extends ReadBucket {
  delete(keys: string | string[]): Promise<void>;
  list(o: { prefix: string; limit: number; cursor?: string }): Promise<{ objects: { key: string }[]; truncated: boolean; cursor?: string }>;
}
/** Hours a rebuild makes and cannot store before it stops. */
const HOURS_GIVEN_UP = 3;
/** R2's most keys a list or delete takes. */
const PAGE = 1000;

/** What a run may still read of the capture, what it has read, and the last quarter it could not store. */
interface Budget {
  left: number;
  read: number;
  unsaved?: DxQuarterJson;
}

interface Deps {
  bucket: Bucket;
  capture: Capture;
  model: DxModel;
  /** Loads the trees fitted without yesterday's hours, read only when one of those is missing. */
  reduced?: () => Promise<DxModel>;
}

async function readJson<T>(bucket: ReadBucket, key: string): Promise<T | null> {
  const o = await bucket.get(key);
  return o ? o.json<T>() : null;
}

/**
 * The removals list the Worker keeps for the report cards (decision 170 (6)), as station hashes.
 * Missing is unreadable: the run throws and writes nothing, so the figures already served stay
 * until they are out of date (STALE_MS), then 503. They were made without every station removed
 * when they were made; blanking them on a failed read would hide every field and remove nobody.
 */
export async function removals(bucket: ReadBucket): Promise<Set<number>> {
  const list = await readJson<{ calls?: unknown }>(bucket, WITHHELD_KEY);
  if (!list || !Array.isArray(list.calls) || !list.calls.every((c) => typeof c === "string")) throw new Error("dxcc: the removals list is not readable");
  return new Set((list.calls as string[]).map(stationId));
}

/** Whether figures made under the removals `rm` were made without every station in `withheld`. */
const madeWithout = (rm: number[] | undefined, withheld: ReadonlySet<number>): boolean => {
  const made = new Set(rm);
  return [...withheld].every((id) => made.has(id));
};

/** Every key under `prefix`, in pages, deleted. */
async function deleteAll(bucket: Bucket, prefix: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, limit: PAGE, ...(cursor ? { cursor } : {}) });
    if (page.objects.length) await bucket.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

/**
 * Drops every figure made while a station now on the removals list counted. The served index
 * goes first, so the route says there are no figures until the hour is made again, and the state
 * with it, so a run that fails after this leaves no held hours behind (the next forgets again).
 */
async function forget(bucket: Bucket): Promise<void> {
  await bucket.delete([NEXT_KEY, LAST_KEY, STATE_KEY]);
  await deleteAll(bucket, "dxcc/next/");
  await deleteAll(bucket, "dxcc/h/");
  await deleteAll(bucket, "dxcc/q/");
}

/**
 * The run for the quarter ending at or before `at`. Throws when the model's inputs are not
 * this code's, or when the removals list is missing or cannot be read (nothing is counted then).
 */
export async function refreshDxcc(at: number, d: Deps): Promise<{ quarters: number; made: number[]; asOf: number | null; chances: number }> {
  if (d.model.features.join() !== INPUTS.join()) throw new Error("dxcc: the model's features are not this code's");
  const now = Math.floor(at / QUARTER_MS) * QUARTER_MS;
  const withheld = await removals(d.bucket);
  const budget: Budget = { left: QUARTERS_PER_RUN, read: 0 };
  let state = (await readJson<State>(d.bucket, STATE_KEY)) ?? { v: 1, hours: [], known: [] };
  // A station removed since the held hours were made: they are all made again without it.
  const rm = [...withheld].sort((a, b) => a - b);
  if (!madeWithout(state.rm, withheld)) {
    await forget(d.bucket);
    state = { v: 1, hours: [], known: [] };
  }
  // Recorded before anything is counted: a run stopped after this must not make the next one forget
  // again, nor, when a removal was undone, leave a list naming a station it counted.
  if (rm.join() !== (state.rm ?? []).join()) {
    state.rm = rm;
    await putThrice(() => d.bucket.put(STATE_KEY, JSON.stringify(state)));
  }
  const held = new Set(state.hours);
  const known = new Map<number, number>();
  for (let i = 0; i + 1 < state.known.length; i += 2) known.set(state.known[i]!, state.known[i + 1]!);
  const pairs = new Map(Object.entries(state.pairs ?? {}).map(([e, p]) => [Number(e), p]));

  // This run's own quarter first, so a run is never without it.
  await quarter(d, now, withheld, budget);
  const end = Math.floor(now / HOUR_MS) * HOUR_MS;
  const wanted = new Set([...inputHours(end), ...usualHours(end)]);
  const madeNow: number[] = [];
  // Hours this run counts and could not store, and how to read each: never on record as held.
  const loose = new Map<number, () => Promise<Hour | undefined>>();
  const keep = async (h: Hour, again: () => Promise<Hour | undefined> = async () => h) => {
    const text = JSON.stringify(hourToJson(h));
    if (!(await attempt(`dxcc: storing ${hKey(h.end)}`, putOnceMore(() => d.bucket.put(hKey(h.end), text))))) loose.set(h.end, again);
    held.add(h.end);
    updateKnown(known, h);
    pairs.set(h.end, h.measured ? bandPairs(h.n.keys()) : []);
    madeNow.push(h.end);
  };
  // The hours the rebuild left. One made before a station was removed is dropped, not counted.
  const built = (await d.bucket.list({ prefix: BUILT, limit: PAGE })).objects.map((o) => o.key);
  for (const key of built) {
    const b = await readJson<Built>(d.bucket, key);
    if (b && !held.has(b.hour.end) && madeWithout(b.rm, withheld)) await keep(hourFromJson(b.hour), async () => hourFromJsonOrUndefined((await readJson<Built>(d.bucket, key))?.hour ?? null));
  }
  /** Makes and stores the hour ending at `e` unless it is held; false when the budget does not reach it. */
  const make = async (e: number): Promise<boolean> => {
    if (held.has(e)) return true;
    const h = await makeHour(d, e, withheld, budget);
    if (!h) return false;
    await keep(h);
    return true;
  };

  let asOf: number | null = null, chances = 0;
  // Figures that cannot be given fail the run only once what it made is on record.
  let failed: { reason: unknown } | null = null;
  if (await make(end)) {
    const index = await readJson<NextIndex>(d.bucket, NEXT_KEY);
    if (!index || index.asOf < end / 1000 || index.missing) {
      for (const e of neededFirst(end, held, budget.left)) await make(e);
      try {
        ({ asOf, chances } = await hourly(d, end, held, loose, known, pairs, index?.asOf === end / 1000 ? index.missing : []));
      } catch (reason) {
        failed = { reason };
      }
    }
  }
  // Earlier hours only in a run that gives no figures: the trees and every field are work enough.
  if (asOf === null && !failed) {
    const oldest = (await d.capture.captureList(0, 1))[0]?.at ?? Infinity;
    for (const e of wanted) {
      // The capture starts too late in this hour for it to be a measure (hourMaker's rule): an
      // hour not held reads the same, so no quarter is spent on it.
      if (oldest - (e - HOUR_MS) > MAX_GAP_MS) continue;
      if (!(await make(e))) break;
    }
    // The week's hours held and not counted by band, the newest first, in a run that made no hour. One
    // that cannot be read stays uncounted, so not measured, and is tried again by the next such run.
    const uncounted = madeNow.length ? [] : Array.from({ length: TREND_HOURS }, (_, k) => end - k * HOUR_MS).filter((e) => held.has(e) && !pairs.has(e));
    for (const e of uncounted.slice(0, COUNTED_PER_RUN)) {
      const count = async () => {
        const h = await readJson<HourJson>(d.bucket, hKey(e));
        pairs.set(e, h?.measured ? bandPairs(h.n.filter((_, i) => i % 2 === 0)) : []);
      };
      await attempt(`dxcc: counting ${hKey(e)}`, count());
    }
  }

  for (const e of [...held]) {
    if (e > end - HOURS_KEPT_MS) continue;
    await d.bucket.delete(hKey(e));
    held.delete(e);
  }
  // Before the sweeps: a quarter, or an hour the rebuild made, goes only once the hour is on record as held.
  knownKeys(known, end); // drops what is past the known hours
  for (const e of loose.keys()) held.delete(e);
  for (const e of pairs.keys()) if (!(e > end - TREND_HOURS * HOUR_MS)) pairs.delete(e);
  const text = JSON.stringify({ v: 1, hours: [...held].sort((a, b) => a - b), known: [...known].flat(), ...(rm.length ? { rm } : {}), pairs: Object.fromEntries(pairs) } satisfies State);
  await putThrice(() => d.bucket.put(STATE_KEY, text));
  const taken = built.filter((k) => !loose.has(Number(k.slice(BUILT.length, -".json".length))));
  if (taken.length) await d.bucket.delete(taken);
  // A quarter is kept 2 hours, then until its hour is made: swept on every run, oldest first,
  // one listing, so a quarter whose hour was made during an outage, or is no longer read, goes too.
  const quarters = await d.bucket.list({ prefix: "dxcc/q/", limit: PAGE });
  const old = quarters.objects.map((o) => o.key).filter((k) => {
    const q = Number(k.slice("dxcc/q/".length, -".json".length));
    const e = Math.ceil(q / HOUR_MS) * HOUR_MS;
    return q <= now - QUARTERS_KEPT_MS && (held.has(e) || !wanted.has(e));
  });
  if (old.length) await d.bucket.delete(old);
  if (failed) throw failed.reason;
  return { quarters: budget.read, made: madeNow, asOf, chances };
}

/**
 * The rebuild: every hour the figures of the next clock hour read, ended by now, that is not held and
 * that the capture can make a measure, those a chance needs first, one at a time. None is counted until
 * a quarter's run takes it in. It reads no stored quarter: one may have been tallied before a removal.
 * An hour that cannot be stored is left to the next rebuild; HOURS_GIVEN_UP of them end this one.
 */
export async function rebuildDxcc(at: number, d: Omit<Deps, "model" | "reduced">): Promise<{ made: number[] }> {
  const end = Math.floor(at / HOUR_MS) * HOUR_MS;
  const withheld = await removals(d.bucket);
  const state = await readJson<State>(d.bucket, STATE_KEY);
  const held = new Set(state && madeWithout(state.rm, withheld) ? state.hours : []);
  // Made by a rebuild before this one and not yet taken in.
  for (const { key } of (await d.bucket.list({ prefix: BUILT, limit: PAGE })).objects) {
    const b = await readJson<Built>(d.bucket, key);
    if (b && madeWithout(b.rm, withheld)) held.add(b.hour.end);
  }
  const made: number[] = [];
  let failed = 0;
  for (const e of new Set([...inputHours(end + HOUR_MS), ...usualHours(end + HOUR_MS)])) {
    if (e > end || held.has(e)) continue;
    // Asked again for each hour: the capture's oldest rows go while this runs.
    const oldest = (await d.capture.captureList(0, 1))[0]?.at ?? Infinity;
    if (oldest - (e - HOUR_MS) > MAX_GAP_MS) continue;
    const maker = hourMaker(e, withheld);
    for (let k = 0; k < 4; k++) maker.add(await tally(d.capture, e - k * QUARTER_MS, withheld));
    const built = JSON.stringify({ v: 1, rm: [...withheld], hour: hourToJson(maker.done()) } satisfies Built);
    if (await attempt(`dxcc: storing ${BUILT}${e}.json`, putOnceMore(() => d.bucket.put(`${BUILT}${e}.json`, built)))) made.push(e);
    else if (++failed === HOURS_GIVEN_UP) break;
  }
  return { made };
}

/** The quarter ending at `end`, from the capture. */
async function tally(capture: Capture, end: number, withheld: ReadonlySet<number>): Promise<DxQuarterJson> {
  const q = newDxQuarter(end);
  await quarterRows(capture, end, (at, spots, n) => addDxRow(q, at, spots as unknown as DxSpot[], withheld, n));
  return dxQuarterToJson(q);
}

/** The stored quarter ending at `end`, or tallied from the capture and stored while the budget lasts. */
async function quarter(d: Deps, end: number, withheld: ReadonlySet<number>, budget: Budget): Promise<DxQuarterJson | undefined> {
  if (budget.unsaved?.end === end) return budget.unsaved;
  const kept = await readJson<DxQuarterJson>(d.bucket, qKey(end));
  if (kept) return kept;
  if (budget.left <= 0) return undefined;
  budget.left--;
  budget.read++;
  // Kept even with no row: a hole stays a hole, and is not read again.
  const j = await tally(d.capture, end, withheld);
  const text = JSON.stringify(j);
  // Not stored, it is held for this run's own hour: one quarter at most.
  if (!(await attempt(`dxcc: storing ${qKey(end)}`, putOnceMore(() => d.bucket.put(qKey(end), text))))) budget.unsaved = j;
  return j;
}

/** The hour ending at `end` from its four quarters, one at a time; undefined when the budget does not reach them. */
async function makeHour(d: Deps, end: number, withheld: ReadonlySet<number>, budget: Budget): Promise<Hour | undefined> {
  const maker = hourMaker(end, withheld);
  for (let k = 0; k < 4; k++) {
    const q = await quarter(d, end - k * QUARTER_MS, withheld, budget);
    if (!q) return undefined;
    maker.add(q);
  }
  delete budget.unsaved;
  return maker.done();
}

/**
 * The earlier hours made before the figures for the hour after `end`: those without which no
 * chance can be given, and only when `left` quarters are enough to make them all and a chance
 * then can be. Empty on a server that ran all along; one hour after a short outage.
 */
function neededFirst(end: number, held: ReadonlySet<number>, left: number): number[] {
  const missing = requiredHours(end).filter((e) => !held.has(e));
  const after = new Set([...held, ...missing]);
  const last24 = Array.from({ length: 24 }, (_, k) => end - k * HOUR_MS).filter((e) => after.has(e)).length;
  return missing.length * 4 <= left && last24 >= MIN_24 ? missing : [];
}

/**
 * The hourly step: figures for the hour after `end`, the last hour graded, every field's document,
 * those an earlier run of this hour left `unwritten` first, so that slow storage gets through them all.
 */
async function hourly(d: Deps, end: number, held: Set<number>, loose: ReadonlyMap<number, () => Promise<Hour | undefined>>, known: Map<number, number>, pairs: ReadonlyMap<number, number[]>, unwritten: string[] = []): Promise<{ asOf: number; chances: number }> {
  const keys = knownKeys(known, end);
  const read = async (e: number) => loose.get(e)?.() ?? (held.has(e) ? hourFromJsonOrUndefined(await readJson<HourJson>(d.bucket, hKey(e))) : undefined);
  const fields = d.model.fields ? new Set(d.model.fields.map(fieldIndex)) : null;
  const t = await buildTable(keys, read, end, { fields });
  const NF = INPUTS.length;
  // Null: one of yesterday's hours is missing and the reduced trees cannot be had, so no chance is given.
  const model = t.reduced && t.rows.length ? await reducedModel("dxcc", d.reduced, INPUTS) : d.model;
  // Only the full trees it was fitted on are corrected for their bands' trends (TREND), and only with
  // enough hours counted: the others' chances are the trees' own, under the trees' cut.
  const trends = !t.reduced && d.model.cut === TREND.model ? bandTrends(pairs, end) : null;
  const cut = trends ? TREND.cut : d.model.cut;
  const p = new Float64Array(t.rows.length), b = new Float64Array(t.rows.length);
  for (let w = 0; model && w < t.rows.length; w++) {
    const x = t.X.subarray(w * NF, (w + 1) * NF);
    p[w] = withTrend(chance(model, x), trends?.[keyParts(t.keys[t.rows[w]!]!).band]);
    b[w] = baselineChance(model, x);
  }

  // The live grade: the last chances stored, against the tally of the hour they were given for: the
  // one that has just ended, or an earlier one when no run since could store its own.
  const last = await readJson<Last>(d.bucket, LAST_KEY);
  // The days' grades not yet stored: this run's edge counts them, and what it cannot store either
  // goes with its own chances to the next. One owed is the stored one with hours added, or, once
  // stored, the other way about: the one with more hours is the whole.
  const owed = new Map<string, Grade>();
  for (const [day, g] of Object.entries(last?.owed ?? {})) if (hoursGraded(g) > hoursGraded(await readJson<Grade>(d.bucket, gradeKey(day)))) owed.set(day, g);
  const ended = last ? last.asOf * 1000 + HOUR_MS : Infinity;
  const tallied = ended === end ? t : ended < end ? await read(ended) : undefined;
  if (last && tallied?.measured) {
    const day = utcDay(ended - HOUR_MS);
    const g = owed.get(day) ?? (await readJson<Grade>(d.bucket, gradeKey(day))) ?? { v: 1, cuts: {} };
    const at = new Map(t.keys.map((k, i) => [k, i]));
    const before = hoursGraded(g);
    g.cuts[last.cut] = addGrade(g.cuts[last.cut], ended, last, (k) => ("n" in tallied ? (tallied.n.get(k) ?? 0) > 0 : t.heard[at.get(k) ?? -1] === 1));
    if (hoursGraded(g) !== before) owed.set(day, g);
  }
  for (const [day, g] of owed) if (await attempt(`dxcc: storing ${gradeKey(day)}`, putThrice(() => d.bucket.put(gradeKey(day), JSON.stringify(g))))) owed.delete(day);
  // Withheld by itself when the stored live edge of the last 7 days is at or under zero. With no
  // grade yet for this forecast's cut (a new model, the first hours) the edge is null and next is
  // given: the model passed its held-out check before it shipped, and grading starts next hour.
  const sums: (GradeSums | undefined)[] = [];
  for (let k = 0; k < GRADE_DAYS; k++) {
    const day = utcDay(end - k * DAY_MS);
    sums.push((owed.get(day) ?? (await readJson<Grade>(d.bucket, gradeKey(day))))?.cuts[cut]);
  }
  const live = edgeOf(sums);
  const nextWhy = live.edge !== null && live.edge <= 0 ? TEXT.nextWithheld : null;

  const r4 = (x: number) => Math.round(x * 10_000) / 10_000;
  // The grade is the full forecast's alone: a reduced hour stores no chance for it.
  const graded = <T>(list: T[]) => (t.reduced ? [] : list);
  const lastText = JSON.stringify({
    v: 1, asOf: end / 1000, cut, keys: graded([...t.rows].map((i) => t.keys[i]!)), p: graded([...p].map(r4)), b: graded([...b].map(r4)), ...(owed.size ? { owed: Object.fromEntries(owed) } : {}),
  } satisfies Last);
  // Not stored, the next hour is not graded: `asOf` says whose chances the stored ones are, and with
  // them a later run makes again the grade this one could not store.
  await attempt(`dxcc: storing ${LAST_KEY}`, putThrice(() => d.bucket.put(LAST_KEY, lastText)));

  const docs = fieldDocs(t, nextWhy || !model ? null : p, { cut, modes: d.model.modes, nextWhy });
  const texts = new Map<string, string>();
  for (const [f, doc] of docs) texts.set(fieldCode(f), JSON.stringify(doc));
  // One field that cannot be stored costs the others nothing: the index names it, the route says its
  // figures are still being written (its document is of an earlier hour), and the hour's next run
  // writes the hour again. With none stored the index stays as it was.
  const { failed, error } = await putEach([...new Set([...unwritten.filter((f) => texts.has(f)), ...texts.keys()])], (f) => d.bucket.put(fieldKey(f), texts.get(f)!));
  if (failed.length && failed.length === texts.size) throw error;
  if (failed.length) console.error(`dxcc: ${failed.length} of ${texts.size} field documents not stored:`, error instanceof Error ? error.message : String(error));
  const index: NextIndex = { v: 1, asOf: end / 1000, measured: t.measured, cut, modes: d.model.modes, nextWhy, fields: [...docs.keys()].map(fieldCode).sort(), ...(failed.length ? { missing: failed } : {}), ...(trends && { trend: Object.fromEntries(trends.flatMap((x, i) => (x ? [[NOW_BANDS[i]!, x.map(r4)]] : []))) }) };
  const indexText = JSON.stringify(index);
  await putThrice(() => d.bucket.put(NEXT_KEY, indexText));
  // The hour's figures as issued (src/issued.ts): the index, then each field's document in its
  // order, each line the text stored. Never throws.
  await keepIssued(d.bucket, "dxcc-next", String(index.asOf), [indexText, ...index.fields.map((f) => texts.get(f)!)].map((l) => `${l}\n`).join(""));
  return { asOf: end / 1000, chances: nextWhy || !model ? 0 : t.rows.length };
}
const hourFromJsonOrUndefined = (j: HourJson | null) => (j ? hourFromJson(j) : undefined);

export interface DxBand {
  band: string;
  heard: boolean | null;
  next: number | null;
  usual: number;
  days: number;
}
export interface DxccReply {
  v: 1;
  asOf: number;
  nextAsOf: number;
  field: string;
  band: string | null;
  window: 60;
  modes: string[];
  measured: boolean;
  floor: number;
  cut: string;
  nextWhy: string | null;
  entities: { id: number; name: string | null; bands: DxBand[] }[];
  /** As FieldDoc's: absent otherwise. */
  reduced?: true;
  attribution: string;
}

/** The reply for one field: entities by their highest next, highest first, none after; ties by id. */
export function dxccReply(doc: FieldDoc, field: string, band: string | null): DxccReply {
  const by = new Map<number, [number, DxBand][]>();
  for (const [b, entity, heard, next, usual, days] of doc.rows) {
    if (band !== null && b !== band) continue;
    const list = by.get(entity) ?? (by.set(entity, []), by.get(entity)!);
    list.push([NOW_BANDS.indexOf(b as never), { band: b, heard, next, usual, days }]);
  }
  const top = (bands: [number, DxBand][]) => bands.reduce<number | null>((m, [, x]) => (x.next !== null && (m === null || x.next > m) ? x.next : m), null);
  const entities = [...by].map(([id, bands]) => ({ id, bands: bands.sort((a, b) => a[0] - b[0]), top: top(bands) }));
  entities.sort((a, b) => (a.top === b.top ? a.id - b.id : a.top === null ? 1 : b.top === null ? -1 : b.top - a.top));
  return {
    v: 1,
    asOf: doc.asOf,
    nextAsOf: doc.asOf + 3600,
    field,
    band,
    window: 60,
    modes: doc.modes,
    measured: doc.measured,
    floor: NEXT_FLOOR,
    cut: doc.cut,
    nextWhy: doc.nextWhy,
    entities: entities.map((e) => ({ id: e.id, name: NAMES.get(e.id) ?? null, bands: e.bands.map(([, x]) => x) })),
    ...(doc.reduced && { reduced: true }),
    attribution: ATTRIBUTION,
  };
}

/** The field, in capitals, and band a request names; or the 400 it gets. GET /v0/dxcc/heard takes the same two. */
export function fieldAndBand(url: URL): { field: string; band: string | null } | Response {
  const keys = [...url.searchParams.keys()];
  if (keys.some((k) => !READ.includes(k)) || new Set(keys).size !== keys.length) return Response.json({ why: TEXT.params }, { status: 400 });
  const raw = url.searchParams.get("field") ?? "";
  if (!FIELD.test(raw)) return Response.json({ why: TEXT.field }, { status: 400 });
  const band = url.searchParams.get("band");
  if (band !== null && !NOW_BANDS.includes(band as never)) return Response.json({ why: TEXT.band }, { status: 400 });
  return { field: raw.toUpperCase(), band };
}

/** GET /v0/dxcc/next?field=XX[&band=20m]. Kept at the edge, per field and band, until the next figures are due. */
export async function dxccNext(url: URL, d: { bucket: ReadBucket; cache: Pick<Cache, "match" | "put">; now: number }): Promise<Response> {
  const asked = fieldAndBand(url);
  if (asked instanceof Response) return asked;
  const { field, band } = asked;
  const key = new Request(new URL(`/v0/dxcc/next?field=${field}${band ? `&band=${band}` : ""}`, url.origin));
  const kept = await d.cache.match(key);
  if (kept) return kept;
  const index = await readJson<NextIndex>(d.bucket, NEXT_KEY);
  // Never old figures presented as the coming hour.
  const unavailable = (why: string) => Response.json({ why, asOf: index?.asOf ?? null }, { status: 503, headers: { "cache-control": "no-store", "retry-after": "60" } });
  if (!index) return unavailable(TEXT.noFigures);
  const listed = index.fields.includes(field);
  const doc = listed ? await readJson<FieldDoc>(d.bucket, fieldKey(field)) : null;
  // A field document is trusted only when it is of the index's hour or newer: never half an hour's set.
  if (listed && (!doc || doc.asOf < index.asOf)) return unavailable(TEXT.rebuilding);
  const asOf = doc?.asOf ?? index.asOf;
  if (d.now - asOf * 1000 > STALE_MS) return unavailable(TEXT.outOfDate);
  // A field heard nothing in the hours held: the hour's own figures, and no entity.
  const { measured, cut, modes, nextWhy } = index;
  const reply = dxccReply(doc ?? { v: 1, asOf, measured, cut, modes, nextWhy, rows: [] }, field, band);
  // Until 9 minutes after the next hour starts, when its figures are due; at least a minute.
  const age = Math.max(60, Math.round((asOf * 1000 + HOUR_MS + 9 * 60_000 - d.now) / 1000));
  const r = Response.json(reply, { headers: { "cache-control": `public, max-age=${age}` } });
  await d.cache.put(key, r.clone());
  return r;
}
