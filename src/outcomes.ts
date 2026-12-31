// The Durable Object around the intake: the storage for what clients send in.

import { DurableObject } from "cloudflare:workers";
import { GENESIS, blind, canonicalJson, commitment, digest, gradingRow, hourName, link, midnightLine, part, publicPart, removalLine, rowLeaf, sha256 } from "./fingerprints";
import { CAP, MIN_ATTEMPTS, MIN_USERS, UNFOLLOWED_KEPT_MS, WINDOW_S, base, countCalls, matchCalls, noteIndex, scoreFor, type NoteScore, type StoredNote } from "./gate0";
import { Intake, SCORES_KEPT_MS, SCORE_USED_MS, canonical, markerFor, parseContact, type AddResult, type CallOutcome, type Estimate, type IntakeRows, type Refusal, type ScoreRequest, type Outcome, type ScoreNote, type Station } from "./intake";
import { FLOOR as STATS_FLOOR, atLeastFloor, monday, recordStats, todayStats, weekOperators, type RecordState } from "./stats";
import { timingRecord } from "./timing";
import { keepCardsWithheld } from "./cards";
import { exportPage } from "./export-page";
import { storageOf } from "./storage-size";
import type { Curves } from "./live-score";
import { calledBefore, countedCall, keepInputs, keyCounts, operatorsNote, type CalledBefore, type HistoryState } from "./score-inputs";
import type { FeedBridge } from "./feed-bridge";
import { READ_BY_MS, READ_FROM_MS, attempts, badAnnouncement, checkParams, inForce, paramsHash, refuseAnnouncement, strictIso, type Version } from "./versions";

const SET_ASIDE_KEPT_MS = 30 * 86_400_000;

/** The calls counted by program. */
export type Kind = "outcome" | "station" | "score" | "check";
const KINDS: Kind[] = ["outcome", "station", "score", "check"];
const VERSIONS_PER_DAY = 20;
/** A program is listed once this many distinct outcome records, not tests, were accepted. */
const FLOOR = 20;
const LISTED_VERSIONS = 10;
/** A day's counts are kept this long; the all-time totals are kept apart. */
const PROGRAM_DAYS_KEPT = 31;
/** How long a built /v0/programs reply is reused. */
const PROGRAMS_HELD_MS = 300_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/**
 * At most this many hours are added to the chain by one alarm, so a catch-up after days
 * without alarms blocks requests for well under the 30 s blockConcurrencyWhile allows;
 * the next alarms go on from there.
 */
const CHAIN_HOURS_PER_ALARM = 24;
/** Seconds a batch held back for a midnight's count is told to wait (holdForMidnight). */
const HELD_RETRY_S = 300;
/**
 * Call rows read at once where every row counts (GET /v0/stats, a version's read size), so
 * what the object holds stays this size however many rows are stored.
 */
const CALLS_PER_PAGE = 2000;
/** Score copies looked at at once by notesFor, and in one step of the midnight figures (statsStep) or of a midnight's count (countStep). */
const COPIES_PER_PAGE = 5000;
/** The most characters of a build's state in one row: callsigns, bands and modes are ASCII, so far under the 2 MB one value may hold. */
const STATS_STATE_CHARS = 500_000;
/** The wait before the next step of the midnight figures, in which other requests are answered. */
const STATS_STEP_MS = 1000;
/** The wait before a request that finds the figures unfinished has a step tried again, should none be due sooner. */
const STATS_RETRY_MS = 60_000;
/** The wait before a step of a midnight's count (checkReads) that failed or was cut off is tried again, whoever asks. */
const READ_RETRY_MS = 60_000;
/** The times one hour's work is begun while a midnight waits for its count, should it be cut off (beginHour). */
const HOUR_TRIES = 3;
const FINGERPRINTS_PER_REPLY = 500;
/** Records put in the index by called station and in the running counts in one step, and steps in one alarm. */
const CALLED_STEP = 1000;
const CALLED_STEPS_PER_ALARM = 20;
/** Calls made this long before a request or later are read one by one, not from the counts: dx_calls_10m's 600 s. */
const CALLED_RECENT_MS = 600_000;
/**
 * A page of GET /v0/scores stops before the copy that would take its stored notes past this
 * many characters, whatever its limit, so a page stays well inside the object's memory and the
 * call's size limit however large the copies grow; a copy larger than this comes alone.
 */
export const SCORES_PAGE_CHARS = 8_000_000;
/** At most this many stored band-change rows are deleted by one alarm. */
const BAND_CHANGES_PER_ALARM = 1000;
/** At most this many unfollowed copies are deleted by one alarm, oldest first. */
const UNFOLLOWED_PER_ALARM = 5000;
/** Score copies the hour's sweeps look at in one step, a second's work or less; other requests are answered between two. */
const SWEEP_STEP = 500;
/** An operator's number is drawn from the unused ones up to twice the count so far, and at least this. */
const OPERATOR_NUMBERS_MIN = 100;
/** An owner's call refused. */
type OwnerRefusal = { status: 400 | 404 | 409; why: string };
/** One version as the owner's routes list it. */
type Listed = ReturnType<Outcomes["listVersions"]>["versions"][number];

/**
 * The program names counted under their own names. A name is added here by a change to
 * this list once the project has checked it is a real program. Being listed grants
 * nothing else (decision 94). Every other stated name is counted as `other`, so no name a
 * sender chooses is ever stored or published.
 */
export const LISTED_PROGRAMS = [
  "osn-companion", "nexus", "wsjt-x", "jtdx", "mshv", "js8call", "n1mm", "n3fjp", "log4om", "dx4win", "ve7cc",
  "gridtracker", "fldigi", "cqrlog", "dxlab", "hrd", "swisslog", "logger32", "aclog", "rumlog", "maclogger",
  "dxspider", "ar-cluster", "cc-cluster", "jimmynext",
];
/** Names a listed program sent before it took its listed name, counted under the listed one. */
const OLD_NAMES = new Map([["companion", "osn-companion"]]); // the Companion 0.1.0 to 0.2.2
const VERSION = /^\d{1,4}(\.\d{1,4}){0,3}(-(alpha|beta|rc)\d{0,3})?$/;

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * The program a request names: its `app` field, else a User-Agent that is nothing but
 * name/version. A listed name is counted under itself, with its version when that looks
 * like one ("-" otherwise); any other name as `other`; none as `unknown`. A listed
 * program's old name counts as its listed one.
 */
export function programOf(app: unknown, userAgent: string | null): { program: string; version: string } {
  const parse = (v: unknown) => {
    const m = typeof v === "string" ? /^([^/\s]+)\/(\S+)$/.exec(v.trim()) : null;
    if (!m) return undefined;
    const program = m[1]!.toLowerCase();
    return { program: OLD_NAMES.get(program) ?? program, version: m[2]! };
  };
  const stated = parse(app) ?? parse(userAgent);
  if (!stated) return { program: "unknown", version: "-" };
  if (!LISTED_PROGRAMS.includes(stated.program)) return { program: "other", version: "-" };
  return { program: stated.program, version: VERSION.test(stated.version) ? stated.version : "-" };
}

/**
 * What a refusal is counted as: the field its message names, or `limit`. A field the
 * client made up is counted without its name, so nothing a client chooses is published.
 */
export function resultOf(error: Refusal | string): string {
  const why = typeof error === "string" ? error : error.why;
  if (typeof error !== "string" && error.status === 429) return "refused:limit";
  if (why.endsWith(": not a known field")) return "refused:unknown-field";
  return `refused:${why.includes(":") ? why.slice(0, why.indexOf(":")) : "object"}`;
}

const fieldOf = (json: unknown, key: string): unknown => (typeof json === "object" && json !== null ? (json as Record<string, unknown>)[key] : undefined);
const isTest = (call: unknown) => typeof call === "string" && base(call.trim().toUpperCase()) === "Q0TEST";
const TABLES = ["outcome_rows", "station_rows", "score_rows"] as const;
type Table = (typeof TABLES)[number];
/** The callsign a row is held under. */
const CALL: Record<Table, string> = {
  outcome_rows: "outcome_rows.record ->> 'call'",
  station_rows: "station_rows.record ->> 'call'",
  score_rows: "score_rows.note ->> 'call'",
};
/** The same, unqualified, for the partial indexes of the forms with a prefix or suffix. */
const HELD: Record<Table, string> = { outcome_rows: "record ->> 'call'", station_rows: "record ->> 'call'", score_rows: "note ->> 'call'" };
/** True for a row held under a callsign with a prefix or suffix (Q0TEST/P), the index's condition. */
const SUFFIXED = (t: Table) => `instr(${HELD[t]}, '/') > 0`;
/** `?, ?, ...`, one for each of `values`. */
const marks = (values: unknown[]) => values.map(() => "?").join(", ");
/** True for a row stored no later than a removal request for its callsign, one made before `before` (ms) where given. */
const asideSql = (t: Table, before?: number) =>
  `EXISTS (SELECT 1 FROM set_aside s WHERE s.call = ${CALL[t]} AND ${t}.at <= s.at${before === undefined ? "" : ` AND s.at < ${before}`})`;
const SET_ASIDE = Object.fromEntries(TABLES.map((t) => [t, asideSql(t)])) as Record<Table, string>;
/**
 * True for a call record `o` that followed the score copy `s` (a table or its alias) within
 * `windowMs`, by the same callsign, band and mode. The times are compared in ms; the lines
 * before that only bound `t`, a second wide of it at each end, so that the index on it finds
 * the few records near the copy instead of every record being read for every copy. A `t`
 * held as text sorts after every number, so it has a range of its own.
 */
const followed = (s: string, windowMs: number) => `o.record ->> 'kind' = 'call'
  AND o.record ->> 'call' = ${s}.note ->> 'call'
  AND o.record ->> 'band' = ${s}.note ->> 'band'
  AND o.record ->> 'mode' = ${s}.note ->> 'mode'
  AND ((o.record ->> 't' >= ${s}.at / 1000 - 1 AND o.record ->> 't' <= (${s}.at + ${windowMs}) / 1000 + 1) OR o.record ->> 't' >= '')
  AND (o.record ->> 't') * 1000 BETWEEN ${s}.at AND ${s}.at + ${windowMs}`;

export class Outcomes extends DurableObject<Env> {
  private intake: Intake;
  /** CALLS_PER_PAGE and COPIES_PER_PAGE; tests set them smaller. */
  private callsPerPage = CALLS_PER_PAGE;
  private copiesPerPage = COPIES_PER_PAGE;
  /** Decision 151's size; tests set it smaller. */
  private readSize: Size = { calls: MIN_ATTEMPTS, operators: MIN_USERS };
  /** CALLED_STEP and CALLED_STEPS_PER_ALARM; tests set them smaller. */
  private calledStep = CALLED_STEP;
  private calledSteps = CALLED_STEPS_PER_ALARM;
  /** UNFOLLOWED_KEPT_MS and UNFOLLOWED_PER_ALARM; tests set them. */
  private unfollowedKeptMs = UNFOLLOWED_KEPT_MS;
  private unfollowedPerAlarm = UNFOLLOWED_PER_ALARM;
  /** SWEEP_STEP; tests set it smaller. */
  private sweepStep = SWEEP_STEP;
  /** Version 0's contact step: the CONTACT_CURVE setting, as before versions. */
  private contact: ReturnType<typeof parseContact>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    // Nothing proves a callsign, so nothing is keyed by one: a row is a repeat only when
    // every field is the same, and no row is ever replaced.
    sql.exec("CREATE TABLE IF NOT EXISTS outcome_rows (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, sender TEXT, record TEXT UNIQUE)");
    sql.exec("CREATE TABLE IF NOT EXISTS station_rows (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, record TEXT UNIQUE)");
    sql.exec("CREATE TABLE IF NOT EXISTS score_rows (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, note TEXT)");
    // One random value a day, deleted when the day is over, so that the markers made from
    // it cannot be traced back to an address afterwards.
    sql.exec("CREATE TABLE IF NOT EXISTS salts (day INTEGER PRIMARY KEY, salt TEXT)");
    // Counts for the hour, keyed by the day's marker of the address, never the address.
    sql.exec("CREATE TABLE IF NOT EXISTS counts (hour INTEGER, key TEXT, n INTEGER, PRIMARY KEY (hour, key))");
    // Removal requests (decision 75): what was held under `call` when the request came, at
    // `at`, is set aside and deleted 30 days later. A request may come twice, so a callsign
    // may have more than one line.
    sql.exec("CREATE TABLE IF NOT EXISTS set_aside (call TEXT, at INTEGER, PRIMARY KEY (call, at))");
    // Cards withheld at a callsign's request (decision 170 (6)), and since when (ms): kept
    // until the removal is undone, past the 30 days after which its set-aside records are
    // deleted (the owner's call, 2026-12-13). Every set-aside callsign is on it, those from
    // before the list existed included, from their first request.
    sql.exec("CREATE TABLE IF NOT EXISTS cards_withheld (call TEXT PRIMARY KEY, at INTEGER)");
    sql.exec("INSERT OR IGNORE INTO cards_withheld (call, at) SELECT call, MIN(at) FROM set_aside GROUP BY call");
    // Calls counted by the program that says it sent them, for the public list of programs.
    // No callsign, locator or address: `test` only says the callsign was Q0TEST.
    sql.exec("CREATE TABLE IF NOT EXISTS program_days (day TEXT, program TEXT, version TEXT, kind TEXT, result TEXT, test INTEGER, n INTEGER, PRIMARY KEY (day, program, version, kind, result, test))");
    // All-time figures, without versions, so the table stays bounded however many versions are sent.
    sql.exec("CREATE TABLE IF NOT EXISTS program_totals (program TEXT, kind TEXT, result TEXT, test INTEGER, n INTEGER, last_day TEXT, PRIMARY KEY (program, kind, result, test))");
    // Today's figures of GET /v0/stats, kept for the hour they were built in, so that a
    // restart or a removal within the hour cannot change them.
    // Kept until the day is over: the hours' replies are also served together, as served.
    sql.exec("CREATE TABLE IF NOT EXISTS stats_today (hour INTEGER PRIMARY KEY, reply TEXT)");
    // The operators figure as of each Monday 00:00 UTC (in ms), stored once and never changed.
    sql.exec("CREATE TABLE IF NOT EXISTS stats_weeks (week INTEGER PRIMARY KEY, operators INTEGER)");
    // The records and gate sections of GET /v0/stats as of a UTC midnight (in ms), the latest
    // only: they count nothing after it, so they are built once a day and again at a removal. After a
    // midnight the row before it stays, and is given, until the new one is built (previousStats).
    sql.exec("CREATE TABLE IF NOT EXISTS stats_midnight (midnight INTEGER PRIMARY KEY, reply TEXT)");
    // `aside` is the removals standing when a row was counted (asideNow): a row for any others is not
    // given, should a removal or an undo have failed to delete it. A row without one is of the code
    // before 2026-12-23, which deleted it at each: found here, before this object takes any, it is of now.
    if (!sql.exec<{ name: string }>("PRAGMA table_info(stats_midnight)").toArray().some((c) => c.name === "aside")) sql.exec("ALTER TABLE stats_midnight ADD COLUMN aside TEXT");
    sql.exec("UPDATE stats_midnight SET aside = ? WHERE aside IS NULL", this.asideNow());
    // Those sections while they are being built, a step at a time (statsStep): `build` is what they
    // are built for, `after` the call time (s) counted up to, and `hour` the last UTC hour (in ms)
    // whose own work was begun (beginHour), so that an alarm between two hours does a step alone. At
    // most one row. `state` held the counts so far until 2026-12-23 and is left empty.
    sql.exec("CREATE TABLE IF NOT EXISTS stats_build (one INTEGER PRIMARY KEY, build TEXT, after INTEGER, state TEXT, hour INTEGER)");
    // The counts so far, one JSON text cut into pieces in order, since it grows with the operators and
    // one value holds 2 MB at most. They name operators and go with the last step or a removal.
    sql.exec("CREATE TABLE IF NOT EXISTS stats_build_state (n INTEGER PRIMARY KEY, text TEXT)");
    // Decision 118: the hash chain, one line per UTC hour (`hour` in ms), as src/fingerprints.ts
    // says. No route gives `salt` or `line_salt` before the version's read. `blind` is given
    // only to the owner, by the owner-only read of a version and for its graded hours alone
    // (D3, the owner's call of 2026-12-07), and is never published.
    sql.exec("CREATE TABLE IF NOT EXISTS fingerprints (hour INTEGER PRIMARY KEY, salt TEXT, blind TEXT, line_salt TEXT, commitment TEXT, hash TEXT)");
    // Each row as hashed (decision 119), by the hour and the record's id. A row removed since,
    // or set aside when hashed, is `gone`, and loses its text when the record is deleted; its leaf
    // stays for the read.
    sql.exec("CREATE TABLE IF NOT EXISTS chain_rows (hour INTEGER, id INTEGER, leaf TEXT, row TEXT, gone INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (hour, id))");
    // The second row of a call hashed while its copy (`copy`, by id) was set aside by a removal
    // made before the call came: as it is with that copy, hashed as removed, so that an undo can
    // bring it back in place of the first. It loses its text with the copy or the call.
    sql.exec("CREATE TABLE IF NOT EXISTS chain_withheld (hour INTEGER, id INTEGER, copy INTEGER, leaf TEXT, row TEXT, gone INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (hour, id))");
    // Removals and undos of hashed rows; `hour` is the hour they are committed in, null until then.
    sql.exec("CREATE TABLE IF NOT EXISTS chain_lines (id INTEGER PRIMARY KEY AUTOINCREMENT, hour INTEGER, line TEXT)");
    // Decision 119's numbered operators, by base callsign, afresh in each version: a random
    // unused number at the first hashed call (a record's call is stored as its base callsign).
    // Forgotten when the operator's records are deleted.
    sql.exec("CREATE TABLE IF NOT EXISTS chain_operators (version TEXT, call TEXT, n INTEGER, PRIMARY KEY (version, call))");
    // Decision 118: the announced score versions, add-only. `params` is the canonical JSON
    // its `hash` was taken over, never changed; `checked` is the last midnight whose count
    // was looked at, `read` the first at which it met the size, `undecided` the eight-week
    // midnight it did not.
    sql.exec(`CREATE TABLE IF NOT EXISTS score_versions (id INTEGER PRIMARY KEY, hash TEXT NOT NULL, params TEXT NOT NULL, start INTEGER NOT NULL,
      announced INTEGER NOT NULL, withdrawn INTEGER, read INTEGER, undecided INTEGER, checked INTEGER)`);
    // A midnight's count while it is being made, a step at a time (checkReads): the version and the
    // midnight, `after` the call time (s) counted up to, and `retry` (ms), before which no step is tried
    // again after one that did not finish (0: the last one did). At most one row. `read_counts` holds
    // the attempts seen by operator, and goes with the last step. Neither is given or logged.
    sql.exec("CREATE TABLE IF NOT EXISTS read_build (one INTEGER PRIMARY KEY, version INTEGER, midnight INTEGER, after INTEGER, retry INTEGER)");
    sql.exec("CREATE TABLE IF NOT EXISTS read_counts (call TEXT PRIMARY KEY, n INTEGER)");
    // The last UTC hour (ms) whose own work was begun while a midnight waited, the times it was, and
    // whether it was done (beginHour). Apart from stats_build's `hour`, which goes with the figures.
    sql.exec("CREATE TABLE IF NOT EXISTS read_hour (one INTEGER PRIMARY KEY, hour INTEGER, tries INTEGER, done INTEGER)");
    // The paged reads of every call (callPages) go by the call's time, and the copies a page
    // of calls can be matched to by theirs (notesFor), each a range of an index, not a scan.
    sql.exec("CREATE INDEX IF NOT EXISTS outcome_rows_t ON outcome_rows (record ->> 't')");
    sql.exec("CREATE INDEX IF NOT EXISTS score_rows_at ON score_rows (at)");
    // Rows stored before 2026-12-05 under a callsign with a prefix or suffix (Q0TEST/P) were
    // never moved to the base callsign the intake has stored since, and none are stored so now:
    // indexed apart, so a removal or copy finds a callsign's other forms (formsOf) by reading
    // those rows only, not every row.
    for (const t of TABLES) sql.exec(`CREATE INDEX IF NOT EXISTS ${t}_suffixed ON ${t} (${HELD[t]}) WHERE ${SUFFIXED(t)}`);
    // Decision 154: each call record's id by the base callsign of the station called, for inputs
    // 12 to 14. Nothing else of the record is here, so a removal, an undo and a record sent again
    // show in outcome_rows alone. `called_to` holds the id up to which records have been looked at.
    sql.exec("CREATE TABLE IF NOT EXISTS called_rows (id INTEGER PRIMARY KEY, dx TEXT)");
    sql.exec("CREATE INDEX IF NOT EXISTS called_rows_dx ON called_rows (dx)");
    sql.exec("CREATE TABLE IF NOT EXISTS called_to (one INTEGER PRIMARY KEY, id INTEGER)");
    // Decision 226 (b): the history as running counts, so that a request reads a few numbers
    // however many records there are. `called_by` holds each call record held and not set aside, as
    // the counts do (CountedCall); `called_counts` and `called_totals` the counts by station called,
    // by caller and in all, a row going when it comes to nothing; `called_counted` the id up to
    // which records are looked at. Nothing else is kept, so a removal (decisions 75 and 219) takes
    // every row naming the operator out at once, and an undo puts them back. A record whose holding
    // changes goes into `called_redo` by the database itself, whichever code changes it: deleted,
    // set aside or back (a removal request made or undone for its callsign), or sent again (its
    // `at`). So code without the counts (a rollback) cannot leave them wrong; the history is
    // "filling" until each is done. called_rows and called_to are kept as before, for that code.
    sql.exec("CREATE TABLE IF NOT EXISTS called_by (id INTEGER PRIMARY KEY, dx TEXT, caller TEXT, call TEXT, key TEXT, ms INTEGER, counts INTEGER, ok INTEGER)");
    // By attempt key within a time: in a pileup many calls to one station share an FT8 cycle's second.
    sql.exec("CREATE INDEX IF NOT EXISTS called_by_key ON called_by (dx, ms, key)");
    sql.exec("CREATE TABLE IF NOT EXISTS called_counts (dx TEXT, caller TEXT, n INTEGER, ok INTEGER, PRIMARY KEY (dx, caller))");
    sql.exec("CREATE TABLE IF NOT EXISTS called_totals (dx TEXT PRIMARY KEY, n INTEGER, ok INTEGER)");
    sql.exec("CREATE TABLE IF NOT EXISTS called_counted (one INTEGER PRIMARY KEY, id INTEGER)");
    sql.exec("CREATE TABLE IF NOT EXISTS called_redo (id INTEGER PRIMARY KEY)");
    sql.exec(`CREATE TRIGGER IF NOT EXISTS called_redo_on_delete AFTER DELETE ON outcome_rows WHEN OLD.record ->> 'kind' = 'call'
      BEGIN INSERT OR IGNORE INTO called_redo (id) VALUES (OLD.id); END`);
    sql.exec(`CREATE TRIGGER IF NOT EXISTS called_redo_on_sent AFTER UPDATE OF at ON outcome_rows WHEN NEW.record ->> 'kind' = 'call'
      BEGIN INSERT OR IGNORE INTO called_redo (id) VALUES (NEW.id); END`);
    for (const [name, change] of [["aside", "INSERT"], ["back", "DELETE"]]) {
      const row = change === "INSERT" ? "NEW" : "OLD";
      sql.exec(`CREATE TRIGGER IF NOT EXISTS called_redo_on_${name} AFTER ${change} ON set_aside BEGIN INSERT OR IGNORE INTO called_redo (id)
        SELECT id FROM outcome_rows WHERE record ->> 'call' = ${row}.call AND record ->> 'kind' = 'call'; END`);
    }
    // How far the hour's sweeps have looked at the score copies, by the time each was made (ms): every
    // copy made before `trimmed` and still held was found followed (dropUnfollowed), so was every one
    // before `swept` (dropScoresBefore), and every one before `cut` is cut (cutKeptScores). A followed
    // copy stays so while its call is held, so none is looked at again until a call record is deleted,
    // by whichever code: the database itself then has those past eight days looked at once more. (Only
    // records set aside for 30 days are deleted, so no copy younger than that loses its call.)
    sql.exec("CREATE TABLE IF NOT EXISTS score_looked (one INTEGER PRIMARY KEY, trimmed INTEGER NOT NULL, swept INTEGER NOT NULL, cut INTEGER NOT NULL)");
    sql.exec("INSERT OR IGNORE INTO score_looked (one, trimmed, swept, cut) VALUES (1, 0, 0, 0)");
    sql.exec(`CREATE TRIGGER IF NOT EXISTS score_looked_on_delete AFTER DELETE ON outcome_rows WHEN OLD.record ->> 'kind' = 'call'
      BEGIN UPDATE score_looked SET swept = 0 WHERE swept > 0; END`);
    // The records stored at or after a request, which it does not yet hold: as a rule none.
    sql.exec("CREATE INDEX IF NOT EXISTS outcome_rows_at ON outcome_rows (at)");

    const rows: IntakeRows = {
      insertOutcome: (at, r, from) => {
        // A set-aside record sent in again is a new upload: it comes back, as of now.
        sql.exec(`UPDATE outcome_rows SET at = ?, sender = ? WHERE record = ? AND ${SET_ASIDE.outcome_rows}`, at, from, canonical(r));
        return sql.exec("INSERT OR IGNORE INTO outcome_rows (at, sender, record) VALUES (?, ?, ?) RETURNING id", at, from, canonical(r)).toArray().length > 0;
      },
      putStation: (at, r) => {
        sql.exec(`UPDATE station_rows SET at = ? WHERE record = ? AND ${SET_ASIDE.station_rows}`, at, canonical(r));
        sql.exec("INSERT OR IGNORE INTO station_rows (at, record) VALUES (?, ?)", at, canonical(r));
      },
      count: (key, hour) => sql.exec<{ n: number }>("SELECT n FROM counts WHERE hour = ? AND key = ?", hour, key).toArray()[0]?.n ?? 0,
      bump: (key, hour) =>
        void sql.exec("INSERT INTO counts (hour, key, n) VALUES (?, ?, 1) ON CONFLICT (hour, key) DO UPDATE SET n = n + 1", hour, key),
      dropCountsBefore: (hour) => void sql.exec("DELETE FROM counts WHERE hour < ?", hour),
      dropSaltsBefore: (day) => void sql.exec("DELETE FROM salts WHERE day < ?", day),
      outcomesAfter: (id, limit) =>
        sql.exec<{ id: number; at: number; sender: string; record: string }>(`SELECT id, at, sender, record FROM outcome_rows WHERE id > ? AND NOT ${SET_ASIDE.outcome_rows} ORDER BY id LIMIT ?`, id, limit)
          .toArray()
          .map((r) => ({ id: r.id, at: r.at, from: r.sender, record: JSON.parse(r.record) as Outcome })),
      stations: () =>
        sql.exec<{ at: number; record: string }>(`SELECT at, record FROM station_rows WHERE NOT ${SET_ASIDE.station_rows} ORDER BY id`)
          .toArray()
          .map((r) => ({ at: r.at, record: JSON.parse(r.record) as Station })),
      insertScore: (at, note) => void sql.exec("INSERT INTO score_rows (at, note) VALUES (?, ?)", at, JSON.stringify(note)),
      scoresAfter: (id, limit) => {
        const page: { id: number; at: number; note: ScoreNote }[] = [];
        let chars = 0;
        for (const r of sql.exec<{ id: number; at: number; note: string }>(`SELECT id, at, note FROM score_rows WHERE id > ? AND NOT ${SET_ASIDE.score_rows} ORDER BY id LIMIT ?`, id, limit)) {
          if (page.length && chars + r.note.length > SCORES_PAGE_CHARS) break;
          chars += r.note.length;
          page.push({ id: r.id, at: r.at, note: JSON.parse(r.note) as ScoreNote });
        }
        return page;
      },
      // One step (SWEEP_STEP), from where the last one ended. Marked last: a step cut off is done again.
      dropScoresBefore: (before, windowMs) => {
        const from = this.looked().swept, to = this.stepEnd(from, before);
        sql.exec(
          `DELETE FROM score_rows WHERE at >= ? AND at < ? AND NOT EXISTS (SELECT 1 FROM outcome_rows o WHERE ${followed("score_rows", windowMs)})`,
          from, to);
        sql.exec("UPDATE score_looked SET swept = ?", to);
      },
    };
    this.contact = parseContact(env.CONTACT_CURVE);
    this.intake = new Intake({ now: () => Date.now(), rows, contact: this.contact });
    // Requests alone would leave the last hour's counts and the last day's salt in place
    // for as long as nobody sends anything, so an alarm clears them on every hour.
    ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(this.intake.sweep());
    });
  }

  async alarm(info?: AlarmInvocationInfo): Promise<void> {
    const hour = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
    if (!this.hourDue(hour, info?.isRetry === true)) { // an alarm for a step
      // The next hour's is set, and written (sync), first, so a step cut off neither loses it nor is tried again as the hour's work.
      await this.ctx.storage.setAlarm(this.afterCutOff(hour + HOUR_MS));
      const left = this.leftToNextHour(hour);
      await this.ctx.storage.sync();
      if (left) console.error(left);
      return this.step(hour + HOUR_MS);
    }
    const waits = await this.beginHour(hour);
    this.dropBandChanges();
    await this.dropUnfollowed();
    this.dropSetAside();
    this.ctx.storage.sql.exec("DELETE FROM program_days WHERE day < ?", utcDay(Date.now() - PROGRAM_DAYS_KEPT * DAY_MS));
    const before = Date.now() - SCORES_KEPT_MS;
    const next = this.intake.sweep();
    this.cutKeptScores();
    // One step does as a rule; the first look at all that is held, and one after a deletion, take many.
    while (this.looked().swept < before) {
      await this.betweenSteps();
      this.intake.sweep();
      this.cutKeptScores();
    }
    if (!waits) await this.ctx.storage.setAlarm(next);
    // Built on the hour whether or not anyone asks, so no hour or week is missing for want of a visitor.
    this.today();
    this.weeks();
    // Last, so that a fault in the chain cannot cost anything above.
    await this.chainHours();
    if (waits) {
      this.ctx.storage.sql.exec("UPDATE read_hour SET done = 1");
      await this.ctx.storage.setAlarm(this.afterCutOff(next));
    }
    // A midnight's count and the day's figures, begun here at the first alarm after midnight; the
    // rest of their steps have alarms of their own.
    await this.step(next);
    this.tryIndexCalled(this.calledSteps);
  }

  /**
   * Whether an alarm in `hour` is for the hour's own work, not for a step alone: that work was not
   * begun, or (`isRetry`) the runtime tries it again. Where it was begun with a midnight waiting for
   * its count, it is due again until done, HOUR_TRIES times in all, whatever cut it off.
   */
  private hourDue(hour: number, isRetry: boolean): boolean {
    const sql = this.ctx.storage.sql;
    const begun = sql.exec<{ tries: number; done: number }>("SELECT tries, done FROM read_hour WHERE hour = ?", hour).toArray()[0];
    if (begun) return !begun.done && begun.tries < HOUR_TRIES;
    return isRetry || sql.exec("SELECT 1 FROM stats_build WHERE hour = ?", hour).toArray().length === 0;
  }

  /**
   * What to log, once an hour, where `hour`'s work was cut off HOUR_TRIES times and so a midnight waits
   * for the next hour's: `tries` is put one past them, written with the alarm's own sync. Else undefined.
   */
  private leftToNextHour(hour: number): string | undefined {
    const v = this.versions().find((x) => this.midnightDue(x.id) !== null);
    if (!v || this.countDue()) return;
    if (this.ctx.storage.sql.exec("UPDATE read_hour SET tries = tries + 1 WHERE hour = ? AND done = 0 AND tries = ? RETURNING tries", hour, HOUR_TRIES).toArray().length === 0) return;
    return `reads: version ${v.id}'s count at ${hourName(this.midnightDue(v.id)!)}: the hour's work did not finish in ${HOUR_TRIES} tries, left to the next hour`;
  }

  /** The alarm to set before a step, should it be cut off before it sets its own: `next`, the next hour's, or a minute on where a midnight's count is due. */
  private afterCutOff(next: number): number {
    return this.countDue() ? Math.min(Date.now() + READ_RETRY_MS, next) : next;
  }

  /** One step, of a midnight's count where one is due, else of the midnight figures. `next` is the next hour's alarm. */
  private async step(next: number) {
    if (!(await this.checkReads(next))) await this.stepStats();
  }

  /**
   * Where the midnight figures are not finished, notes that `hour`'s own work is begun, before any
   * of it: should it be cut off, the alarms requests ask for while the figures are being built do
   * steps alone, and do not begin it again each minute. What it did not get to is done by the
   * runtime's own retry, if the next alarm was not yet set, or by the next hour's work: the chain
   * goes on from its last hour. Written (sync) at once, or a cut-off would lose the note too.
   *
   * Where a midnight waits for its count, which holds up undos and records sent again, that work is
   * not left to the next hour: an alarm a minute on is set and written with the note, so that work
   * cut off anywhere, by a lost process too, is tried again (hourDue). True then, and the next hour's
   * alarm is to be set once the work is done.
   */
  private async beginHour(hour: number): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    try {
      const waits = this.midnightWaits();
      if (!waits) this.clearCount(); // as a rule none: code without the steps made the count of one half made
      if (waits || !this.midnightStats()) {
        if (!this.midnightStats()) this.beginStats();
        if (waits) {
          sql.exec(`INSERT INTO read_hour (one, hour, tries, done) VALUES (1, ?, 1, 0)
            ON CONFLICT (one) DO UPDATE SET tries = iif(hour = excluded.hour, tries + 1, 1), hour = excluded.hour, done = 0`, hour);
          await this.ctx.storage.setAlarm(Math.min(Date.now() + READ_RETRY_MS, hour + HOUR_MS));
        } else sql.exec("UPDATE stats_build SET hour = ?", hour);
        await this.ctx.storage.sync();
      }
      return waits;
    } catch (e) {
      console.error("stats: the hour's work was not noted as begun:", e instanceof Error ? e.message : String(e));
      return false;
    }
  }

  /** A step of the midnight figures, where they are not finished, and an alarm for the next one. */
  private async stepStats() {
    if (this.midnightStats() || !this.tryStatsStep("alarm")) return;
    await this.ctx.storage.setAlarm(Date.now() + STATS_STEP_MS);
  }

  /**
   * One step of the index by called station: the next records by id, then how far it has got.
   * Records already stored and new ones go in the same way, so it may stop anywhere, even
   * between its two writes (the step is then done again), and code without it may run
   * meanwhile. True while there may be more.
   */
  private indexCalled(): boolean {
    const sql = this.ctx.storage.sql;
    const rows = sql.exec<{ id: number; dx: string | null }>(
      "SELECT id, CASE WHEN record ->> 'kind' = 'call' THEN record ->> 'dx' END AS dx FROM outcome_rows WHERE id > ? ORDER BY id LIMIT ?", this.calledTo(), this.calledStep).toArray();
    if (rows.length === 0) return false;
    const calls = rows.filter((r) => r.dx !== null).map((r) => [r.id, base(r.dx!)]);
    sql.exec("INSERT OR IGNORE INTO called_rows (id, dx) SELECT value ->> 0, value ->> 1 FROM json_each(?)", JSON.stringify(calls));
    sql.exec("INSERT OR REPLACE INTO called_to (one, id) VALUES (1, ?)", rows.at(-1)!.id);
    return rows.length === this.calledStep;
  }

  private calledTo(): number {
    return this.ctx.storage.sql.exec<{ id: number }>("SELECT id FROM called_to").toArray()[0]?.id ?? 0;
  }

  /**
   * One step of the running counts (decision 226 (b)): the next records by id, each added to the
   * counts of its station, then how far it has got, in one transaction, so that a step cut off
   * anywhere is done again whole. Records already stored and new ones go in the same way. True
   * while there may be more.
   */
  private countCalled(): boolean {
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const rows = sql.exec<{ id: number; record: string; aside: number }>(
        `SELECT id, record, ${SET_ASIDE.outcome_rows} AS aside FROM outcome_rows WHERE id > ? ORDER BY id LIMIT ?`, this.countedTo(), this.calledStep).toArray();
      if (rows.length === 0) return false;
      for (const r of rows) {
        if (r.aside) continue;
        const record = JSON.parse(r.record) as Outcome;
        const c = record.kind === "call" ? countedCall(record) : null;
        if (c) {
          this.recount(c, () => sql.exec("INSERT OR IGNORE INTO called_by (id, dx, caller, call, key, ms, counts, ok) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            r.id, c.dx, c.caller, c.call, c.key, c.ms, c.counts, c.ok));
        }
      }
      sql.exec("INSERT OR REPLACE INTO called_counted (one, id) VALUES (1, ?)", rows.at(-1)!.id);
      return rows.length === this.calledStep;
    });
  }

  /**
   * One step of the records whose holding changed (called_redo), in one transaction: each now held
   * and not set aside is in the counts, and each other is not. One not yet looked at is left to
   * countCalled. True while there may be more.
   */
  private countRedo(): boolean {
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const to = this.countedTo();
      const redo = sql.exec<{ id: number; record: string | null; aside: number; dx: string | null; ms: number | null; key: string }>(
        `SELECT r.id, outcome_rows.record, ${SET_ASIDE.outcome_rows} AS aside, b.dx, b.ms, b.key FROM called_redo r
         LEFT JOIN outcome_rows ON outcome_rows.id = r.id LEFT JOIN called_by b ON b.id = r.id LIMIT ?`, this.calledStep).toArray();
      for (const r of redo) {
        const held = r.record !== null && !r.aside;
        if (r.id <= to && !held && r.dx !== null) this.recount({ dx: r.dx, ms: r.ms, key: r.key }, () => sql.exec("DELETE FROM called_by WHERE id = ?", r.id));
        const c = r.id <= to && held && r.dx === null ? countedCall(JSON.parse(r.record!) as CallOutcome) : null;
        if (c) {
          this.recount(c, () => sql.exec("INSERT OR IGNORE INTO called_by (id, dx, caller, call, key, ms, counts, ok) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            r.id, c.dx, c.caller, c.call, c.key, c.ms, c.counts, c.ok));
        }
        sql.exec("DELETE FROM called_redo WHERE id = ?", r.id);
      }
      return redo.length === this.calledStep;
    });
  }

  /** Moves the counts by what `change` does to the records of one attempt key (keyCounts). */
  private recount(at: { dx: string; ms: number | null; key: string }, change: () => void) {
    const sql = this.ctx.storage.sql;
    const records = () => sql.exec<{ caller: string; counts: number; ok: number }>("SELECT caller, counts, ok FROM called_by WHERE dx = ? AND ms IS ? AND key = ?", at.dx, at.ms, at.key).toArray();
    const before = records();
    change();
    const after = records();
    // The records of one attempt key have one callsign, so one caller.
    const caller = (after[0] ?? before[0])?.caller;
    const was = keyCounts(before), is = keyCounts(after);
    if (caller === undefined || (was.n === is.n && was.ok === is.ok)) return;
    const add = "DO UPDATE SET n = n + excluded.n, ok = ok + excluded.ok";
    sql.exec(`INSERT INTO called_counts (dx, caller, n, ok) VALUES (?, ?, ?, ?) ON CONFLICT (dx, caller) ${add}`, at.dx, caller, is.n - was.n, is.ok - was.ok);
    sql.exec(`INSERT INTO called_totals (dx, n, ok) VALUES (?, ?, ?) ON CONFLICT (dx) ${add}`, at.dx, is.n - was.n, is.ok - was.ok);
    // A count come to nothing is not kept: it would name the caller after their records are gone.
    sql.exec("DELETE FROM called_counts WHERE dx = ? AND caller = ? AND n = 0 AND ok = 0", at.dx, caller);
    sql.exec("DELETE FROM called_totals WHERE dx = ? AND n = 0 AND ok = 0", at.dx);
  }

  /**
   * Every record whose holding changed, done now: after a removal, an undo or the 30-day deletion,
   * so that no request finds the history "filling" and no row of the counts names a removed
   * operator. A fault leaves the rest to the next step: the next upload takes 1,000 records and the
   * hourly alarm 20,000, redone records first, so the rows naming a removed operator go within the
   * hour unless the fault comes again (each time logged) or more than 20,000 records are to redo.
   */
  private tryRedo() {
    try {
      while (this.countRedo());
    } catch (e) {
      console.error("called stations: not counted, the next step tries again:", e instanceof Error ? e.message : String(e));
    }
  }

  private countedTo(): number {
    return this.ctx.storage.sql.exec<{ id: number }>("SELECT id FROM called_counted").toArray()[0]?.id ?? 0;
  }

  /**
   * At most `steps` steps of the index and of the counts, records whose holding changed first. A fault costs
   * only the inputs kept until a later step mends it.
   */
  private tryIndexCalled(steps: number) {
    try {
      for (let i = 0; i < steps && this.indexCalled(); i++);
    } catch (e) {
      console.error("called stations: not indexed, the next step tries again:", e instanceof Error ? e.message : String(e));
    }
    try {
      for (let i = 0; i < steps && (this.countRedo() || this.countCalled()); i++);
    } catch (e) {
      console.error("called stations: not counted, the next step tries again:", e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * Inputs 12 to 14's counts at `now` (ms) for each station of `targets`, for a request by `call`:
   * calledBefore over every record held of calls to each, from the running counts. The counts hold
   * each attempt key's records not set aside as if all were stored and made more than 600 s before
   * (keyCounts); the keys for which that may not be so at `now` are read one by one, taken out of
   * the counts and worked out by calledBefore: calls made in the last 600 s or later, or with a
   * record stored at or after `now`. A request reads a few rows a station and those records, however
   * many records there are.
   */
  private calledBefore(targets: string[], call: string, now: number): { state: HistoryState; of?: Map<string, CalledBefore> } {
    const sql = this.ctx.storage.sql;
    try {
      if (sql.exec("SELECT 1 FROM outcome_rows WHERE id > ? LIMIT 1", this.countedTo()).toArray().length > 0) return { state: "filling" };
      if (sql.exec("SELECT 1 FROM called_redo LIMIT 1").toArray().length > 0) return { state: "filling" };
      const op = base(call), dxs = JSON.stringify([...new Set(targets.map(base))]);
      const of = new Map(sql.exec<{ dx: string; n: number; ok: number }>(
        `SELECT d.value AS dx, IFNULL(t.n, 0) - IFNULL(c.n, 0) AS n, IFNULL(t.ok, 0) - IFNULL(c.ok, 0) AS ok
         FROM json_each(?) d LEFT JOIN called_totals t ON t.dx = d.value LEFT JOIN called_counts c ON c.dx = d.value AND c.caller = ?`,
        dxs, op).toArray().map((r) => [r.dx, { n: r.n, ok: r.ok, n10m: 0 }]));
      // CROSS JOIN keeps SQLite to this order of tables: by the station alone it would read every
      // record of calls to it.
      const read = sql.exec<{ id: number; dx: string; caller: string; key: string; counts: number; ok: number }>(
        `SELECT b.id, b.dx, b.caller, b.key, b.counts, b.ok FROM json_each(?) d CROSS JOIN called_by b ON b.dx = d.value AND b.ms > ?
         UNION SELECT m.id, m.dx, m.caller, m.key, m.counts, m.ok FROM outcome_rows o CROSS JOIN called_by b ON b.id = o.id
           CROSS JOIN called_by m ON m.dx = b.dx AND m.ms IS b.ms AND m.key = b.key WHERE o.at >= ? AND b.dx IN (SELECT value FROM json_each(?))`,
        dxs, now - CALLED_RECENT_MS, now, dxs).toArray();
      const keys = new Map<string, typeof read>();
      for (const r of read) keys.set(r.key, [...(keys.get(r.key) ?? []), r]);
      for (const records of keys.values()) {
        // The operator's own are already out of what was read: called_counts takes them all out.
        if (records[0]!.caller === op) continue;
        const was = keyCounts(records), at = of.get(records[0]!.dx)!;
        at.n -= was.n;
        at.ok -= was.ok;
      }
      const dxOf = new Map(read.map((r) => [r.id, r.dx]));
      const by = new Map([...of.keys()].map((dx) => [dx, [] as { at: number; record: CallOutcome }[]]));
      for (const r of sql.exec<{ id: number; at: number; record: string }>(
        `SELECT outcome_rows.id, outcome_rows.at, outcome_rows.record FROM json_each(?) j CROSS JOIN outcome_rows ON outcome_rows.id = j.value
         WHERE outcome_rows.at < ? AND NOT ${SET_ASIDE.outcome_rows}`,
        JSON.stringify([...dxOf.keys()]), now)) {
        by.get(dxOf.get(r.id)!)!.push({ at: r.at, record: JSON.parse(r.record) as CallOutcome });
      }
      for (const [dx, list] of by) {
        const got = calledBefore(list, call, now), at = of.get(dx)!;
        at.n += got.n;
        at.ok += got.ok;
        at.n10m = got.n10m;
      }
      return { state: "ready", of };
    } catch (e) {
      console.error("score: the called stations' history failed:", e instanceof Error ? e.message : String(e));
      return { state: "failed" };
    }
  }

  /** The announced versions, oldest first. */
  private versions(): Version[] {
    return this.ctx.storage.sql
      .exec<{ id: number; hash: string; params: string; start: number; announced: number; withdrawn: number | null; read: number | null; undecided: number | null }>(
        "SELECT id, hash, params, start, announced, withdrawn, read, undecided FROM score_versions ORDER BY id")
      .toArray()
      .map((r) => ({ ...r, params: JSON.parse(r.params) as Version["params"] }));
  }

  /**
   * Decision 118's read, with decision 151's size: at the first 00:00 UTC at least 7 full
   * UTC days after a version's start at which its counted calls (calls made, and records
   * stored, from its start and before that midnight, each graded by a copy naming the
   * version) reach 3,000 from 150 operators, at most 100 from one, the version is read
   * there; if the midnight eight weeks after its start passes short of that, it is
   * undecided. Every midnight from the 7th is looked at once, in order, even after missed
   * alarms, and what is found is stored and never changed, in one transaction with its line
   * for the chain (midnightLine), which is published with the read and, like buildStats' gate,
   * gives neither count under the floor of operators.
   *
   * What is counted is what stood at that midnight, however late the look: a removal made
   * since does not count, and an undo waits for the look (undoSetAside). A midnight is looked
   * at only once the chain holds the hour two before it, which is hashed after it: every
   * removal made before the midnight then has its lines in the chain or in the next hour, so
   * the grader can tell whose calls the count may have been without.
   *
   * The count is made a step at a time, each in an alarm of its own, never in a request, so that
   * it costs the same however long the version has run. This does the next step, if one may be
   * tried now, and sets the alarm after it (`next`, the hour's, when nothing is left); false if
   * none was, or it failed. A step that fails or is cut off counts nothing and is tried again a minute
   * later, each time with an error logged, and the midnight figures' steps go on meanwhile.
   *
   * The rows a midnight's count reads stand still until it is written. New records and copies are
   * of after the midnight; records already held wait (holdForMidnight); an undo and a withdrawal
   * are refused; a removal made since does not count, and at the end of its 30 days the count is
   * begun again (dropSetAside); and a call held keeps every copy it can be matched to, whole for the
   * station called (`followed`, in the sweeps). test/reads-steps.test.ts lists every write to them.
   */
  private async checkReads(next: number): Promise<boolean> {
    const storage = this.ctx.storage, sql = storage.sql;
    const due = this.countDue();
    if (!due) return false;
    const { v, midnight } = due, name = `reads: version ${v.id}'s count at ${hourName(midnight)}`;
    try {
      const row = () => sql.exec<{ retry: number }>("SELECT retry FROM read_build WHERE version = ? AND midnight = ?", v.id, midnight).toArray()[0];
      if (!row()) {
        storage.transactionSync(() => {
          this.clearCount();
          sql.exec("INSERT INTO read_build (one, version, midnight, after, retry) VALUES (1, ?, ?, ?, 0)", v.id, midnight, v.start / 1000 - 1);
        });
      }
      const { retry } = row()!, now = Date.now();
      // Written (sync) before any step, so that one cut off leaves the alarm and the wait, and the figures' steps the time between.
      await storage.setAlarm(Math.min(retry > now ? retry : now + (this.midnightStats() ? READ_RETRY_MS : STATS_STEP_MS), next));
      if (retry <= now) sql.exec("UPDATE read_build SET retry = ?", now + READ_RETRY_MS);
      await storage.sync();
      if (retry > now) return false;
      if (retry) console.error(`${name}: the step before did not finish, trying again`);
      storage.transactionSync(() => this.countStep(v, midnight));
      await storage.setAlarm(this.countDue() || !this.midnightStats() ? Date.now() + STATS_STEP_MS : next);
      return true;
    } catch (e) {
      console.error(`${name}: a step failed, tried again in a minute:`, e instanceof Error ? e.message : String(e));
      return false;
    }
  }

  /** The version and midnight whose count is to be made now: the first waiting that the chain has reached (checkReads). */
  private countDue(): { v: Version; midnight: number } | undefined {
    const hashed = this.ctx.storage.sql.exec<{ hour: number | null }>("SELECT MAX(hour) AS hour FROM fingerprints").one().hour;
    for (const v of this.versions()) {
      const midnight = this.midnightDue(v.id);
      if (midnight !== null && hashed !== null && midnight - 2 * HOUR_MS <= hashed) return { v, midnight };
    }
  }

  /**
   * One step of the count of version `v`'s calls before `midnight`, as they stood then: the next
   * calls by time, at most a page of them and of the copies made meanwhile (statsStepEnd), added to
   * the attempts of each operator. The calls of one second are in one step, so each is matched as it
   * would be among them all (callPages), and only the number of an operator's attempts is wanted, so
   * the steps come to countVersion's `counted`. The last step writes what was found and clears the
   * count. Called in a transaction, so a step cut off is done again whole.
   */
  private countStep(v: Version, midnight: number) {
    const sql = this.ctx.storage.sql;
    const { after } = sql.exec<{ after: number }>("SELECT after FROM read_build").one(), end = midnight / 1000 - 1;
    const to = Math.min(end, this.statsStepEnd(after) ?? end);
    const seen = new Map<string, number>();
    for (const page of this.callPages(midnight, "at < ? AND (record ->> 't') <= ? AND (record ->> 't') > ?", midnight, to, after)) {
      for (const { user } of this.countVersion(v, page, midnight).attempts) seen.set(user, (seen.get(user) ?? 0) + 1);
    }
    for (const [call, n] of seen) sql.exec("INSERT INTO read_counts (call, n) VALUES (?, ?) ON CONFLICT (call) DO UPDATE SET n = n + excluded.n", call, n);
    if (to < end) return void sql.exec("UPDATE read_build SET after = ?, retry = 0", to);
    const size = sql.exec<Size>("SELECT IFNULL(SUM(MIN(n, ?)), 0) AS calls, COUNT(*) AS operators FROM read_counts", CAP).one(), shown = size.operators >= STATS_FLOOR;
    sql.exec("INSERT INTO chain_lines (hour, line) VALUES (NULL, ?)", midnightLine(v.id, hourName(midnight), shown ? size.calls : null, shown ? size.operators : null));
    if (size.calls >= this.readSize.calls && size.operators >= this.readSize.operators) sql.exec("UPDATE score_versions SET read = ? WHERE id = ?", midnight, v.id);
    else if (midnight === v.start + READ_BY_MS) sql.exec("UPDATE score_versions SET undecided = ? WHERE id = ?", midnight, v.id);
    sql.exec("UPDATE score_versions SET checked = ? WHERE id = ?", midnight, v.id);
    this.clearCount();
  }

  /** Forgets the count under way, if any: it is begun again where its midnight still waits. */
  private clearCount() {
    for (const t of ["read_build", "read_counts"]) this.ctx.storage.sql.exec(`DELETE FROM ${t}`);
  }

  /** The first midnight already passed at which version `id` could be read and that is not yet looked at, or null. */
  private midnightDue(id: number): number | null {
    const v = this.ctx.storage.sql
      .exec<{ start: number; checked: number | null }>("SELECT start, checked FROM score_versions WHERE id = ? AND withdrawn IS NULL AND read IS NULL AND undecided IS NULL", id)
      .toArray()[0];
    if (!v) return null;
    const m = Math.max((v.checked ?? v.start) + DAY_MS, v.start + READ_FROM_MS);
    return m <= Date.now() && m <= v.start + READ_BY_MS ? m : null;
  }

  /** Whether a midnight of a running version waits for its count (checkReads). */
  private midnightWaits(): boolean {
    return this.versions().some((v) => this.midnightDue(v.id) !== null);
  }

  /**
   * What to answer in place of taking `records`, or null to take them. A set-aside record sent again
   * comes back as of now (insertOutcome), so out of a midnight it stood at that still waits for its
   * count; and once counted, while the chain does not hold the midnight's own hour (as a rule until
   * 01:00), a record of that hour would leave no row there. Until then a batch with any record already
   * held waits whole, nothing of it stored. Whether that record is set aside, or when it was stored,
   * which a removal can change, makes no difference, so that the answer does not tell a sender that a
   * callsign was removed. The look is the alarm's (checkReads), never made here.
   *
   * The intake's checks and limits come before any record is looked for. Batches are counted for this
   * apart (tryOutcomes), so that waiting uses up nothing of what a client may send afterwards.
   */
  private holdForMidnight(records: unknown, from: string): AddResult | null {
    const sql = this.ctx.storage.sql;
    const open = () => this.midnightWaits()
      || sql.exec("SELECT 1 FROM score_versions WHERE checked > ? + (SELECT MAX(hour) FROM fingerprints) LIMIT 1", HOUR_MS).toArray().length > 0;
    if (!open()) return null;
    let held = false;
    const { error } = this.intake.tryOutcomes(records, from, (r) => {
      held ||= sql.exec("SELECT 1 FROM outcome_rows WHERE record = ?", canonical(r)).toArray().length > 0;
    });
    // Over the limit, some records were not looked for, so none is taken: each is to be sent again.
    if (error?.status === 429) return { accepted: 0, refused: (records as unknown[]).map((_, i) => ({ i, why: error.why })), error };
    if (!held) return null; // the intake refuses what is no list, or too long
    this.wakeForCount();
    return { accepted: 0, refused: [], error: { status: 503, why: "busy: the server is making its count of the midnight before; send this batch again in a few minutes", retryAfter: HELD_RETRY_S } };
  }

  /** Where a midnight waits for its count, has the alarm come within a minute, should none be due sooner. */
  private wakeForCount() {
    if (this.midnightWaits()) this.wakeWithin(READ_RETRY_MS);
  }

  /**
   * The call rows not set aside (by a removal made before `asideBefore`, where given) that
   * match `where`, by the time of the call, a page at a time. The calls made in one second are never split between pages: decision 43 compares
   * records of the same call, which share its time, so each page is matched as the whole
   * list would be (and notesFor finds a call's copies whatever page it is in).
   */
  private *callPages(asideBefore: number | undefined, where: string, ...bindings: number[]): Generator<StoredCall[]> {
    const sql = this.ctx.storage.sql;
    const select = `SELECT id, at, sender, record, record ->> 't' AS t FROM outcome_rows
      WHERE record ->> 'kind' = 'call' AND ${where} AND NOT ${asideSql("outcome_rows", asideBefore)}`;
    type Row = { id: number; at: number; sender: string; record: string; t: number };
    // A record's `t` is a whole number from 0 (src/intake.ts).
    for (let after = -1; ;) {
      let page = sql.exec<Row>(`${select} AND (record ->> 't') > ? ORDER BY record ->> 't', id LIMIT ?`, ...bindings, after, this.callsPerPage).toArray();
      const full = page.length === this.callsPerPage;
      if (full) {
        after = page.at(-1)!.t;
        const second = sql.exec<Row>(`${select} AND (record ->> 't') = ? ORDER BY id`, ...bindings, after).toArray();
        page = page.filter((r) => r.t !== after).concat(second);
      }
      if (page.length) yield page.map((r) => ({ id: r.id, at: r.at, from: r.sender, record: JSON.parse(r.record) as CallOutcome }));
      if (!full) return;
    }
  }

  /**
   * The Gate 0 count of version `v`: calls made, and records stored, from its start (D1, the
   * owner's call of 2026-12-07: a record the server held before the start was not made after
   * it, and its row lies in an hour the read does not open), graded by copies naming it. Its
   * `counted` is the size the read is tested on, before decision 118's marker cap.
   */
  private countVersion(v: Version, calls: StoredCall[], asideBefore?: number) {
    const since = calls.filter((c) => c.record.t * 1000 >= v.start && c.at >= v.start);
    return countCalls(since, this.notesFor(since, `AND NOT ${asideSql("score_rows", asideBefore)}`), v.start / 1000, undefined, v.id);
  }

  /** The owner's list of versions, with the attempts used. */
  listVersions() {
    const iso = (ms: number | null) => (ms === null ? null : hourName(ms));
    const list = this.versions();
    return {
      attempts: attempts(list),
      versions: list.map((v) => ({
        version: v.id, hash: v.hash, start: iso(v.start), announced: new Date(v.announced).toISOString(),
        withdrawn: v.withdrawn === null ? null : new Date(v.withdrawn).toISOString(), read: iso(v.read), undecided: iso(v.undecided), params: v.params,
      })),
    };
  }

  /**
   * Records an announcement (decision 118, owner-only): `version` the next number, `start`
   * a 00:00 UTC at least a day ahead, `params` the version's numbers and `hash` their
   * SHA-256 as the owner announces it. Refused unless the hash matches, the version before
   * it has been read or withdrawn, and an attempt is left. Nothing about it can be changed
   * afterwards; it can only be withdrawn.
   */
  async announce(json: unknown): Promise<{ error?: OwnerRefusal; value?: Listed }> {
    const b = (typeof json === "object" && json !== null && !Array.isArray(json) ? json : {}) as Record<string, unknown>;
    const extra = Object.keys(b).find((k) => !["version", "start", "hash", "params"].includes(k));
    if (extra) return { error: { status: 400, why: `${extra}: not a known field` } };
    const id = b.version as number;
    const start = typeof b.start === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(b.start) ? strictIso(b.start) : NaN;
    const now = Date.now();
    const list = this.versions();
    const bad = badAnnouncement(id, start);
    if (bad) return { error: bad };
    const checked = checkParams(b.params);
    if (!checked.ok) return { error: { status: 400, why: checked.why } };
    // Decision 118: calls made during the notice are not in the fit, so the cut is not after now.
    if (Date.parse(checked.params.cut) > now) return { error: { status: 400, why: "params.cut: the fit cut cannot be later than the announcement" } };
    const hash = await paramsHash(checked.params);
    if (b.hash !== hash) return { error: { status: 400, why: `hash: must be the SHA-256 of the canonical params, ${hash}` } };
    const refused = refuseAnnouncement(list, id, start, now);
    if (refused) return { error: refused };
    this.ctx.storage.sql.exec("INSERT INTO score_versions (id, hash, params, start, announced) VALUES (?, ?, ?, ?, ?)", id, hash, canonicalJson(checked.params), start, now);
    return { value: this.listVersions().versions.find((v) => v.version === id) };
  }

  /**
   * Withdraws a version before its read (decision 118: a fail). Before its start it never
   * starts; while it runs, scores are version 0's, hidden, until the next one starts. While a
   * midnight already passed waits for its count (checkReads), it is refused, so a version whose
   * read has come is read, not withdrawn.
   */
  withdraw(id: unknown): { error?: OwnerRefusal; value?: Listed } {
    this.wakeForCount();
    const v = this.versions().find((x) => x.id === id);
    if (!v) return { error: { status: 404, why: "version: no such version" } };
    if (v.read !== null || v.undecided !== null) return { error: { status: 409, why: `version ${v.id}: already read` } };
    if (v.withdrawn !== null) return { error: { status: 409, why: `version ${v.id}: already withdrawn` } };
    if (this.midnightDue(v.id) !== null) return { error: { status: 409, why: `version ${v.id}: a midnight's count is not written yet: try again in a few minutes` } };
    this.ctx.storage.sql.exec("UPDATE score_versions SET withdrawn = ? WHERE id = ?", Date.now(), v.id);
    return { value: this.listVersions().versions.find((x) => x.version === v.id) };
  }

  /**
   * Decision 118's read of a version, owner-only, for publication: the salts and rows of
   * the hours from its start to its read (readOut). Refused for version 0, before the
   * read's midnight has been reached, for an undecided or withdrawn version, and until the
   * chain holds the read's last hour. Beside it, in `owner_only`, the blind salts of the
   * graded hours, so the owner's grader can work out each row's blind again from the
   * private export (D3, the owner's call of 2026-12-07). They are never published:
   * tools/verify-read.mjs --publish writes the read without them.
   */
  async readVersion(id: unknown): Promise<{ error?: OwnerRefusal; value?: Awaited<ReturnType<Outcomes["readOut"]>> & { owner_only: { blind_salts: Record<string, string> } } }> {
    if (id === 0) return { error: { status: 409, why: "version 0 is never graded and never read" } };
    this.wakeForCount();
    const v = this.versions().find((x) => x.id === id);
    if (!v) return { error: { status: 404, why: "version: no such version" } };
    if (v.withdrawn !== null) return { error: { status: 409, why: `version ${v.id}: withdrawn, a fail; it has no read` } };
    if (v.undecided !== null) return { error: { status: 409, why: `version ${v.id}: undecided at ${hourName(v.undecided)}, short of the size; no attempt used` } };
    if (v.read === null) return { error: { status: 409, why: `version ${v.id}: the read's conditions have not been met at any midnight yet` } };
    try {
      const read = await this.readOut(v.start, v.read, v.id);
      const salts = this.ctx.storage.sql
        .exec<{ hour: number; blind: string }>("SELECT hour, blind FROM fingerprints WHERE hour >= ? AND hour < ? ORDER BY hour", v.start, v.read)
        .toArray();
      return { value: { ...read, owner_only: { blind_salts: Object.fromEntries(salts.map((s) => [hourName(s.hour), s.blind])) } } };
    } catch (e) {
      return { error: { status: 409, why: e instanceof Error ? e.message : String(e) } };
    }
  }

  /**
   * Decision 78: a copy past the eight days is kept only because calls followed it, so its
   * list is cut to the stations those calls went to, matched as the Gate 0 analysis
   * matches them. A cut copy is marked in its note and not read again: only the copies the sweep
   * has looked at since the last cut are. The + keeps the grouping from walking every copy in id
   * order, so that the index on `at` finds them.
   */
  private cutKeptScores() {
    const sql = this.ctx.storage.sql, { cut: from, swept: to } = this.looked();
    const rows = sql.exec<{ id: number; note: string; dx: string }>(
      `SELECT s.id, s.note, json_group_array(o.record ->> 'dx') AS dx
       FROM score_rows s JOIN outcome_rows o ON ${followed("s", SCORE_USED_MS)}
       WHERE s.at >= ? AND s.at < ? AND s.note ->> 'cut' IS NULL
       GROUP BY +s.id`,
      from, to,
    ).toArray();
    for (const r of rows) {
      const called = new Set((JSON.parse(r.dx) as string[]).map(base));
      const note = JSON.parse(r.note) as ScoreNote;
      const cut: ScoreNote = { ...note, scores: note.scores.filter((s) => called.has(base(s.call))), cut: true };
      if (note.inputs) cut.inputs = { ...note.inputs, of: Object.fromEntries(Object.entries(note.inputs.of).filter(([dx]) => called.has(dx))) };
      sql.exec("UPDATE score_rows SET note = ? WHERE id = ?", JSON.stringify(cut), r.id);
    }
    if (to > from) sql.exec("UPDATE score_looked SET cut = ?", to);
  }

  /** How far the sweeps have looked at the score copies (score_looked). */
  private looked() {
    return this.ctx.storage.sql.exec<{ trimmed: number; swept: number; cut: number }>("SELECT trimmed, swept, cut FROM score_looked").one();
  }

  /** The time (ms) a step of the sweeps ends before, that looks at the copies made from `from`, at most `to`: SWEEP_STEP of them, or more made in one ms. */
  private stepEnd(from: number, to: number): number {
    const next = this.ctx.storage.sql
      .exec<{ at: number }>("SELECT at FROM score_rows WHERE at >= ? AND at < ? ORDER BY at LIMIT 1 OFFSET ?", from, to, this.sweepStep).toArray()[0]?.at;
    return next === undefined ? Math.max(from, to) : Math.max(next, from + 1);
  }

  /** Writes what a step of the sweeps did, so that a cut-off does not undo it, and lets the requests that wait be answered. */
  private async betweenSteps() {
    await this.ctx.storage.sync();
    await new Promise((go) => setTimeout(go, 1));
  }

  /**
   * Decision 118: adds every UTC hour not yet in the chain, from two hours before the first
   * alarm on. Hour H is hashed only once H + 1 has passed: a record's `t` may be up to ten
   * minutes ahead, so a copy that grades a record stored in H can be made early in H + 1.
   * An hour's rows are the call records stored in it, each with the kept-copy entry it is
   * graded by; its lines are the removals and undos not yet committed. What is set aside is
   * hashed too, since a removal can be undone for 30 days and an undo can only restore a row
   * that was hashed: a call set aside is hashed as removed, its removal a line of the next
   * hour; and a call whose copy a removal before it set aside is hashed twice, as it stands
   * now, without the copy, and with it, as removed.
   * Nothing else runs meanwhile, so a removal falls wholly before or after an hour's hash.
   * Each hour is written in one transaction: a fault leaves whole hours only, and the next
   * alarm goes on from the last of them.
   */
  private chainHours() {
    return this.ctx.blockConcurrencyWhile(async () => {
      const sql = this.ctx.storage.sql;
      const current = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
      const last = sql.exec<{ hour: number; hash: string }>("SELECT hour, hash FROM fingerprints ORDER BY hour DESC LIMIT 1").toArray()[0];
      let prev = last?.hash ?? GENESIS;
      const none = await digest([]); // most hours have no calls and no lines
      const versions = this.versions();
      for (let hour = last ? last.hour + HOUR_MS : current - 2 * HOUR_MS, n = 0; hour < current - HOUR_MS && n < CHAIN_HOURS_PER_ALARM; hour += HOUR_MS, n++) {
        const calls = sql
          .exec<{ id: number; at: number; sender: string; record: string; aside: number }>(
            `SELECT id, at, sender, record, ${SET_ASIDE.outcome_rows} AS aside FROM outcome_rows WHERE record ->> 'kind' = 'call' AND at >= ? AND at < ? ORDER BY id`,
            hour, hour + HOUR_MS)
          .toArray()
          .map((r) => ({ id: r.id, at: r.at, sender: r.sender, record: JSON.parse(r.record) as CallOutcome, aside: r.aside }));
        const notes = calls.length ? this.notesFor(calls, "") : [];
        const index = noteIndex(notes);
        const removals = sql.exec<{ call: string; at: number }>("SELECT call, at FROM set_aside").toArray();
        const random = [...crypto.getRandomValues(new Uint8Array(96))].map((b) => b.toString(16).padStart(2, "0")).join("");
        const [salt, blindSalt, lineSalt] = [0, 64, 128].map((i) => random.slice(i, i + 64)) as [string, string, string];
        const rows: { id: number; row: string; leaf: string; gone: number }[] = [];
        const withheld: { id: number; copy: number; row: string; leaf: string }[] = [];
        const numbered = new Map<string, { version: number; call: string; n: number }>();
        const rowOf = async ({ sender, record }: (typeof calls)[number], copy: NoteScore | null) => {
          // The copy's version (decision 118); a copy kept before versions is version 0; a
          // call no copy grades takes the version in force when it was made.
          const version = copy ? (copy.version ?? 0) : inForce(versions, record.t * 1000).id;
          const row = gradingRow(publicPart(this.operatorNumber(record.call, version, numbered), version, record, copy), await blind(blindSalt, record, copy, sender));
          return { row, leaf: await rowLeaf(version, row) };
        };
        for (const c of calls) {
          const copy = scoreFor(index, c);
          const before = removals.filter((r) => r.call === c.record.call && r.at < c.at);
          const note = copy && before.length ? notes.find((n) => n.note.scores.includes(copy))! : null;
          // A removal between the copy and the call: the call can stand while its copy does not.
          // Any older copy is set aside too, so without this one the call has none.
          const between = note !== null && before.some((r) => r.at >= note.at);
          rows.push({ id: c.id, ...(await rowOf(c, between ? null : copy)), gone: c.aside });
          if (between) withheld.push({ id: c.id, copy: note.id, ...(await rowOf(c, copy)) });
        }
        const lines = sql.exec<{ line: string }>("SELECT line FROM chain_lines WHERE hour IS NULL").toArray();
        const name = hourName(hour);
        const rowsPart = await part(salt, rows.length ? await digest([...rows, ...withheld].map((r) => r.leaf)) : none);
        const linesPart = await part(lineSalt, lines.length ? await digest(await Promise.all(lines.map((l) => sha256(l.line)))) : none);
        const c = await commitment(name, rowsPart, linesPart);
        const hash = await link(prev, name, c);
        this.ctx.storage.transactionSync(() => {
          for (const o of numbered.values()) sql.exec("INSERT INTO chain_operators (version, call, n) VALUES (?, ?, ?)", String(o.version), o.call, o.n);
          sql.exec("INSERT INTO fingerprints (hour, salt, blind, line_salt, commitment, hash) VALUES (?, ?, ?, ?, ?, ?)", hour, salt, blindSalt, lineSalt, c, hash);
          for (const r of rows) sql.exec("INSERT INTO chain_rows (hour, id, leaf, row, gone) VALUES (?, ?, ?, ?, ?)", hour, r.id, r.leaf, r.row, r.gone);
          for (const r of withheld) sql.exec("INSERT INTO chain_withheld (hour, id, copy, leaf, row) VALUES (?, ?, ?, ?, ?)", hour, r.id, r.copy, r.leaf, r.row);
          sql.exec("UPDATE chain_lines SET hour = ? WHERE hour IS NULL", hour);
          // After the hour's own lines: a line about a row is committed later than the row.
          for (const r of [...rows.filter((x) => x.gone), ...withheld]) sql.exec("INSERT INTO chain_lines (hour, line) VALUES (NULL, ?)", removalLine(name, r.leaf));
        });
        prev = hash;
      }
    });
  }

  /**
   * Decision 119: the operator's number in `version`, given at its first hashed call in it:
   * a random one of the numbers not yet given, so that a number shows neither the order
   * operators first called in nor lines up with the same operator's in another version. A
   * number given in this hour is in `numbered` until the hour is written.
   */
  private operatorNumber(call: string, version: number, numbered: Map<string, { version: number; call: string; n: number }>): number {
    const sql = this.ctx.storage.sql;
    const known = numbered.get(`${version} ${call}`)?.n ?? sql.exec<{ n: number }>("SELECT n FROM chain_operators WHERE version = ? AND call = ?", String(version), call).toArray()[0]?.n;
    if (known !== undefined) return known;
    const used = new Set([
      ...sql.exec<{ n: number }>("SELECT n FROM chain_operators WHERE version = ?", String(version)).toArray().map((r) => r.n),
      ...[...numbered.values()].filter((o) => o.version === version).map((o) => o.n),
    ]);
    const free: number[] = [];
    for (let n = 1; n <= Math.max(OPERATOR_NUMBERS_MIN, 2 * (used.size + 1)); n++) if (!used.has(n)) free.push(n);
    const n = free[crypto.getRandomValues(new Uint32Array(1))[0]! % free.length]!;
    numbered.set(`${version} ${call}`, { version, call, n });
    return n;
  }

  /**
   * Decision 118: after a removal or an undo of `call`, which of its hashed rows stand: a call
   * set aside has none; one whose copy is back since it was hashed without it, the row with the
   * copy; any other its first. Each row this changes is a line, committed in the next hour
   * hashed; one that cancels a line not yet committed deletes that line instead. A record sent
   * again since its removal has moved to a later hour, so its old rows stay removed.
   */
  private settleChainRows(call: string) {
    const sql = this.ctx.storage.sql;
    const settle = (table: "chain_rows" | "chain_withheld", r: { hour: number; id: number }, leaf: string, was: number, gone: number) => {
      if (was === gone) return;
      const name = hourName(r.hour);
      if (sql.exec("DELETE FROM chain_lines WHERE hour IS NULL AND line = ? RETURNING id", removalLine(name, leaf, gone === 1)).toArray().length === 0) {
        sql.exec("INSERT INTO chain_lines (hour, line) VALUES (NULL, ?)", removalLine(name, leaf, gone === 0));
      }
      sql.exec(`UPDATE ${table} SET gone = ? WHERE hour = ? AND id = ?`, gone, r.hour, r.id);
    };
    const hashed = sql.exec<{ hour: number; id: number; leaf: string; gone: number; aside: number; withheld: string | null; withheldGone: number; back: number }>(
      `SELECT c.hour, c.id, c.leaf, c.gone, ${SET_ASIDE.outcome_rows} AS aside, w.leaf AS withheld, w.gone AS withheldGone,
         EXISTS (SELECT 1 FROM score_rows WHERE id = w.copy AND NOT ${SET_ASIDE.score_rows}) AS back
       FROM chain_rows c JOIN outcome_rows ON outcome_rows.id = c.id LEFT JOIN chain_withheld w ON w.hour = c.hour AND w.id = c.id
       WHERE outcome_rows.record ->> 'call' = ? AND outcome_rows.at >= c.hour AND outcome_rows.at < c.hour + ?`,
      call, HOUR_MS).toArray();
    for (const r of hashed) {
      settle("chain_rows", r, r.leaf, r.gone, r.aside || r.back ? 1 : 0);
      if (r.withheld !== null) settle("chain_withheld", r, r.withheld, r.withheldGone, !r.aside && r.back ? 0 : 1);
    }
  }

  /**
   * Decision 119: what is published at `version`'s read, checked by tools/verify-read.mjs:
   * for each hour in [from, to) (ms, on the hour) its salts, its rows of that version, of a
   * row of another version only its version and hash (`others`), and of a row removed since
   * only the leaf; for every later hour up to `until`, the newest hour hashed by now, its
   * lines alone, so that a removal committed after the graded hours shows. The read states
   * from, to, until and its time, `at`, so the verifier can tell a short read. Run after the
   * hour's alarm, once every line before the read is committed. Given by readVersion.
   */
  async readOut(from: number, to: number, version: number) {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const until = Math.floor(now / HOUR_MS) * HOUR_MS - 2 * HOUR_MS;
    if (sql.exec("SELECT 1 FROM fingerprints WHERE hour = ?", until).toArray().length === 0) {
      throw new Error(`the chain does not reach ${hourName(until)} yet: read after this hour's alarm`);
    }
    if (to > until + HOUR_MS) throw new Error(`the chain does not reach ${hourName(to - HOUR_MS)} yet: read after the alarm of ${hourName(to + HOUR_MS)}`);
    // A removal or undo since the alarm: its rows have changed and its line is in no hour yet, so the read could not be verified.
    const pending = sql.exec<{ line: string }>("SELECT line FROM chain_lines WHERE hour IS NULL").toArray().map((l) => JSON.parse(l.line) as { hour?: string; midnight?: string; version?: number });
    if (pending.some((l) => l.hour !== undefined && Date.parse(l.hour) >= from && Date.parse(l.hour) < to)) throw new Error("a removal or undo of the read's rows is not yet in the chain: read after the next alarm");
    // Every midnight's count is in the chain before anything of the read is known.
    if (pending.some((l) => l.midnight !== undefined && l.version === version)) throw new Error("the count at a midnight is not yet in the chain: read after the next alarm");
    const hours = sql.exec<{ hour: number; salt: string; line_salt: string }>(
      "SELECT hour, salt, line_salt FROM fingerprints WHERE hour >= ? AND hour <= ? ORDER BY hour", from, until).toArray();
    const graded = [], after = [];
    for (const h of hours) {
      const rows = sql.exec<{ leaf: string; row: string | null; gone: number }>("SELECT leaf, row, gone FROM chain_rows WHERE hour = ? UNION ALL SELECT leaf, row, gone FROM chain_withheld WHERE hour = ?", h.hour, h.hour).toArray();
      const lines = sql.exec<{ line: string }>("SELECT line FROM chain_lines WHERE hour = ? ORDER BY line", h.hour).toArray().map((l) => l.line);
      if (h.hour < to) {
        const shown: string[] = [], others: { version: number; row: string }[] = [];
        for (const r of rows.filter((x) => !x.gone)) {
          const v = (JSON.parse(r.row!) as { pub: { version: number } }).pub.version;
          if (v === version) shown.push(r.row!);
          else others.push({ version: v, row: await sha256(r.row!) });
        }
        graded.push({
          hour: hourName(h.hour), salt: h.salt,
          rows: shown.sort(), others: others.sort((a, b) => (a.row < b.row ? -1 : 1)), gone: rows.filter((r) => r.gone).map((r) => r.leaf).sort(),
          line_salt: h.line_salt, lines,
        });
      } else {
        after.push({ hour: hourName(h.hour), rows_part: await part(h.salt, await digest(rows.map((r) => r.leaf))), line_salt: h.line_salt, lines });
      }
    }
    return { v: 1, version, from: hourName(from), to: hourName(to), until: hourName(until), at: new Date(now).toISOString(), graded, after };
  }

  /** The chain for the public copy: hashes only, oldest first, the hours after `after`. */
  fingerprints(after: string | null) {
    const from = after === null ? NaN : Date.parse(after);
    const rows = this.ctx.storage.sql
      .exec<{ hour: number; commitment: string; hash: string }>(
        "SELECT hour, commitment, hash FROM fingerprints WHERE hour > ? ORDER BY hour LIMIT ?",
        Number.isFinite(from) ? from : -1, FINGERPRINTS_PER_REPLY + 1)
      .toArray();
    return {
      v: 1,
      genesis: GENESIS,
      hours: rows.slice(0, FINGERPRINTS_PER_REPLY).map((r) => ({ hour: hourName(r.hour), commitment: r.commitment, hash: r.hash })),
      more: rows.length > FINGERPRINTS_PER_REPLY,
    };
  }

  /**
   * Deletes the band-change records (kind "qsy") stored before they were withdrawn on
   * 2026-12-15. Looked for on every alarm, since code from before that, running around a
   * deploy or after a rollback, stores them again. Nothing else refers to these rows. A fault
   * is logged and left to the next alarm: it costs neither a request nor the rest of this one.
   */
  private dropBandChanges() {
    const sql = this.ctx.storage.sql;
    try {
      this.ctx.storage.transactionSync(() => {
        // These rows alone, so that an hourly look for them reads no others.
        sql.exec("CREATE INDEX IF NOT EXISTS outcome_rows_qsy ON outcome_rows (id) WHERE record ->> 'kind' = 'qsy'");
        const gone = sql.exec(
          "DELETE FROM outcome_rows WHERE id IN (SELECT id FROM outcome_rows WHERE record ->> 'kind' = 'qsy' LIMIT ?) RETURNING id", BAND_CHANGES_PER_ALARM).toArray();
        if (gone.length) this.forgetOperators();
      });
    } catch (e) {
      console.error("band changes: not deleted, the next alarm tries again:", e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * With UNFOLLOWED_KEPT_MS set, deletes the copies made between eight days and that long ago
   * that no stored call record followed, at most a batch an alarm, oldest first, SWEEP_STEP copies
   * looked at in a step. Older copies are the sweep's (dropScoresBefore), and one found followed is
   * not looked at again (score_looked), so the copies kept for their calls are not read every hour.
   * A fault is logged and left to the next alarm.
   */
  private async dropUnfollowed() {
    if (this.unfollowedKeptMs === null) return;
    const now = Date.now(), before = now - this.unfollowedKeptMs;
    try {
      for (let left = this.unfollowedPerAlarm; ;) {
        const from = Math.max(this.looked().trimmed, now - SCORES_KEPT_MS), to = this.stepEnd(from, before);
        const gone = this.ctx.storage.sql.exec<{ at: number }>(
          `DELETE FROM score_rows WHERE id IN (SELECT id FROM score_rows WHERE at >= ? AND at < ?
             AND NOT EXISTS (SELECT 1 FROM outcome_rows o WHERE ${followed("score_rows", SCORE_USED_MS)}) ORDER BY at LIMIT ?) RETURNING at`,
          from, to, left).toArray();
        left -= gone.length;
        // At the batch's end, what was made after the last copy deleted is not yet looked at.
        const done = left > 0 ? to : gone.reduce((last, r) => Math.max(last, r.at), from);
        this.ctx.storage.sql.exec("UPDATE score_looked SET trimmed = ?", done);
        if (left === 0 || done >= before) break;
        await this.betweenSteps();
      }
    } catch (e) {
      console.error("unfollowed copies: not deleted, the next alarm tries again:", e instanceof Error ? e.message : String(e));
    }
  }

  /** Deletes what has been set aside for 30 days, and the requests that set it aside. */
  private dropSetAside() {
    const sql = this.ctx.storage.sql;
    const cut = Date.now() - SET_ASIDE_KEPT_MS, standing = this.asideNow();
    // Looked up first: the deletes read every row older than `cut`, and all of station_rows and called_rows, and most hours no request is due.
    const due = sql.exec("SELECT 1 FROM set_aside WHERE at < ? LIMIT 1", cut).toArray().length > 0;
    // A midnight that has waited so long for its count counts the records of a removal made since it:
    // the count half made is begun again without them, so that it is of one state of the rows, and names none of them.
    if (due && sql.exec("SELECT 1 FROM read_build WHERE midnight <= (SELECT MAX(at) FROM set_aside WHERE at < ?)", cut).toArray().length > 0) this.clearCount();
    for (const table of due ? TABLES : []) {
      // `at < ?` changes no result (at <= s.at < cut): it keeps the callsign of every younger row from being read.
      sql.exec(`DELETE FROM ${table} WHERE at < ? AND EXISTS (SELECT 1 FROM set_aside s WHERE s.call = ${CALL[table]} AND ${table}.at <= s.at AND s.at < ?)`, cut, cut);
    }
    if (due) sql.exec("DELETE FROM called_rows WHERE id NOT IN (SELECT id FROM outcome_rows)");
    // The rows gone that still have their text, as a rule none: found without walking every row hashed.
    sql.exec("CREATE INDEX IF NOT EXISTS chain_rows_gone ON chain_rows (hour, id) WHERE gone = 1 AND row IS NOT NULL");
    // Decision 118: a row deleted, or sent again into a later hour, keeps only its leaf.
    for (const t of ["chain_rows", "chain_withheld"]) {
      sql.exec(
        `UPDATE ${t} SET row = NULL WHERE gone = 1 AND row IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM outcome_rows o WHERE o.id = ${t}.id AND o.at >= ${t}.hour AND o.at < ${t}.hour + ?)`,
        HOUR_MS);
    }
    // And the row hashed with a copy that is deleted.
    sql.exec("UPDATE chain_withheld SET row = NULL WHERE gone = 1 AND row IS NOT NULL AND NOT EXISTS (SELECT 1 FROM score_rows s WHERE s.id = chain_withheld.copy)");
    if (sql.exec("DELETE FROM set_aside WHERE at < ? RETURNING call", cut).toArray().length > 0) {
      this.forgetOperators();
      // The midnight figures left those records out already, so they stay.
      sql.exec("UPDATE stats_midnight SET aside = ? WHERE aside = ?", this.asideNow(), standing);
    }
    // The records deleted, out of the counts at once, so that no request finds them "filling".
    if (due) this.tryRedo();
  }

  /** Decision 119: an operator's number is forgotten with the last of their records. */
  private forgetOperators() {
    const sql = this.ctx.storage.sql;
    const left = new Set(sql.exec<{ call: string }>("SELECT DISTINCT record ->> 'call' AS call FROM outcome_rows").toArray().map((r) => r.call));
    for (const o of sql.exec<{ version: string; call: string }>("SELECT version, call FROM chain_operators").toArray()) {
      if (!left.has(o.call)) sql.exec("DELETE FROM chain_operators WHERE version = ? AND call = ?", o.version, o.call);
    }
  }

  /** How many rows held under any of `forms` are set aside, by kind. */
  private setAsideCounts(forms: string[]) {
    const sql = this.ctx.storage.sql;
    const [outcomes, stations, scores] = TABLES.map(
      (table) => sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${CALL[table]} IN (${marks(forms)}) AND ${SET_ASIDE[table]}`, ...forms).one().n,
    );
    return { outcomes: outcomes!, stations: stations!, scores: scores! };
  }

  /**
   * Every form `call` is held under, whichever form it is given in: its base callsign, under
   * which everything has been stored since 2026-12-05, and each form with a prefix or suffix
   * whose base it is that rows from before then, removal requests or withheld cards are held
   * under (legal audit P2-4.1).
   */
  private formsOf(call: string): string[] {
    const sql = this.ctx.storage.sql;
    const c = base(call);
    const held = TABLES.flatMap((t) => sql.exec<{ call: string }>(`SELECT DISTINCT ${HELD[t]} AS call FROM ${t} WHERE ${SUFFIXED(t)} AND instr(${HELD[t]}, ?) > 0`, c).toArray());
    const asked = sql.exec<{ call: string }>("SELECT call FROM set_aside UNION SELECT call FROM cards_withheld").toArray();
    return [...new Set([c, ...[...held, ...asked].map((r) => r.call).filter((f) => base(f) === c)])];
  }

  /** Sets aside everything now held under `call`, in every form. What is sent in later is not touched. */
  setAside(call: string) {
    const now = Date.now();
    const forms = this.formsOf(call);
    const counted = this.countedOf(forms);
    for (const f of forms) {
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO set_aside (call, at) VALUES (?, ?)", f, now);
      this.settleChainRows(f);
    }
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO cards_withheld (call, at) VALUES (?, ?)", call, now);
    this.tryRedo();
    this.restartStats("removal");
    // `counted`: the call records taken out of the running counts (decision 226), which keep none set aside.
    return { ...this.setAsideCounts(forms), counted: counted - this.countedOf(forms) };
  }

  /**
   * Undoes a set-aside not yet deleted, for a request made by mistake, in every form. Returns what
   * came back. Refused while a midnight of a running version waits for its count (checkReads), some
   * minutes a day unless alarms are missed: the calls were out at that midnight, and would be counted.
   */
  undoSetAside(call: string) {
    this.wakeForCount();
    if (this.midnightWaits()) {
      return { error: { status: 409 as const, why: "a midnight's count for the running score version is not written yet: try again in a few minutes" } };
    }
    const forms = this.formsOf(call);
    const back = this.setAsideCounts(forms);
    const counted = this.countedOf(forms);
    for (const f of forms) {
      this.ctx.storage.sql.exec("DELETE FROM set_aside WHERE call = ?", f);
      this.settleChainRows(f);
      this.ctx.storage.sql.exec("DELETE FROM cards_withheld WHERE call = ?", f);
    }
    this.tryRedo();
    this.restartStats("undo");
    // `counted`: the call records put back in the running counts.
    return { ...back, counted: this.countedOf(forms) - counted };
  }

  /** How many call records held under any of `forms` the running counts hold. */
  private countedOf(forms: string[]): number {
    return this.ctx.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM called_by WHERE call IN (${marks(forms)})`, ...forms).one().n;
  }

  /**
   * The owner's check (GET /v0/removals/suffixed): how many rows are held under a callsign with a
   * prefix or suffix, by kind, from before 2026-12-05. Counts only, no callsign.
   */
  suffixedCounts() {
    const sql = this.ctx.storage.sql;
    const [outcomes, stations, scores] = TABLES.map((t) => sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t} WHERE ${SUFFIXED(t)}`).one().n);
    // And the running counts' rows of call records held so (decision 226).
    const counted = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM called_by WHERE instr(call, '/') > 0").one().n;
    return { outcomes: outcomes!, stations: stations!, scores: scores!, counted };
  }

  /** The callsigns set aside and not yet deleted, with the times of the requests. */
  listSetAside() {
    const calls = this.ctx.storage.sql
      .exec<{ call: string; at: string; withheld: number | null }>(
        `SELECT c.call, w.at AS withheld, (SELECT json_group_array(at) FROM (SELECT at FROM set_aside s WHERE s.call = c.call ORDER BY at)) AS at
         FROM (SELECT call FROM set_aside UNION SELECT call FROM cards_withheld) c LEFT JOIN cards_withheld w ON w.call = c.call ORDER BY c.call`,
      )
      .toArray();
    return calls.map((r) => ({ call: r.call, at: JSON.parse(r.at) as number[], withheld: r.withheld, ...this.setAsideCounts([r.call]) }));
  }

  /** The callsigns whose cards are withheld, as stored (decision 170 (6)). */
  cardsWithheld(): string[] {
    return this.ctx.storage.sql.exec<{ call: string }>("SELECT call FROM cards_withheld ORDER BY call").toArray().map((r) => r.call);
  }

  private withheldWrites: Promise<unknown> = Promise.resolve();
  /**
   * Writes the withheld list to the capture bucket for the daily run. One write at a time,
   * each reading the list as it stands when its turn comes: two removals at once cannot
   * leave the earlier list written last.
   */
  writeCardsWithheld(atMs: number): Promise<void> {
    const write = this.withheldWrites.then(() => keepCardsWithheld(this.env.ARCHIVE, this.cardsWithheld(), atMs));
    this.withheldWrites = write.catch(() => {});
    return write;
  }

  /**
   * A copy of everything held under `call`, in every form, and not set aside, for sending to the
   * operator. The station descriptions are in it: one row for each different description sent,
   * so few. The contact records and the score copies have no bound on their number, so for each
   * it gives how many rows there are; exportRows gives them a page at a time.
   */
  exportCall(call: string) {
    const sql = this.ctx.storage.sql;
    const forms = this.formsOf(call);
    const mine = (t: Table) => `${CALL[t]} IN (${marks(forms)}) AND NOT ${SET_ASIDE[t]}`;
    const count = (t: Table) => sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t} WHERE ${mine(t)}`, ...forms).one().n;
    return {
      call,
      outcomes: count("outcome_rows"),
      stations: sql.exec<{ at: number; record: string }>(`SELECT at, record FROM station_rows WHERE ${mine("station_rows")} ORDER BY id`, ...forms)
        .toArray()
        .map((r) => ({ at: r.at, record: JSON.parse(r.record) as Station })),
      scores: count("score_rows"),
    };
  }

  /**
   * A page of the copy's contact records or score copies held under `call`, in every form, and not
   * set aside: the rows numbered after `after` (0 for the first page), in order, each as the JSON
   * text of what the one-reply copy gave, the stored record or note put in as stored (exportPage),
   * but for a score copy's history of other operators' calls (operatorsNote).
   */
  exportRows(kind: "outcomes" | "scores", call: string, after: number): { texts: string[]; after: number | null } {
    const sql = this.ctx.storage.sql;
    const forms = this.formsOf(call);
    const t: Table = kind === "outcomes" ? "outcome_rows" : "score_rows";
    const where = `id > ? AND ${CALL[t]} IN (${marks(forms)}) AND NOT ${SET_ASIDE[t]} ORDER BY id`;
    if (t === "outcome_rows") {
      const rows = sql.exec<{ id: number; at: number; sender: string; record: string }>(`SELECT id, at, sender, record FROM outcome_rows WHERE ${where}`, after, ...forms);
      return exportPage(rows, (r) => `{"id":${r.id},"at":${JSON.stringify(r.at)},"from":${JSON.stringify(r.sender)},"record":${r.record}}`);
    }
    const rows = sql.exec<{ id: number; at: number; note: string }>(`SELECT id, at, note FROM score_rows WHERE ${where}`, after, ...forms);
    return exportPage(rows, (r) => `{"id":${r.id},"at":${JSON.stringify(r.at)},"note":${operatorsNote(r.note)}}`);
  }

  async addOutcomes(records: unknown, ip: string, userAgent: string | null = null) {
    const from = await markerFor(this.todaysSalt(), ip);
    // Nothing of a batch held back is stored; the client keeps it.
    const hold = this.holdForMidnight(records, from);
    if (hold) return hold;
    const got = this.intake.addOutcomes(records, from);
    this.countRecords("outcome", records, got, userAgent);
    this.tryIndexCalled(1);
    return got;
  }

  async checkOutcomes(records: unknown, ip: string, userAgent: string | null = null) {
    const got = this.intake.checkOutcomes(records, await markerFor(this.todaysSalt(), ip));
    this.countRecords("check", records, got, userAgent);
    return got;
  }

  /** Each record but a band change counted by its own `app`; a body refused whole is counted once. */
  private countRecords(kind: Kind, records: unknown, got: AddResult, userAgent: string | null) {
    if (!Array.isArray(records) || (got.error && got.error.status !== 429)) return this.count(kind, programOf(undefined, userAgent), resultOf(got.error!), false);
    const refused = new Map(got.refused.map((r) => [r.i, r.why]));
    const repeats = new Set(got.repeats);
    records.forEach((r, i) => {
      if (fieldOf(r, "kind") === "qsy") return; // withdrawn: no trace of one is kept
      const why = refused.get(i);
      const result = why !== undefined ? resultOf(why) : repeats.has(i) ? "repeat" : "accepted";
      this.count(kind, programOf(fieldOf(r, "app"), userAgent), result, isTest(fieldOf(r, "call")));
    });
  }

  /**
   * One more call of `kind` by `who` today, in the day's counts and the all-time totals.
   * Past a program's 20 versions in a day, a new version is counted as `other`.
   */
  private count(kind: Kind, who: { program: string; version: string }, result: string, test: boolean) {
    const sql = this.ctx.storage.sql;
    const day = utcDay(Date.now());
    let { program, version } = who;
    if (version !== "-") {
      const seen = sql.exec<{ version: string }>("SELECT DISTINCT version FROM program_days WHERE day = ? AND program = ?", day, program).toArray().map((r) => r.version);
      if (!seen.includes(version) && seen.filter((v) => v !== "-" && v !== "other").length >= VERSIONS_PER_DAY) version = "other";
    }
    sql.exec(
      `INSERT INTO program_days (day, program, version, kind, result, test, n) VALUES (?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT (day, program, version, kind, result, test) DO UPDATE SET n = n + 1`,
      day, program, version, kind, result, test ? 1 : 0,
    );
    sql.exec(
      `INSERT INTO program_totals (program, kind, result, test, n, last_day) VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT (program, kind, result, test) DO UPDATE SET n = n + 1, last_day = excluded.last_day`,
      program, kind, result, test ? 1 : 0, day,
    );
  }

  private listed?: { at: number; reply: ReturnType<Outcomes["buildPrograms"]> };

  /** The public list of programs (GET /v0/programs), built at most once in five minutes. */
  programs() {
    if (!this.listed || Date.now() - this.listed.at >= PROGRAMS_HELD_MS) this.listed = { at: Date.now(), reply: this.buildPrograms() };
    return this.listed.reply;
  }

  /**
   * Totals only, for programs over the floor. All-time figures come from the totals, the
   * last 30 days and `versions` from the day's counts. Repeats are not shown; `versions`
   * comes only from accepted outcome records that are not tests, of the last 31 days.
   */
  private buildPrograms() {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    type Row = { program: string; kind: Kind; result: string; test: number; n: number; last_day: string };
    const all = sql.exec<Row>("SELECT program, kind, result, test, n, last_day FROM program_totals").toArray();
    const versions = sql
      .exec<{ program: string; version: string; last: string }>(
        "SELECT program, version, MAX(day) AS last FROM program_days WHERE kind = 'outcome' AND result = 'accepted' AND test = 0 GROUP BY program, version",
      )
      .toArray();
    const recent = sql
      .exec<{ program: string; kind: Kind; result: string; n: number }>(
        "SELECT program, kind, result, SUM(n) AS n FROM program_days WHERE day >= ? AND test = 0 GROUP BY program, kind, result",
        utcDay(now - 29 * DAY_MS),
      )
      .toArray();
    type Totals = Record<Kind, { accepted: number; refused: Record<string, number> }>;
    const totals = () => Object.fromEntries(KINDS.map((k) => [k, { accepted: 0, refused: {} }])) as Totals;
    const add = (t: Totals, kind: Kind, result: string, n: number) => {
      if (result === "accepted") t[kind].accepted += n;
      else if (result.startsWith("refused:")) {
        const field = result.slice("refused:".length);
        t[kind].refused[field] = (t[kind].refused[field] ?? 0) + n;
      }
    };
    const by = new Map<string, { program: string; lastSeen: string; seen: Map<string, string>; last30: Totals; allTime: Totals; test: Totals }>();
    const get = (program: string) => {
      let p = by.get(program);
      if (!p) by.set(program, (p = { program, lastSeen: "", seen: new Map(), last30: totals(), allTime: totals(), test: totals() }));
      return p;
    };
    for (const r of all) {
      const p = get(r.program);
      if (r.last_day > p.lastSeen) p.lastSeen = r.last_day;
      add(r.test ? p.test : p.allTime, r.kind, r.result, r.n);
    }
    for (const r of versions) get(r.program).seen.set(r.version, r.last);
    for (const r of recent) add(get(r.program).last30, r.kind, r.result, r.n);
    const programs = [...by.values()]
      .filter((p) => p.allTime.outcome.accepted >= FLOOR)
      .sort((a, b) => b.last30.outcome.accepted - a.last30.outcome.accepted || (a.program < b.program ? -1 : 1))
      .map(({ seen, ...p }) => ({
        program: p.program,
        lastSeen: p.lastSeen,
        // Most recently seen first; on the same day, the higher version text first.
        versions: [...seen].sort(([va, da], [vb, db]) => (da !== db ? (da < db ? 1 : -1) : va < vb ? 1 : -1)).slice(0, LISTED_VERSIONS).map(([v]) => v),
        last30: p.last30,
        allTime: p.allTime,
        test: p.test,
      }));
    return { asOf: Math.floor(now / 1000), floor: FLOOR, note: "Program names are stated by the sender and are not verified.", programs };
  }

  private figures?: { at: number; reply: MidnightStats };

  /**
   * The records and gate sections of GET /v0/stats, taken from storage at most once in five
   * minutes, with today's figures as of the start of the current UTC hour. While the midnight's
   * are being built, those of the midnight before are given, or null after a removal: a request
   * does one step at most, the first.
   */
  stats() {
    const at = Date.now();
    if (!this.figures || at - this.figures.at >= PROGRAMS_HELD_MS) {
      const reply = this.midnightStats() ?? this.askForStats();
      this.figures = reply && { at, reply };
    }
    // "testing" once the version in force has a contact step; version 0's is the setting's.
    const now = inForce(this.versions(), Date.now());
    const phase = now.params || this.contact ? "testing" : "learning";
    const held = this.figures ?? this.previousStats();
    // The operators figure is the midnight count, as calls and contacts are (decision 152).
    return {
      asOf: held && Math.floor(held.at / 1000),
      records: held ? { ...held.reply.records, operatorsByWeek: this.weeks(), today: this.today() } : null,
      gate: held ? held.reply.gate : null,
      phase,
    };
  }

  /**
   * The operators figure as of each Monday 00:00 UTC, the last 52, oldest first. Only the
   * current week's is ever built, from calls made, and records stored, before that Monday,
   * and once stored it is never changed: a removal or a record sent late with an old time
   * cannot move a past figure.
   */
  private weeks(): { week: string; operators: number | null }[] {
    const sql = this.ctx.storage.sql;
    const week = monday(Date.now());
    if (sql.exec("SELECT 1 FROM stats_weeks WHERE week = ?", week).toArray().length === 0) {
      const calls = sql
        .exec<{ call: string }>(
          `SELECT DISTINCT record ->> 'call' AS call FROM outcome_rows
           WHERE record ->> 'kind' = 'call' AND at < ? AND (record ->> 't') < ? AND NOT ${SET_ASIDE.outcome_rows}`,
          week, week / 1000)
        .toArray()
        .map((r) => r.call);
      sql.exec("INSERT OR IGNORE INTO stats_weeks (week, operators) VALUES (?, ?)", week, weekOperators(calls));
    }
    return sql
      .exec<{ week: number; operators: number | null }>("SELECT week, operators FROM stats_weeks ORDER BY week DESC LIMIT 52")
      .toArray()
      .reverse()
      .map((r) => ({ week: utcDay(r.week), operators: r.operators }));
  }

  /**
   * Today's figures, built once an hour and kept in storage until midnight, so the reply
   * cannot change within an hour, even across a restart or a removal made in it, and the
   * earlier hours are served as they were. Only calls made since midnight, and records
   * stored, before the start of the hour count.
   */
  private today(): ReturnType<typeof todayStats> & { cumulative: ReturnType<typeof todayStats>[] } {
    const sql = this.ctx.storage.sql;
    const hour = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
    const midnight = Math.floor(hour / DAY_MS) * DAY_MS;
    if (sql.exec("SELECT 1 FROM stats_today WHERE hour = ?", hour).toArray().length === 0) this.buildToday(hour, midnight);
    // Each hour's reply exactly as it was served in its hour, never rebuilt (decision 114).
    const cumulative = sql
      .exec<{ reply: string }>("SELECT reply FROM stats_today WHERE hour >= ? AND hour <= ? ORDER BY hour", midnight, hour)
      .toArray()
      .map((r) => JSON.parse(r.reply) as ReturnType<typeof todayStats>);
    return { ...cumulative.at(-1)!, cumulative };
  }

  private buildToday(hour: number, midnight: number) {
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<{ sender: string | null; record: string }>(
        `SELECT CASE WHEN at >= ? THEN sender END AS sender, record FROM outcome_rows
         WHERE record ->> 'kind' = 'call' AND at < ? AND (record ->> 't') < ? AND (record ->> 't') >= ? AND NOT ${SET_ASIDE.outcome_rows}`,
        midnight, hour, hour / 1000, midnight / 1000)
      .toArray()
      .map((r) => ({ sender: r.sender, record: JSON.parse(r.record) as CallOutcome }));
    const reply = todayStats(rows, hour);
    sql.exec("DELETE FROM stats_today WHERE hour < ?", midnight);
    // What the table holds for the hour is the only reply ever served for it.
    sql.exec("INSERT OR IGNORE INTO stats_today (hour, reply) VALUES (?, ?)", hour, JSON.stringify(reply));
  }

  /** The stored records and gate sections for the midnight before now, or that `daysAgo` earlier; undefined where none are stored for the removals standing. */
  private midnightStats(daysAgo = 0): MidnightStats | undefined {
    const stored = this.ctx.storage.sql
      .exec<{ reply: string }>("SELECT reply FROM stats_midnight WHERE midnight = ? AND aside = ?", (Math.floor(Date.now() / DAY_MS) - daysAgo) * DAY_MS, this.asideNow())
      .toArray()[0];
    return stored && JSON.parse(stored.reply);
  }

  /**
   * The figures of the midnight before the last, to give while the last one's are being built. A
   * removal or an undo deletes them (restartStats), and midnightStats gives none counted for other
   * removals than those standing, so none counted before it are given. Not held in `figures`, so
   * that the new ones are given as soon as they are built.
   */
  private previousStats(): { at: number; reply: MidnightStats } | undefined {
    const reply = this.midnightStats(1);
    return reply && { at: Date.now(), reply };
  }

  /**
   * For a request that finds no figures stored for the midnight: begins their build where none is
   * under way (the first step may finish it), and leaves the rest to the alarm.
   */
  private askForStats(): MidnightStats | undefined {
    const underWay = this.ctx.storage.sql.exec("SELECT 1 FROM stats_build WHERE build = ?", this.statsBuild()).toArray().length > 0;
    if (underWay) this.wakeWithin(STATS_RETRY_MS);
    else if (this.tryStatsStep("request")) this.wakeWithin(STATS_STEP_MS);
    return this.midnightStats();
  }

  /**
   * After a removal or an undo (`by`), which stands whatever happens here: the figures stored, held
   * or half built are dropped, and built again from the start.
   */
  private restartStats(by: string) {
    this.figures = undefined;
    try {
      this.ctx.storage.transactionSync(() => {
        for (const t of ["stats_midnight", "stats_build", "stats_build_state"]) this.ctx.storage.sql.exec(`DELETE FROM ${t}`);
      });
    } catch (e) {
      console.error(`stats: the figures were not dropped at the ${by}:`, e instanceof Error ? e.message : String(e));
    }
    if (this.tryStatsStep(by)) this.wakeWithin(STATS_STEP_MS);
  }

  /** Has the alarm come within `ms`; one due sooner is left as it is, so asking again never puts it off. */
  private wakeWithin(ms: number) {
    const at = Date.now() + ms, storage = this.ctx.storage;
    storage.getAlarm()
      .then((due) => (due === null || due > at ? storage.setAlarm(at) : undefined))
      .catch((e) => console.error("no alarm set, the hourly one goes on:", e instanceof Error ? e.message : String(e)));
  }

  /**
   * What the midnight figures are being built for: the midnight and the removals standing. A build
   * begun for anything else (before a removal made by code without these steps, too) is begun again.
   * "pieces" is how the state is kept: a build of the code that kept it in one value, live from
   * 2026-12-23, is not taken for one of these, nor one of these for its own after a rollback.
   */
  private statsBuild(): string {
    return JSON.stringify(["pieces", Math.floor(Date.now() / DAY_MS) * DAY_MS, this.asideNow()]);
  }

  /** The removals standing, as one text. */
  private asideNow(): string {
    return JSON.stringify(this.ctx.storage.sql.exec<{ call: string; at: number }>("SELECT call, at FROM set_aside ORDER BY call, at").toArray().map((r) => [r.call, r.at]));
  }

  /**
   * The build for now, its row made where there is none, with nothing counted yet: any row for
   * another build, and its counts, go; the hour whose work was begun stays. Returns the call time (s)
   * counted up to.
   */
  private beginStats(): number {
    const sql = this.ctx.storage.sql, build = this.statsBuild();
    const row = sql.exec<{ after: number }>("SELECT after FROM stats_build WHERE build = ?", build).toArray()[0];
    if (row) return row.after;
    return this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM stats_build_state");
      sql.exec("INSERT INTO stats_build (one, build, after) VALUES (1, ?, -1) ON CONFLICT (one) DO UPDATE SET build = excluded.build, after = -1, state = NULL", build);
      return -1;
    });
  }

  /**
   * statsStep for `by`. A fault leaves the build where it was, to the next hour's alarm or a request;
   * its row is there even when the first step fails, so that requests find it under way and wait a
   * minute (askForStats), not each try a step.
   */
  private tryStatsStep(by: string): boolean {
    try {
      this.beginStats();
      return this.ctx.storage.transactionSync(() => this.statsStep());
    } catch (e) {
      console.error(`stats: a step at the ${by} failed, a request or the next hour tries again:`, e instanceof Error ? e.message : String(e));
      return false;
    }
  }

  /**
   * One step of the records and gate sections as of the midnight before now: the next calls by
   * time, at most a page of them and of the score copies made meanwhile (more only where one
   * second's calls, or the copies they can be matched to, are more), so that a step costs the same
   * however many are stored. The last step stores the figures, in place of any before them. Called
   * in a transaction, so a step cut off is done again whole. True while there are more.
   *
   * Only calls made, and records stored, before the midnight count, so the figures move once a day
   * and cannot be watched for when someone was on the air, and no record sent meanwhile changes what
   * the steps read. The gate's figures come from the Gate 0 analysis's own counting.
   */
  private statsStep(): boolean {
    const sql = this.ctx.storage.sql;
    const midnight = Math.floor(Date.now() / DAY_MS) * DAY_MS, end = midnight / 1000 - 1;
    const after = this.beginStats(), from = this.statsState();
    const records = recordStats(midnight, from?.records);
    const gate = from?.gate ?? { calls: 0, operators: 0 }, perUser = new Map(from?.perUser);
    const paired = { calls: from?.paired.calls ?? 0, operators: new Set(from?.paired.operators) };
    const to = Math.min(end, this.statsStepEnd(after) ?? end);
    // Decision 118: once a version is in force, the count is of its calls alone, as its read counts them.
    const running = this.versions().find((v) => v.id === inForce(this.versions(), midnight).id);
    for (const page of this.callPages(undefined, "at < ? AND (record ->> 't') <= ? AND (record ->> 't') > ?", midnight, to, after)) {
      const notes = this.notesFor(page);
      for (const o of page) records.add(o.record);
      addCounted(gate, perUser, (running ? this.countVersion(running, page) : countCalls(page, notes, undefined, undefined, 0)).attempts);
      // Paired with a score copy counts every rule's calls; only the gate keeps to the certain ones.
      for (const m of matchCalls(page, notes).matched) {
        paired.calls++;
        paired.operators.add(base(m.record.call));
      }
    }
    sql.exec("DELETE FROM stats_build_state");
    if (to < end) {
      const state: StatsState = { records: records.state(), gate, perUser: [...perUser], paired: { calls: paired.calls, operators: [...paired.operators] } };
      const text = JSON.stringify(state);
      for (let i = 0; i < text.length; i += STATS_STATE_CHARS) sql.exec("INSERT INTO stats_build_state (n, text) VALUES (?, ?)", i, text.slice(i, i + STATS_STATE_CHARS));
      sql.exec("UPDATE stats_build SET after = ?", to);
      return true;
    }
    const described = sql
      .exec<{ call: string }>(`SELECT DISTINCT record ->> 'call' AS call FROM station_rows WHERE at < ? AND NOT ${SET_ASIDE.station_rows}`, midnight)
      .toArray()
      .map((r) => r.call);
    const figures: MidnightStats = {
      records: records.figures(described, paired),
      // Under the floor the count of calls is close to one person's own.
      gate: { callsNeeded: MIN_ATTEMPTS, operatorsNeeded: MIN_USERS, calls: gate.operators >= STATS_FLOOR ? gate.calls : null, operators: atLeastFloor(gate.operators) },
    };
    sql.exec("DELETE FROM stats_midnight");
    sql.exec("INSERT INTO stats_midnight (midnight, reply, aside) VALUES (?, ?, ?)", midnight, JSON.stringify(figures), this.asideNow());
    sql.exec("DELETE FROM stats_build");
    return false;
  }

  /** The counts so far of the build under way, as its last step left them; undefined before its first. */
  private statsState(): StatsState | undefined {
    const text = this.ctx.storage.sql.exec<{ text: string }>("SELECT text FROM stats_build_state ORDER BY n").toArray().map((r) => r.text).join("");
    return text ? (JSON.parse(text) as StatsState) : undefined;
  }

  /** The last call time (s) of the step of the midnight figures after `after`, or undefined when what is left fits in one. */
  private statsStepEnd(after: number): number | undefined {
    const sql = this.ctx.storage.sql;
    const call = (skip: number) =>
      sql.exec<{ t: number }>("SELECT record ->> 't' AS t FROM outcome_rows WHERE record ->> 't' > ? ORDER BY record ->> 't' LIMIT 1 OFFSET ?", after, skip).toArray()[0]?.t;
    const first = call(0);
    if (first === undefined) return undefined;
    const copy = sql.exec<{ at: number }>("SELECT at FROM score_rows WHERE at >= ? ORDER BY at LIMIT 1 OFFSET ?", (first - WINDOW_S) * 1000, this.copiesPerPage - 1).toArray()[0]?.at;
    return Math.min(call(this.callsPerPage - 1) ?? Infinity, copy === undefined ? Infinity : Math.max(first, Math.floor(copy / 1000)));
  }

  /**
   * The score copies (not set aside) that the Gate 0 matching could pair with `calls`,
   * each cut to the stations those calls went to, as the hourly sweep cuts kept copies.
   * A copy is matched only to a call by the same callsign, band and mode made within
   * WINDOW_S after it, and only by the station called, so the matching finds exactly what
   * it would in the whole list, while what is read stays small. `standing` leaves out those set
   * aside: the chain leaves out none, and a version's size those set aside before its midnight.
   */
  private notesFor(calls: { record: CallOutcome }[], standing = `AND NOT ${SET_ASIDE.score_rows}`): StoredNote[] {
    const byKey = new Map<string, { ms: number; dx: string }[]>();
    for (const { record: r } of calls) {
      const key = `${r.call} ${r.band} ${r.mode}`;
      (byKey.get(key) ?? byKey.set(key, []).get(key)!).push({ ms: r.t * 1000, dx: base(r.dx) });
    }
    // Only a copy made within WINDOW_S before one of the calls can be matched (not Math.min(...): `calls` may be long).
    for (const list of byKey.values()) list.sort((a, b) => a.ms - b.ms);
    // The times read are the calls' windows, joined where they meet, so that one call sent days
    // late does not have every copy made since read.
    const windows: { from: number; last: number }[] = [];
    for (const ms of calls.map((c) => c.record.t * 1000).sort((a, b) => a - b)) {
      const open = windows.at(-1);
      if (open && ms - WINDOW_S * 1000 <= open.last) open.last = ms;
      else windows.push({ from: ms - WINDOW_S * 1000, last: ms });
    }
    return windows.flatMap((w) => this.notesIn(w.from, w.last, byKey, standing));
  }

  /** notesFor's copies made from `from` to `last` (ms), read in slices of COPIES_PER_PAGE, since there may be many. */
  private notesIn(from: number, last: number, byKey: Map<string, { ms: number; dx: string }[]>, standing: string): StoredNote[] {
    const sql = this.ctx.storage.sql;
    const notes: StoredNote[] = [];
    for (let at = from, id = -1; ;) {
      const heads = sql
        .exec<{ id: number; at: number; key: string }>(
          `SELECT id, at, (note ->> 'call') || ' ' || (note ->> 'band') || ' ' || (note ->> 'mode') AS key FROM score_rows
           WHERE at >= ? AND (at > ? OR id > ?) AND at <= ? ${standing} ORDER BY at, id LIMIT ?`,
          at, at, id, last, this.copiesPerPage)
        .toArray();
      for (const h of heads) {
        const list = byKey.get(h.key);
        if (!list) continue;
        const dx = new Set<string>();
        for (let i = firstAtOrAfter(list, h.at); i < list.length && list[i]!.ms <= h.at + WINDOW_S * 1000; i++) dx.add(list[i]!.dx);
        if (dx.size === 0) continue;
        const { inputs: _, ...note } = JSON.parse(sql.exec<{ note: string }>("SELECT note FROM score_rows WHERE id = ?", h.id).one().note) as ScoreNote;
        notes.push({ id: h.id, at: h.at, note: { ...note, scores: note.scores.filter((x) => dx.has(base(x.call))) } });
      }
      if (heads.length < this.copiesPerPage) return notes;
      ({ at, id } = heads.at(-1)!);
    }
  }

  private todaysSalt(): string {
    const sql = this.ctx.storage.sql;
    const day = Math.floor(Date.now() / 86_400_000);
    sql.exec("DELETE FROM salts WHERE day < ?", day);
    const made = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    sql.exec("INSERT OR IGNORE INTO salts (day, salt) VALUES (?, ?)", day, made);
    return sql.exec<{ salt: string }>("SELECT salt FROM salts WHERE day = ?", day).one().salt;
  }

  async setStation(record: unknown, ip: string, userAgent: string | null = null) {
    const got = this.intake.setStation(record, await markerFor(this.todaysSalt(), ip));
    this.count("station", programOf(fieldOf(record, "app"), userAgent), got.error ? resultOf(got.error) : "accepted", isTest(fieldOf(record, "call")));
    return got;
  }

  listOutcomes(after: number, limit: number) {
    return this.intake.listOutcomes(after, limit);
  }

  listStations() {
    return this.intake.listStations();
  }

  /**
   * Admits a score request, and names the version in force that will score it (decision
   * 118), with that version's "hears you" curves for the bridge (none for version 0).
   * `timing`, from the Worker, asks for a timing line (decision 149).
   */
  async admitScore(json: unknown, ip: string, userAgent: string | null = null, timing?: Timing): Promise<{ request?: ScoreRequest; error?: Refusal; version?: number; curves?: Curves; needsInputs?: boolean }> {
    const at = Date.now();
    const got = this.intake.admitScore(json, await markerFor(this.todaysSalt(), ip));
    this.count("score", programOf(fieldOf(json, "app"), userAgent), got.error ? resultOf(got.error) : "accepted", isTest(fieldOf(json, "call")));
    if (timing) this.logTiming("admitScore-timing", timing, got.request, at, { admitted: !!got.request });
    if (!got.request) return got;
    const version = inForce(this.versions(), Date.now());
    return { ...got, version: version.id, curves: version.params?.hearsYou, ...(version.params?.form && { needsInputs: true }) };
  }

  /**
   * The reply, scored by `version` (as admitted; by default the one in force now), its copy
   * naming it and holding score version 1's inputs: `spots`, the bridge's, and the history here.
   */
  answerScore(request: ScoreRequest, estimates: Estimate[], version?: number, timing?: Timing, spots?: Awaited<ReturnType<FeedBridge["windowInputs"]>>) {
    const at = Date.now();
    const id = version ?? inForce(this.versions(), Date.now()).id;
    const params = this.versions().find((v) => v.id === id)?.params;
    const reply = this.intake.answerScore(request, estimates, params ? { id, contact: params.contact, form: params.form } : undefined,
      (now) => keepInputs(request.targets, spots?.inputs && spots, this.calledBefore(request.targets, request.call, now)));
    if (timing) this.logTiming("answerScore-timing", timing, request, at, {});
    return reply;
  }

  /**
   * One timing line per call, as the bridge's (src/timing.ts). `at` is when the method
   * began; queueMs is the wait from the Worker's send to it; gateMs runs from it until every
   * write made so far is confirmed, when the output gate lets the reply go. A line that
   * cannot be made never fails the request.
   */
  private logTiming(msg: "admitScore-timing" | "answerScore-timing", timing: Timing, ask: ScoreRequest | undefined, at: number, figures: Record<string, boolean>) {
    const head = { msg, side: "outcomes", id: timing.id, ask } as const;
    const all = { queueMs: typeof timing.sentAt === "number" ? at - timing.sentAt : null, ...figures };
    Promise.resolve()
      .then(() => this.ctx.storage.sync())
      .then(
        () => console.log(timingRecord(head, { ...all, gateMs: Date.now() - at })),
        () => console.log(timingRecord(head, { ...all, gateMs: null })),
      );
  }

  listScores(after: number, limit: number) {
    return this.intake.listScores(after, limit);
  }

  /** This object's size on disk and rows per table: its part of GET /v0/storage. */
  storage() {
    return storageOf(this.ctx.storage.sql);
  }

  /**
   * Score requests by UTC day, program and version, as counted for GET /v0/programs (the last
   * 31 days), Q0TEST's apart: the owner's part of GET /v0/counts.
   */
  scoreCounts() {
    return this.ctx.storage.sql
      .exec<{ day: string; program: string; version: string; test: number; accepted: number; refused: number }>(
        `SELECT day, program, version, test, SUM(CASE WHEN result = 'accepted' THEN n ELSE 0 END) AS accepted, SUM(CASE WHEN result = 'accepted' THEN 0 ELSE n END) AS refused
         FROM program_days WHERE kind = 'score' GROUP BY day, program, version, test ORDER BY day, program, version, test`,
      )
      .toArray()
      .map((r) => ({ day: r.day, program: r.program, version: r.version, test: r.test === 1, accepted: r.accepted, refused: r.refused }));
  }

  /**
   * Contact outcome records (POST /v0/outcome) by UTC day, program and version, from the same
   * counts as scoreCounts: accepted (new and stored), repeats and refused, Q0TEST's apart. The
   * owner's part of GET /v0/counts.
   */
  outcomeCounts() {
    return this.ctx.storage.sql
      .exec<{ day: string; program: string; version: string; test: number; accepted: number; repeats: number; refused: number }>(
        `SELECT day, program, version, test, SUM(CASE WHEN result = 'accepted' THEN n ELSE 0 END) AS accepted, SUM(CASE WHEN result = 'repeat' THEN n ELSE 0 END) AS repeats,
           SUM(CASE WHEN result IN ('accepted', 'repeat') THEN 0 ELSE n END) AS refused
         FROM program_days WHERE kind = 'outcome' GROUP BY day, program, version, test ORDER BY day, program, version, test`,
      )
      .toArray()
      .map((r) => ({ day: r.day, program: r.program, version: r.version, test: r.test === 1, accepted: r.accepted, repeats: r.repeats, refused: r.refused }));
  }
}

/** The sections of GET /v0/stats that change only at a midnight or a removal, as stored. */
type MidnightStats = {
  records: ReturnType<ReturnType<typeof recordStats>["figures"]>;
  gate: { callsNeeded: number; operatorsNeeded: number; calls: number | null; operators: number | null };
};
/** What the steps of a build have counted so far (statsStep). */
type StatsState = { records: RecordState; gate: Size; perUser: [string, number][]; paired: { calls: number; operators: string[] } };

/** A call row as countCalls takes it. */
type StoredCall = { id: number; at: number; from: string; record: CallOutcome };
/** A count of calls as `cap` keeps them (each operator's earliest CAP), and its operators. */
type Size = { calls: number; operators: number };

/**
 * Adds `attempts` to `size`, the count `cap` would keep of every attempt added so far: each
 * operator's first CAP, whichever they are, since only the number is wanted. `perUser`
 * holds the attempts seen by operator.
 */
function addCounted(size: Size, perUser: Map<string, number>, attempts: { user: string }[]) {
  for (const { user } of attempts) {
    const n = perUser.get(user) ?? 0;
    perUser.set(user, n + 1);
    if (n === 0) size.operators++;
    if (n < CAP) size.calls++;
  }
}

/** What the Worker sends with a score request's calls, to join their timing lines to its own. */
type Timing = { id: string; sentAt: number };

/** The index of the first entry at or after `ms` in a list sorted by time. */
function firstAtOrAfter(list: { ms: number }[], ms: number): number {
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]!.ms < ms) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
