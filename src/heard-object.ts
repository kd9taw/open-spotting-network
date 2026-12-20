// The Heard object and POST /v0/heard (decisions 160 and 167). Batches are
// checked, limited, held in this object's storage before the reply, so nothing acknowledged
// is lost to a restart, and written once a minute as one gzipped object of JSON lines in the
// osn-capture bucket. No live product reads these records back (only a removal on request,
// to strip the operator's transmission parts from them, decision 215), and every line is
// marked unconfirmed (only a later, offline check against the feed confirms a receiver).
// The owner alone gets them, behind the token: a count with no callsign
// (GET /v0/heard/counts) and a second copy of the files (src/copy.ts), decision 203.
//
// The off switch is HEARD_ON. Anything but exactly "on", including unset, is off: the route
// answers 503 without reaching the object, and the object takes nothing and writes nothing.
// What it had already acknowledged stays held until it is on again. It is a secret, not a
// var in wrangler.jsonc, so no deploy changes it: `npx wrangler secret put HEARD_ON` (type
// on) turns it on and `npx wrangler secret delete HEARD_ON` turns it off, each a Cloudflare
// change the owner makes or approves.

import { DurableObject } from "cloudflare:workers";
import { WORKED_HEARD_S, decodedSender, locator } from "./cut-locators";
import { base } from "./gate0";
import { storageOf } from "./storage-size";
import { HEARD_BANDS_AT_ONCE, HEARD_CALL_PER_HOUR, HEARD_IP_PER_HOUR, HEARD_MAX_BATCHES, HEARD_OFF_WHY, SENT, addTally, checkHeard, type HeardBatch, type HeardSlot, type HeardTally } from "./heard";
import { HISTORY_BYTES_A_DAY_AN_ADDRESS, HISTORY_MAX_BYTES_A_CALL, HISTORY_NOT_OWNER_WHY, HISTORY_PARTS_A_DAY, HISTORY_PARTS_A_DAY_AN_ADDRESS, checkHistoryPart, splitOf, splitToRead, toNextDay, type HistoryAnswer, type HistoryPart } from "./heard-history";
import { MAX_BODY_BYTES, markerFor, readCapped } from "./intake";
import { exportPage } from "./export-page";
import { programOf } from "./outcomes";
import { putOnceMore } from "./r2-retry";
import { PAST_CALLS_MAX_INPUT, PAST_CALLS_QUIET_MS, PAST_CALLS_TRIES, RULES, dayInput, edgeLines, runRules, withoutShortEdges, type NotWorkedOut } from "./past-calls";

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** A band counts as in use by a callsign at an address until it has sent nothing on it for this long. */
const BANDS_WINDOW_MS = 2 * MINUTE;
/** A slot sent again within this long is stored once. Later repeats are left to the reader. */
const REPEATS_KEPT_MS = 30 * MINUTE;
/** At most this much text goes into one object; the rest follows a second later. */
const OBJECT_MAX_CHARS = 8_000_000;
/** Past this much held and not yet written (the bucket failing), new batches are refused. */
const HELD_MAX_CHARS = 1_000_000_000;
/** History set aside by a removal on request is deleted this long after it (decision 75). */
const SET_ASIDE_KEPT_MS = 30 * DAY;
/** At most this many keys in one bucket delete. */
const DELETE_AT_ONCE = 1000;
/** The live files, one a minute (alarm()). */
const LIVE_PREFIX = "heard/v1/live/";
/** At most this many live files are read in one alarm to strip, restore or index them (decision 215)... */
export const LIVE_FILES_AN_ALARM = 20;
/** ...and at most about this much text. */
const LIVE_CHARS_AN_ALARM = 16_000_000;
/**
 * A page of the owner's copy of a callsign's live decode records (GET /v0/export/decodes) reads
 * no file more once this much text is read: with a file of at most OBJECT_MAX_CHARS, a page holds
 * under 12 million characters, well inside the memory of the object and the Worker...
 */
const EXPORT_CHARS_A_PAGE = 4_000_000;
/** ...and at most this many files, one bucket read each, well under a request's subrequest limit. */
export const EXPORT_FILES_A_PAGE = 200;
/** The live_state names of the two one-time catch-ups: files with transmission parts, and every callsign's files. */
const TX_INDEX = { until: "until", cursor: "cursor", caught: "caught" };
const CALLS_INDEX = { until: "calls_until", cursor: "calls_cursor", caught: "calls_caught" };

export { HEARD_OFF_WHY };

export interface HeardResult {
  accepted: number;
  refused: { i: number; why: string }[];
  /** Set when the request as a whole was refused, or a limit was reached. */
  error?: { status: 400 | 429 | 503; why: string; /** Seconds until the limit reached frees, on a 429. */ retryAfter?: number };
}

const isOn = (env: Env) => env.HEARD_ON === "on";

export async function heardRoute(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
  if (!isOn(env)) return Response.json({ why: HEARD_OFF_WHY }, { status: 503 });
  const body = await readCapped(request, MAX_BODY_BYTES);
  if (body.error) return Response.json({ why: body.error.why }, { status: body.error.status });
  const batches = typeof body.json === "object" && body.json !== null ? (body.json as { batches?: unknown }).batches : undefined;
  // The address is never stored: only the day's marker of it.
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  const { accepted, refused, error } = await env.HEARD.getByName("heard").add(batches, ip);
  const headers = error?.retryAfter === undefined ? undefined : { "retry-after": String(error.retryAfter) };
  return Response.json(error ? { accepted, refused, why: error.why } : { accepted, refused }, { status: error?.status ?? 200, headers });
}

/** POST /v0/heard/history: one part of the history upload (src/heard-history.ts). */
export async function heardHistoryRoute(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
  if (!isOn(env)) return Response.json({ why: HEARD_OFF_WHY }, { status: 503 });
  const got = await checkHistoryPart(request, Math.floor(Date.now() / 1000));
  if (!got.ok) return Response.json({ why: got.why }, { status: got.status });
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  const answer = await env.HEARD.getByName("history").addHistory({ ...got.part, ip });
  if (answer.why) return Response.json({ why: answer.why }, { status: answer.status, headers: answer.retryAfter === undefined ? undefined : { "retry-after": String(answer.retryAfter) } });
  return Response.json({ result: answer.result, call: got.part.call, day: got.day });
}

export type HeardCount = HeardTally & {
  day: string;
  kind: "live" | "history";
};

/** GET /v0/heard/counts, the owner's alone (the token is checked by the router): both instances' rows. */
export async function heardCountsRoute(env: Env): Promise<Response> {
  const [live, history] = await Promise.all([env.HEARD.getByName("heard").decodeCounts(), env.HEARD.getByName("history").decodeCounts()]);
  const counts = [...live.counts, ...history.counts];
  const parts = [...live.parts, ...history.parts];
  return Response.json({ counts, parts });
}

/** GET /v0/storage's part for the Heard object: each name's size on disk and rows per table, no callsign. */
export async function heardStorageOf(env: Env) {
  const [heard, history] = await Promise.all([env.HEARD.getByName("heard").storage(), env.HEARD.getByName("history").storage()]);
  return { heard, history };
}

/** The reply's `history` on a removal or undo that could not reach the Heard object. */
export const HISTORY_ASIDE_FAILED = "not done: the decode history could not be reached; send this request again";

/**
 * A removal on request (`set`) or its undo (src/index.ts), for `call`'s decode history: how
 * many parts were set aside or brought back. It never fails the removal: the caller has already
 * set the other records aside or back, a failure here is logged with no callsign and answered
 * HISTORY_ASIDE_FAILED, and the same request sent again finishes it (both steps can be repeated
 * without harm).
 */
export async function setHistoryAsideOf(env: Env, call: string, set: boolean): Promise<number | string> {
  try {
    const history = env.HEARD.getByName("history");
    return await (set ? history.setHistoryAside(call) : history.undoHistoryAside(call));
  } catch {
    console.error(`removal: the decode history of 1 callsign was not ${set ? "set aside" : "brought back"}; the reply asks for the request to be sent again`);
    return HISTORY_ASIDE_FAILED;
  }
}

/** The reply's `live` on a removal or undo that could not reach the Heard object. */
export const LIVE_ASIDE_FAILED = "not done: the live decode records could not be reached; send this request again";

/**
 * A removal on request (`set`) or its undo (src/index.ts), for the transmission parts in
 * `call`'s kept live decode records (decision 215): how many files hold them, to be stripped,
 * or how many records' parts are to come back. The files are changed by the object's alarm,
 * a few at a time. Like setHistoryAsideOf, it never fails the removal.
 */
export async function setLiveAsideOf(env: Env, call: string, set: boolean): Promise<number | string> {
  try {
    const live = env.HEARD.getByName("heard");
    return await (set ? live.setLiveAside(call) : live.undoLiveAside(call));
  } catch {
    console.error(`removal: the live records of 1 callsign were not ${set ? "set to be stripped" : "set to come back"}; the reply asks for the request to be sent again`);
    return LIVE_ASIDE_FAILED;
  }
}

/**
 * The past calls worked out from `call`'s decode history (src/past-calls.ts), for the owner's
 * copy of its records (GET /v0/export): how many, and the request that gives them a page at a
 * time (pastCallsPageOf); if the history object cannot be reached, a sentence saying so, so the
 * copy is asked for again.
 */
export async function pastCallsOf(env: Env, call: string): Promise<Record<string, unknown> | string> {
  try {
    return { ...(await env.HEARD.getByName("history").pastCallsOf(call)), read: `/v0/export/past-calls?call=${encodeURIComponent(call)}` };
  } catch {
    console.error("export: the past calls of 1 callsign could not be read");
    return "not read: the decode history could not be reached; ask for the copy again";
  }
}

/**
 * The decodes' share of the owner's copy of `call`'s records (GET /v0/export): how many live files
 * hold its lines, whether the files from before that index are all indexed, and where to read
 * them; and its history parts not set aside, each with where to read it. Either, when its object
 * cannot be reached, is a sentence saying so, so the copy is asked for again.
 */
export async function decodesOf(env: Env, call: string): Promise<{ decodes: Record<string, unknown> | string; history: Record<string, unknown>[] | string }> {
  const again = (what: string) => `not read: the ${what} could not be reached; ask for the copy again`;
  let decodes: Record<string, unknown> | string;
  try {
    decodes = { ...(await env.HEARD.getByName("heard").liveDecodesOf(call)), read: `/v0/export/decodes?call=${encodeURIComponent(call)}` };
  } catch {
    console.error("export: the live decode records of 1 callsign could not be counted");
    decodes = again("live decode records");
  }
  let history: Record<string, unknown>[] | string;
  try {
    history = (await env.HEARD.getByName("history").historyPartsOf(call)).map((p) => ({ ...p, read: `/v0/export/history?key=${encodeURIComponent(p.key)}` }));
  } catch {
    console.error("export: the decode history of 1 callsign could not be listed");
    history = again("decode history");
  }
  return { decodes, history };
}

/**
 * GET /v0/export/decodes, the owner's only: a page of `call`'s live decode records as stored
 * (Heard.exportDecodes), as the reply's JSON text, each line put in as stored, never parsed
 * again; `next` is the request for the next page, or null after the last.
 */
export async function decodesPageOf(env: Env, call: string, after: number): Promise<string> {
  const page = await env.HEARD.getByName("heard").exportDecodes(call, after);
  const next = page.after === null ? null : `/v0/export/decodes?call=${encodeURIComponent(call)}&after=${encodeURIComponent(page.after)}`;
  return `{"decodes":[${page.lines.join(",")}],"next":${JSON.stringify(next)}}`;
}

/** GET /v0/export/past-calls, the owner's only: a page of `call`'s past calls (Heard.exportPastCalls). */
export const pastCallsPageOf = (env: Env, call: string, after: number) => env.HEARD.getByName("history").exportPastCalls(call, after);

/** GET /v0/export/history, the owner's only: the stored body of history part `key` when it is held and not set aside; else null. */
export async function historyPartOf(env: Env, key: string): Promise<ReadableStream | null> {
  if (!(await env.HEARD.getByName("history").historyPartHeld(key))) return null;
  return (await env.ARCHIVE.get(key))?.body ?? null;
}

/** How far the live part of removals has got (GET /v0/removals/live, the owner's). */
export const liveStatusOf = (env: Env) => env.HEARD.getByName("heard").liveStatus();

/** The owner's count of past calls (GET /v0/past-calls). */
export const pastCallsCount = (env: Env) => env.HEARD.getByName("history").pastCallsCount();

/** The owner's counts of uploads by day (GET /v0/counts): live from the "heard" object, history from "history". */
export const uploadCountsOf = async (env: Env) => {
  const [live, history] = await Promise.all([env.HEARD.getByName("heard").uploadCounts("live"), env.HEARD.getByName("history").uploadCounts("history")]);
  return { live, history };
};

export class Heard extends DurableObject<Env> {
  /** Requests this hour, by `c:<callsign> <marker>` and `i:<marker>`. In memory: a restart forgives. */
  private counts = { hour: 0, n: new Map<string, number>() };
  /** When each callsign at an address last sent on each band. */
  private bands = new Map<string, Map<string, number>>();
  /** Slots taken recently, by key, with when. */
  private repeats = new Map<string, number>();
  private held = 0;
  private salt?: { day: number; salt: string };
  /** History days being stored, by key prefix (`<callsign>/<day>.`): one request a day at a time. */
  private storing = new Set<string>();
  /** Whether this run of the object has looked for past calls worked out by other rules. */
  #rulesChecked = false;
  /**
   * Decision 210 across batches: by base callsign, each station shaped as a locator it decoded
   * sending lately, with the latest slot (s), so what it sent to that station keeps the call
   * whole (src/heard.ts). Only those: no other call is ever cut. In memory: a restart forgets,
   * and then such a call is cut, which loses detail, never location.
   */
  #senders = new Map<string, Map<string, number>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    // Batches taken and not yet in the bucket: one row a request, deleted once written.
    sql.exec("CREATE TABLE IF NOT EXISTS pending (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, lines TEXT NOT NULL, keys TEXT NOT NULL)");
    // Decision 215, added in place: the base callsigns whose lines in the row carry transmission
    // parts, as JSON (NULL in rows taken before: worked out from the lines when written).
    if (!sql.exec<{ name: string }>("PRAGMA table_info(pending)").toArray().some((c) => c.name === "tx")) sql.exec("ALTER TABLE pending ADD COLUMN tx TEXT");
    // Which live files hold lines of a base callsign with transmission parts, and the earliest
    // such line's arrival; a removal on request (`live_removed`, with when) has the alarm strip
    // them from the lines that came before it. The parts stripped are set aside in `live_aside`
    // (a line by its number in the file, `parts` as [[slot index, {msg, df, powerW, powerSrc}]],
    // `at` the removal's time) for 30 days, and put back on an undo (`back`). `live_state`:
    // `until`, the first file this code wrote (files up to it are indexed once by the catch-up),
    // `cursor`, how far that got, and `caught` once it is done.
    sql.exec("CREATE TABLE IF NOT EXISTS live_tx (call TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (call, key))");
    sql.exec("CREATE INDEX IF NOT EXISTS live_tx_key ON live_tx (key)");
    sql.exec("CREATE TABLE IF NOT EXISTS live_removed (call TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS live_aside (id INTEGER PRIMARY KEY AUTOINCREMENT, call TEXT NOT NULL, key TEXT NOT NULL, line INTEGER NOT NULL, parts TEXT NOT NULL, at INTEGER NOT NULL, back INTEGER NOT NULL DEFAULT 0)");
    sql.exec("CREATE INDEX IF NOT EXISTS live_aside_key ON live_aside (key)");
    sql.exec("CREATE TABLE IF NOT EXISTS live_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    // Which live files hold lines of a base callsign, for the owner's copy of its records (legal
    // audit P2-4.2): each file's key once, numbered (live_files), and the callsigns by that
    // number (live_calls), about a quarter of the size of a key a row. Kept from `calls_until` in
    // live_state, the first file this code wrote; the files up to it are indexed once by a
    // catch-up of their own (`calls_cursor`, `calls_caught`), as live_tx's are.
    sql.exec("CREATE TABLE IF NOT EXISTS live_files (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE)");
    sql.exec("CREATE TABLE IF NOT EXISTS live_calls (call TEXT NOT NULL, file INTEGER NOT NULL, PRIMARY KEY (call, file)) WITHOUT ROWID");
    // Live files that could not be read or written: left out until `retry`, then indexed again.
    sql.exec("CREATE TABLE IF NOT EXISTS live_bad (key TEXT PRIMARY KEY, tries INTEGER NOT NULL, retry INTEGER NOT NULL)");
    // A random salt a day for the address marker, deleted the next day.
    sql.exec("CREATE TABLE IF NOT EXISTS salts (day INTEGER PRIMARY KEY, salt TEXT NOT NULL)");
    // The history upload (src/heard-history.ts): every part held, with its owner (the SHA-256 of
    // the key that sent it) and, once a removal on request has set it aside, when (decision 75).
    sql.exec("CREATE TABLE IF NOT EXISTS history (key TEXT PRIMARY KEY, call TEXT NOT NULL, owner TEXT NOT NULL, hash TEXT NOT NULL, raw INTEGER NOT NULL, gz INTEGER NOT NULL, aside INTEGER)");
    sql.exec("CREATE INDEX IF NOT EXISTS history_call ON history (call)");
    // Decision 212, added in place to a table made before it: each part's format (rows stored
    // before are 0.4.0's, format 1) and its count of transmitting slots (NULL: not counted).
    const columns = new Set(sql.exec<{ name: string }>("PRAGMA table_info(history)").toArray().map((c) => c.name));
    if (!columns.has("fmt")) sql.exec("ALTER TABLE history ADD COLUMN fmt INTEGER NOT NULL DEFAULT 1");
    if (!columns.has("tx")) sql.exec("ALTER TABLE history ADD COLUMN tx INTEGER");
    // Whose each base callsign's history is: the SHA-256 of the first install key that sent a
    // part for it (never the key). A removal on request moves it to history_aside, with when,
    // until an undo brings it back or 30 days pass.
    sql.exec("CREATE TABLE IF NOT EXISTS history_owner (call TEXT PRIMARY KEY, owner TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS history_aside (call TEXT NOT NULL, owner TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (call, owner))");
    sql.exec("CREATE TABLE IF NOT EXISTS history_count (call TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (call, day))");
    // The same by the day's marker of the address (never the address), with bytes stored from it.
    sql.exec("CREATE TABLE IF NOT EXISTS history_addr (marker TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, gz INTEGER NOT NULL, PRIMARY KEY (marker, day))");
    // Past calls (src/past-calls.ts), one row a callsign-day as sent (`sent`; `call` is its base,
    // as removals count): the rules' version, the calls and contacts, why none when a format-2
    // day gives none, and the call records as JSON lines. Derived from the history alone, so a
    // removal deletes them and an undo works them out again.
    sql.exec("CREATE TABLE IF NOT EXISTS past_calls (sent TEXT NOT NULL, day TEXT NOT NULL, call TEXT NOT NULL, rules TEXT NOT NULL, at INTEGER NOT NULL, n INTEGER NOT NULL, ok INTEGER NOT NULL, why TEXT, lines TEXT NOT NULL, PRIMARY KEY (sent, day))");
    sql.exec("CREATE INDEX IF NOT EXISTS past_calls_call ON past_calls (call)");
    // The days to work out, with when each was last marked and how many times (`n`), so a day
    // marked again while it was being worked out is worked out again; and, for a day whose
    // parts could not be read, how many times it was tried and when it is tried again.
    sql.exec("CREATE TABLE IF NOT EXISTS past_todo (sent TEXT NOT NULL, day TEXT NOT NULL, call TEXT NOT NULL, at INTEGER NOT NULL, n INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, retry INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (sent, day))");
    sql.exec("CREATE INDEX IF NOT EXISTS past_todo_call ON past_todo (call, at)");
    // The owner's private count (decision 203), by UTC day of arrival: what was stored, live in
    // the "heard" instance and history in the "history" one, by program, app and band; and the
    // history parts stored or replaced, with their gzipped bytes. No callsign, locator or marker.
    // A replaced part counts again in full: these count arrivals, not what is held.
    sql.exec("CREATE TABLE IF NOT EXISTS heard_count (day TEXT NOT NULL, kind TEXT NOT NULL, src TEXT NOT NULL, app TEXT NOT NULL, band TEXT NOT NULL, batches INTEGER NOT NULL, slots INTEGER NOT NULL, decodes INTEGER NOT NULL, PRIMARY KEY (day, kind, src, app, band))");
    sql.exec("CREATE TABLE IF NOT EXISTS heard_parts (day TEXT NOT NULL, result TEXT NOT NULL, parts INTEGER NOT NULL, gz INTEGER NOT NULL, PRIMARY KEY (day, result))");
    // The owner's counts (GET /v0/counts), by UTC day: live batches taken, and the files and
    // bytes written to the bucket, live ("live") or history parts ("history"). No callsign or
    // marker. Two rows a day, kept.
    sql.exec("CREATE TABLE IF NOT EXISTS upload_days (day TEXT NOT NULL, kind TEXT NOT NULL, batches INTEGER NOT NULL DEFAULT 0, objects INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind))");
    // The held size is summed in SQLite, and only keys still inside the repeat window come
    // back into memory: after a long bucket outage the store may hold far more than the
    // object's memory, and a constructor that failed would keep the alarm from draining it.
    // Once rows are written and deleted their keys survive only in memory, so after a write
    // and a restart a batch sent again is stored a second time: readers drop repeated slots.
    this.held = sql.exec<{ n: number | null }>("SELECT SUM(LENGTH(lines)) AS n FROM pending").one().n ?? 0;
    for (const r of sql.exec<{ at: number; keys: string }>("SELECT at, keys FROM pending WHERE at > ?", Date.now() - REPEATS_KEPT_MS)) {
      for (const k of JSON.parse(r.keys) as string[]) this.repeats.set(k, r.at);
    }
  }

  async add(batches: unknown, ip: string): Promise<HeardResult> {
    const out: HeardResult = { accepted: 0, refused: [] };
    if (!isOn(this.env)) return { ...out, error: { status: 503, why: HEARD_OFF_WHY } };
    if (!Array.isArray(batches)) return { ...out, error: { status: 400, why: "batches: must be a list" } };
    if (batches.length > HEARD_MAX_BATCHES) return { ...out, error: { status: 400, why: `batches: at most ${HEARD_MAX_BATCHES} in one request` } };
    if (this.held > HELD_MAX_CHARS) return { ...out, error: { status: 503, why: "heard: the store is behind; send again later" } };

    // Everything that waits comes first. From here to the insert nothing does, so two
    // requests cannot both take the same slot.
    const now = Date.now();
    const from = await markerFor(this.#todaysSalt(now), ip);
    const checked = batches.map((b) => {
      const got = checkHeard(b, Math.floor(now / 1000), false, (me, sender) => this.#senders.get(base(me))?.get(sender));
      if (got.ok) this.#noteSenders(got.record);
      return got;
    });
    const keys = await Promise.all(checked.map((got) => (got.ok ? Promise.all(got.record.slots.map((s) => slotKey(got.record, s))) : [])));

    const hour = Math.floor(now / HOUR);
    if (this.counts.hour !== hour) this.counts = { hour, n: new Map() };
    const n = this.counts.n;
    // Each limit frees at its own time: the hourly ones when the hour turns, bands at once
    // when the band used longest ago has been quiet long enough. A 429 waits for the latest.
    const nextHour = (hour + 1) * HOUR;
    let freeAt = 0;
    const over = (why: string, i: number, frees: number) => {
      out.refused.push({ i, why });
      freeAt = Math.max(freeAt, frees);
      out.error = { status: 429, why, retryAfter: Math.ceil((freeAt - now) / 1000) };
    };
    const address = `i:${from}`;
    if ((n.get(address) ?? 0) >= HEARD_IP_PER_HOUR) {
      batches.forEach((_, i) => over(`limit: ${HEARD_IP_PER_HOUR} requests an hour from one address`, i, nextHour));
      return out;
    }
    n.set(address, (n.get(address) ?? 0) + 1);
    // A request counts once for each callsign in it. Counted at one address, so batches sent
    // under someone's callsign from elsewhere cannot use up what the operator may send.
    const callsOver = new Set<string>();
    for (const call of new Set(checked.flatMap((got) => (got.ok ? [base(got.record.call)] : [])))) {
      const key = `c:${call} ${from}`;
      if ((n.get(key) ?? 0) >= HEARD_CALL_PER_HOUR) callsOver.add(call);
      else n.set(key, (n.get(key) ?? 0) + 1);
    }

    const lines: string[] = [];
    const taken: string[] = [];
    const sentBy = new Set<string>();
    const tally = new Map<string, HeardTally>();
    checked.forEach((got, i) => {
      if (!got.ok) return void out.refused.push({ i, why: got.why });
      const batch = got.record;
      const call = base(batch.call);
      if (callsOver.has(call)) return over(`limit: ${HEARD_CALL_PER_HOUR} requests an hour from one callsign at one address`, i, nextHour);
      const who = `${call} ${from}`;
      const recent = this.bands.get(who) ?? new Map<string, number>();
      for (const [band, at] of recent) if (at <= now - BANDS_WINDOW_MS) recent.delete(band);
      if (!recent.has(batch.band) && recent.size >= HEARD_BANDS_AT_ONCE) {
        return over(`limit: ${HEARD_BANDS_AT_ONCE} bands at once from one callsign at one address`, i, Math.min(...recent.values()) + BANDS_WINDOW_MS);
      }
      recent.set(batch.band, now);
      this.bands.set(who, recent);
      // A slot already taken (the reply was lost and the batch sent again) is not stored twice.
      const fresh = batch.slots.filter((_, j) => {
        const key = keys[i]![j]!;
        if (this.repeats.has(key)) return false;
        this.repeats.set(key, now);
        taken.push(key);
        return true;
      });
      out.accepted++;
      if (!fresh.length) return;
      lines.push(JSON.stringify({ at: now, from, confirmed: false, ...batch, slots: fresh }));
      if (fresh.some(hasParts)) sentBy.add(call);
      addTally(tally, batch, fresh);
    });
    if (out.accepted) this.#countUpload("live", now, { batches: out.accepted });

    if (lines.length) {
      const text = lines.join("\n");
      this.ctx.storage.sql.exec("INSERT INTO pending (at, lines, keys, tx) VALUES (?, ?, ?, ?)", now, text, JSON.stringify(taken), JSON.stringify([...sentBy]));
      this.#count(now, "live", tally.values());
      this.held += text.length;
      // By the minute, whatever later alarm is set (a set-aside deletion, decision 215).
      await this.#alarmBy(nextMinute(now));
    }
    return out;
  }

  /**
   * One part of the history upload, checked by the route: the limits, "have it" for the same
   * part, a higher format or, in one format, a longer version replacing what is held, then the
   * write. It says only what became of it.
   */
  async addHistory(part: HistoryPart): Promise<HistoryAnswer> {
    if (!isOn(this.env)) return { status: 503, why: HEARD_OFF_WHY };
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const call = base(part.call);
    // The address is never stored: only the day's marker of it. Everything that waits comes
    // first; from here to the counts' insert nothing does, so two requests cannot both pass a
    // count.
    const from = await markerFor(this.#todaysSalt(now), part.ip ?? "unknown");
    // One request at a time for a callsign's day, whichever part or split: another waits for
    // nothing and is asked to send again, before anything is counted. Each request awaits the
    // bucket between reading the day's rows and changing them, and two at once could lose the
    // day, or leave the bucket and the table holding different copies.
    const { prefix, of } = splitOf(part.key);
    if (this.storing.has(prefix)) return { status: 503, why: "heard: another part of this callsign's day is being stored; send again in a few seconds", retryAfter: 5 };
    this.storing.add(prefix);
    try {
      return await this.#storeHistory(part, call, from, now, today, prefix, of);
    } finally {
      this.storing.delete(prefix);
    }
  }

  /**
   * A removal on request (decision 75): every part held for `call` is set aside, never read
   * again and deleted 30 days from now; its owner is set aside with them, and its parts counted
   * today are forgotten, so the next key to send owns the callsign. The past calls worked out
   * from it, and its days waiting to be, are deleted at once. Answers how many parts.
   */
  async setHistoryAside(call: string): Promise<number> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const c = base(call);
    const owner = this.#ownerOf(c);
    if (owner !== undefined) sql.exec("INSERT INTO history_aside (call, owner, at) VALUES (?, ?, ?) ON CONFLICT (call, owner) DO UPDATE SET at = excluded.at", c, owner, now);
    sql.exec("DELETE FROM history_owner WHERE call = ?", c);
    sql.exec("DELETE FROM history_count WHERE call = ?", c);
    // Past calls are not set aside but deleted: an undo works them out again from the history.
    sql.exec("DELETE FROM past_calls WHERE call = ?", c);
    sql.exec("DELETE FROM past_todo WHERE call = ?", c);
    const n = sql.exec("UPDATE history SET aside = ? WHERE call = ? AND aside IS NULL RETURNING key", now, c).toArray().length;
    if (n) await this.#alarmBy(now + SET_ASIDE_KEPT_MS);
    return n;
  }

  /**
   * The undo of a removal made by mistake, within its 30 days: the owner the latest removal set
   * aside owns `call` again, and its parts set aside within the last 30 days come back. A key
   * that sent parts for it since then has them set aside in its turn, from now, but is not an
   * owner set aside: an undo sent again changes nothing. The days that came back are worked out
   * again (past calls are never set aside). Answers how many parts came back.
   */
  async undoHistoryAside(call: string): Promise<number> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const c = base(call);
    // What is past its 30 days goes first, so nothing deleted late comes back.
    await this.#dropSetAside(now);
    const back = sql.exec<{ owner: string }>("SELECT owner FROM history_aside WHERE call = ? ORDER BY at DESC LIMIT 1", c).toArray()[0]?.owner;
    if (back === undefined) return 0;
    const owner = this.#ownerOf(c);
    if (owner !== undefined && owner !== back) {
      if (sql.exec("UPDATE history SET aside = ? WHERE call = ? AND owner = ? AND aside IS NULL RETURNING key", now, c, owner).toArray().length) await this.#alarmBy(now + SET_ASIDE_KEPT_MS);
    }
    sql.exec("DELETE FROM history_aside WHERE call = ? AND owner = ?", c, back);
    sql.exec("INSERT INTO history_owner (call, owner) VALUES (?, ?) ON CONFLICT (call) DO UPDATE SET owner = excluded.owner", c, back);
    // Only what is still within its 30 days: a part whose delete failed stays set aside. The
    // past calls of whatever was held are gone, and the days that came back are worked out again.
    const keys = sql.exec<{ key: string }>("UPDATE history SET aside = NULL WHERE call = ? AND owner = ? AND aside >= ? RETURNING key", c, back, now - SET_ASIDE_KEPT_MS).toArray().map((r) => r.key);
    sql.exec("DELETE FROM past_calls WHERE call = ?", c);
    sql.exec("DELETE FROM past_todo WHERE call = ?", c);
    for (const k of keys) {
      const { sent, day } = sentDayOf(k);
      this.#markPastDays(c, sent, [day], now);
    }
    if (keys.length) await this.#alarmBy(now + PAST_CALLS_QUIET_MS);
    return keys.length;
  }

  /**
   * A removal on request, for the live decode records (decision 215): every line of `call` (by
   * its base) that came before now loses its transmission parts, set aside for 30 days. Only
   * marked here; the alarm strips the files, at once and a few at a time. Answers how many
   * files hold the callsign's parts.
   */
  async setLiveAside(call: string): Promise<number> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const c = base(call);
    sql.exec("INSERT INTO live_removed (call, at) VALUES (?, ?) ON CONFLICT (call) DO UPDATE SET at = excluded.at", c, now);
    await this.#startLive(now);
    return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM live_tx WHERE call = ?", c).one().n;
  }

  /**
   * Its undo within the 30 days: lines not yet stripped are left as they are, and the parts set
   * aside within the last 30 days go back into their lines (the alarm). Answers how many lines.
   */
  async undoLiveAside(call: string): Promise<number> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const c = base(call);
    sql.exec("DELETE FROM live_removed WHERE call = ?", c);
    const n = sql.exec("UPDATE live_aside SET back = 1 WHERE call = ? AND back = 0 AND at >= ? RETURNING id", c, now - SET_ASIDE_KEPT_MS).toArray().length;
    if (n) await this.#alarmBy(now);
    return n;
  }

  /**
   * The owner's view of the live part of removals (GET /v0/removals/live): whether the one-time
   * catch-up is through, the files that could not be read (tried again hourly), each removal
   * with the files still to strip, done when none are left and nothing is unread, and how many
   * lines' parts are still to come back after an undo.
   */
  async liveStatus() {
    const sql = this.ctx.storage.sql;
    await this.#startCatchUp();
    const caughtUp = this.#liveState(TX_INDEX.caught) !== undefined;
    const unreadable = sql.exec<{ key: string; tries: number; retry: number }>("SELECT key, tries, retry FROM live_bad ORDER BY key").toArray().map((r) => ({ key: r.key, tries: r.tries, retry: r.retry }));
    const removals = sql
      .exec<{ call: string; at: number; files: number }>("SELECT r.call, r.at, (SELECT COUNT(*) FROM live_tx x WHERE x.call = r.call AND x.at <= r.at) AS files FROM live_removed r ORDER BY r.call")
      .toArray()
      .map((r) => ({ call: r.call, at: r.at, files: r.files, done: caughtUp && r.files === 0 && unreadable.length === 0 }));
    const restoring = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM live_aside WHERE back = 1").one().n;
    return { caughtUp, unreadable, removals, restoring };
  }

  /** How many live files hold `call`'s lines (by its base callsign), and whether every older file is indexed yet. */
  async liveDecodesOf(call: string): Promise<{ files: number; caughtUp: boolean }> {
    await this.#startCatchUp();
    const files = this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM live_calls WHERE call = ?", base(call)).one().n;
    return { files, caughtUp: this.#liveState(CALLS_INDEX.caught) !== undefined };
  }

  /**
   * A page of `call`'s live decode records (by its base callsign), as stored, one JSON line each:
   * from the files numbered after `after` (a number a page gave, 0 for the first), in the order
   * they were indexed, at most EXPORT_FILES_A_PAGE files and no file more once
   * EXPORT_CHARS_A_PAGE characters are read; and the number of the last file read, when more
   * follow. Each line carries its time (`at`). Lines still waiting to be written (under a minute
   * old) are not in it.
   */
  async exportDecodes(call: string, after: number): Promise<{ lines: string[]; after: number | null }> {
    const sql = this.ctx.storage.sql;
    const c = base(call);
    const files = sql
      .exec<{ file: number; key: string }>("SELECT c.file, f.key FROM live_calls c JOIN live_files f ON f.id = c.file WHERE c.call = ? AND c.file > ? ORDER BY c.file LIMIT ?", c, after, EXPORT_FILES_A_PAGE)
      .toArray();
    const lines: string[] = [];
    let chars = 0;
    let last: number | undefined;
    for (const { file, key } of files) {
      if (chars >= EXPORT_CHARS_A_PAGE) break;
      const text = (await this.#readPart(key)) ?? "";
      chars += text.length;
      for (const line of text.split("\n")) {
        const of = line ? (JSON.parse(line) as Partial<LiveLine>).call : undefined;
        if (typeof of === "string" && base(of) === c) lines.push(line);
      }
      last = file;
    }
    const more = last !== undefined && sql.exec("SELECT 1 FROM live_calls WHERE call = ? AND file > ? LIMIT 1", c, last).toArray().length > 0;
    return { lines, after: more ? last! : null };
  }

  /** `call`'s history parts not set aside (by its base callsign), for the owner's copy. */
  historyPartsOf(call: string): { key: string; fmt: number; raw: number; gz: number }[] {
    return this.ctx.storage.sql.exec<{ key: string; fmt: number; raw: number; gz: number }>("SELECT key, fmt, raw, gz FROM history WHERE call = ? AND aside IS NULL ORDER BY key", base(call)).toArray();
  }

  /** Whether `key` is a history part held and not set aside (GET /v0/export/history and src/copy.ts give only those). */
  historyPartHeld(key: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM history WHERE key = ? AND aside IS NULL", key).toArray().length > 0;
  }

  /** How many past calls `call` has (by its base callsign), for the operator's copy (GET /v0/export). */
  pastCallsOf(call: string): { calls: number } {
    return { calls: this.ctx.storage.sql.exec<{ n: number }>("SELECT COALESCE(SUM(n), 0) AS n FROM past_calls WHERE call = ? AND lines != ''", base(call)).one().n };
  }

  /**
   * A page of `call`'s past calls (by its base callsign), for the operator's copy
   * (GET /v0/export/past-calls): the worked-out days numbered after `after` (0 for the first
   * page), in the order they were first worked out, each day's calls as stored (exportPage).
   */
  exportPastCalls(call: string, after: number): { texts: string[]; after: number | null } {
    const rows = this.ctx.storage.sql.exec<{ id: number; lines: string }>(
      "SELECT rowid AS id, lines FROM past_calls WHERE call = ? AND lines != '' AND rowid > ? ORDER BY rowid", base(call), after);
    return exportPage(rows, (r) => r.lines.split("\n").join(","));
  }

  /**
   * The owner's count (GET /v0/past-calls): operators with past calls worked out, days worked
   * out, days waiting, days not worked out by why, past calls and contacts.
   */
  pastCallsCount() {
    const sql = this.ctx.storage.sql;
    const done = sql.exec<{ operators: number; days: number; calls: number | null; contacts: number | null }>("SELECT COUNT(DISTINCT call) AS operators, COUNT(*) AS days, SUM(n) AS calls, SUM(ok) AS contacts FROM past_calls").one();
    const notWorkedOut: Record<string, number> = {};
    for (const r of sql.exec<{ why: string; n: number }>("SELECT why, COUNT(*) AS n FROM past_calls WHERE why IS NOT NULL GROUP BY why ORDER BY why")) notWorkedOut[r.why] = r.n;
    const waiting = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM past_todo").one().n;
    return { operators: done.operators, days: done.days, waiting, notWorkedOut, calls: done.calls ?? 0, contacts: done.contacts ?? 0 };
  }

  /**
   * The stored parts a reader takes as `call`'s `day` (YYYY-MM-DD), as sent under that callsign:
   * its current owner's parts not set aside, one split of them (splitToRead). Names only.
   */
  historyToRead(call: string, day: string): string[] {
    const owner = this.#ownerOf(base(call));
    if (owner === undefined) return [];
    const prefix = `heard/v1/history/${call.replaceAll("/", "_")}/${owner}/${day}.`;
    const rows = this.ctx.storage.sql
      .exec<{ key: string; raw: number; owner: string; fmt: number }>("SELECT key, raw, owner, fmt FROM history WHERE call = ? AND owner = ? AND aside IS NULL", base(call), owner)
      .toArray()
      .filter((r) => splitOf(r.key).prefix === prefix);
    return splitToRead(rows, owner);
  }

  /** Marks `sent`'s `days` (YYYY-MM-DD) to be worked out once its history has gone quiet. */
  #markPastDays(call: string, sent: string, days: string[], now: number) {
    for (const day of days) {
      this.ctx.storage.sql.exec("INSERT INTO past_todo (sent, day, call, at, n) VALUES (?, ?, ?, ?, 1) ON CONFLICT (sent, day) DO UPDATE SET at = excluded.at, n = n + 1, tries = 0, retry = 0", sent, day, call, now);
    }
  }

  /**
   * Works out one day of past calls, the first ready: one day an alarm, so each run stays well
   * inside the CPU limit (the clock does not advance during CPU work, so no time budget can
   * bound a run). A day is ready once its callsign has sent no history for PAST_CALLS_QUIET_MS.
   * What is read is checked again before the write: a day marked again meanwhile (a part
   * stored, an undo), no longer marked (a removal), or marked afresh for another owner (a
   * removal, then another key's part) is not written. A day that cannot be read waits on its
   * own, and one that cannot be written is recorded as such: neither holds up the others. Then
   * sets the next alarm.
   */
  async #workOutPastDay(now: number) {
    const sql = this.ctx.storage.sql;
    // A day worked out by other rules is worked out again: looked for once a run, since new
    // rules come only with a deploy, which starts the object again.
    if (!this.#rulesChecked) {
      sql.exec("INSERT INTO past_todo (sent, day, call, at, n) SELECT sent, day, call, 0, 1 FROM past_calls WHERE rules != ? ON CONFLICT (sent, day) DO NOTHING", RULES);
      this.#rulesChecked = true;
    }
    const quiet = now - PAST_CALLS_QUIET_MS;
    const ready = sql
      .exec<{ sent: string; day: string; call: string; at: number; n: number; tries: number }>("SELECT sent, day, call, at, n, tries FROM past_todo t WHERE retry <= ? AND NOT EXISTS (SELECT 1 FROM past_todo u WHERE u.call = t.call AND u.at > ?) ORDER BY call, sent, day LIMIT 1", now, quiet)
      .toArray()[0];
    if (ready) {
      const owner = this.#ownerOf(ready.call);
      let got: PastDay | "busy" | "unreadable";
      try {
        got = await this.#pastDay(ready.sent, ready.day);
      } catch (e) {
        console.error("heard history: reading a day for past calls failed:", e instanceof Error ? e.message : String(e));
        got = ready.tries + 1 >= PAST_CALLS_TRIES ? { why: "part unreadable" } : "unreadable";
      }
      const still = sql.exec<{ at: number; n: number }>("SELECT at, n FROM past_todo WHERE sent = ? AND day = ?", ready.sent, ready.day).toArray()[0];
      const same = still?.n === ready.n && still.at === ready.at && this.#ownerOf(ready.call) === owner;
      if (got === "busy" || got === "unreadable") {
        // Being stored, or not read: this day alone is tried again later; the callsign's other
        // days go on.
        if (same) sql.exec("UPDATE past_todo SET tries = tries + ?, retry = ? WHERE sent = ? AND day = ?", got === "unreadable" ? 1 : 0, Date.now() + PAST_CALLS_QUIET_MS, ready.sent, ready.day);
      } else if (same) {
        if (got === null) sql.exec("DELETE FROM past_calls WHERE sent = ? AND day = ?", ready.sent, ready.day);
        else {
          const calls = "calls" in got ? got.calls : [];
          const write = (n: number, ok: number, why: string | null, lines: string) =>
            sql.exec(
              "INSERT INTO past_calls (sent, day, call, rules, at, n, ok, why, lines) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (sent, day) DO UPDATE SET call = excluded.call, rules = excluded.rules, at = excluded.at, n = excluded.n, ok = excluded.ok, why = excluded.why, lines = excluded.lines",
              ready.sent, ready.day, ready.call, RULES, Date.now(), n, ok, why, lines,
            );
          try {
            write(calls.length, calls.filter((c) => c.ok === true).length, "why" in got ? got.why : null, calls.map((c) => JSON.stringify(c)).join("\n"));
          } catch (e) {
            // A row the store refuses (one too large, say) would refuse again: recorded without
            // its calls, so the day is not tried again at the head of the queue.
            const why: NotWorkedOut = `not stored: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`;
            console.error("heard history: past calls of a day not stored:", why);
            write(0, 0, why, "");
          }
        }
        sql.exec("DELETE FROM past_todo WHERE sent = ? AND day = ? AND n = ? AND at = ?", ready.sent, ready.day, ready.n, ready.at);
      }
    }
    // The next: at once while a day is ready, else when the first day is (its callsign quiet,
    // and its own retry time passed).
    const next = sql.exec<{ at: number | null }>("SELECT MIN(MAX(t.retry, c.last + ?)) AS at FROM past_todo t JOIN (SELECT call, MAX(at) AS last FROM past_todo GROUP BY call) c ON c.call = t.call", PAST_CALLS_QUIET_MS).one().at;
    if (next !== null) await this.#alarmBy(Math.max(next, Date.now()));
  }

  /**
   * `sent`'s past calls of `day`, from the complete copy of it in format 2, its owner's and not
   * set aside, and the same of the days either side: null when there is no such copy (format 1,
   * a split missing parts, or nothing held), "busy" while one of the three days is being stored.
   * Throws when a part cannot be read.
   */
  async #pastDay(sent: string, day: string): Promise<PastDay | "busy"> {
    const from = Date.parse(`${day}T00:00:00Z`) / 1000;
    const days = [from - 86_400, from, from + 86_400].map((t) => new Date(t * 1000).toISOString().slice(0, 10));
    const keys = days.map((d) => this.#completeFormat2(sent, d));
    if (keys.flat().some((k) => this.storing.has(splitOf(k).prefix))) return "busy";
    const own = keys[1]!;
    if (!own.length) return null;
    // Known too large before anything is read: the day's own parts are read whole.
    const raw = own.reduce((sum, k) => sum + (this.ctx.storage.sql.exec<{ raw: number }>("SELECT raw FROM history WHERE key = ?", k).toArray()[0]?.raw ?? 0), 0);
    if (raw > PAST_CALLS_MAX_INPUT) return { why: "too large" };
    const read = async (k: string) => {
      const text = await this.#readPart(k);
      if (text === null) throw new Error("a part listed is not in the bucket");
      return text;
    };
    const edges: string[] = [];
    const short = { before: false, after: false };
    for (const [side, ks] of [["before", keys[0]!], ["after", keys[2]!]] as const) {
      for (const k of ks) {
        const got = edgeLines(await read(k), from);
        edges.push(...got.lines);
        short[side] ||= got.short;
      }
    }
    const texts: string[] = [];
    for (const k of own) texts.push(await read(k));
    const got = dayInput(texts, edges);
    if ("why" in got) return got;
    if (!("input" in got)) return { calls: [] };
    const { default: rules } = await import("../build/osn-replay.wasm");
    const out = await runRules(rules, got.input, from);
    return "calls" in out ? { calls: withoutShortEdges(out.calls, from, short) } : out;
  }

  /** The keys of `sent`'s `day` a reader takes, when they are a complete split in format 2; else none. */
  #completeFormat2(sent: string, day: string): string[] {
    const keys = this.historyToRead(sent, day);
    if (!keys.length || keys.length !== splitOf(keys[0]!).of) return [];
    const fmt = (k: string) => this.ctx.storage.sql.exec<{ fmt: number }>("SELECT fmt FROM history WHERE key = ?", k).toArray()[0]?.fmt ?? 1;
    return keys.every((k) => fmt(k) >= 2) ? keys : [];
  }

  /** A stored part's text, or null when the bucket does not hold it. */
  async #readPart(key: string): Promise<string | null> {
    const object = await this.env.ARCHIVE.get(key);
    if (!object) return null;
    return new Response(object.body.pipeThrough(new DecompressionStream("gzip"))).text();
  }

  /**
   * For the owner's second copy (src/copy.ts): the parts held and not set aside, by key, after
   * `after`: each key, its gzipped size, and the SHA-256 of its text as its version.
   */
  historyHeld(after: string, limit: number): { key: string; size: number; version: string }[] {
    return this.ctx.storage.sql
      .exec<{ key: string; size: number; version: string }>("SELECT key, gz AS size, hash AS version FROM history WHERE aside IS NULL AND key > ? ORDER BY key LIMIT ?", after, limit)
      .toArray();
  }

  /** This instance's size on disk and rows per table: its part of GET /v0/storage. */
  storage() {
    return storageOf(this.ctx.storage.sql);
  }

  /** The owner's private count (decision 203): this instance's rows, by day. */
  decodeCounts(): { counts: HeardCount[]; parts: { day: string; result: string; parts: number; gz: number }[] } {
    const sql = this.ctx.storage.sql;
    return {
      counts: sql.exec<HeardCount>("SELECT day, kind, src, app, band, batches, slots, decodes FROM heard_count ORDER BY day, kind, band, src, app").toArray(),
      parts: sql.exec<{ day: string; result: string; parts: number; gz: number }>("SELECT day, result, parts, gz FROM heard_parts ORDER BY day, result").toArray(),
    };
  }

  /**
   * Adds tallies to the day's rows. `app` is counted by its listed program name, as the program
   * totals are (programOf, src/outcomes.ts: a listed name, else "other" or "unknown"), so the rows
   * are bounded and keep no text a sender chose.
   */
  #count(now: number, kind: "live" | "history", tallies: Iterable<HeardTally>) {
    const day = new Date(now).toISOString().slice(0, 10);
    for (const t of tallies) {
      this.ctx.storage.sql.exec(
        "INSERT INTO heard_count (day, kind, src, app, band, batches, slots, decodes) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (day, kind, src, app, band) DO UPDATE SET batches = batches + excluded.batches, slots = slots + excluded.slots, decodes = decodes + excluded.decodes",
        day, kind, t.src, programOf(t.app, null).program, t.band, t.batches, t.slots, t.decodes,
      );
    }
  }

  #ownerOf(call: string): string | undefined {
    return this.ctx.storage.sql.exec<{ owner: string }>("SELECT owner FROM history_owner WHERE call = ?", call).toArray()[0]?.owner;
  }

  /** Sets the alarm for `at`, unless one is set sooner. */
  async #alarmBy(at: number) {
    const set = await this.ctx.storage.getAlarm();
    if (set === null || set > at) await this.ctx.storage.setAlarm(at);
  }

  /**
   * Deletes, bucket and table, the history set aside more than 30 days ago, and sets the alarm
   * for the next. A day being stored is left to the next alarm, a minute on; a failed delete is
   * tried again in an hour, so a bucket that is down is not asked every minute.
   */
  async #dropSetAside(now: number) {
    const sql = this.ctx.storage.sql;
    const cut = now - SET_ASIDE_KEPT_MS;
    sql.exec("DELETE FROM history_aside WHERE at < ?", cut);
    // The live records' transmission parts set aside (decision 215): rows only, no file.
    sql.exec("DELETE FROM live_aside WHERE back = 0 AND at < ?", cut);
    sql.exec("DELETE FROM live_removed WHERE at < ?", cut);
    const gone = sql
      .exec<{ key: string }>("SELECT key FROM history WHERE aside < ?", cut)
      .toArray()
      .map((r) => r.key)
      .filter((k) => !this.storing.has(splitOf(k).prefix));
    const prefixes = new Set(gone.map((k) => splitOf(k).prefix));
    for (const p of prefixes) this.storing.add(p);
    let soonest = now + MINUTE;
    try {
      for (let i = 0; i < gone.length; i += DELETE_AT_ONCE) {
        const keys = gone.slice(i, i + DELETE_AT_ONCE);
        await this.env.ARCHIVE.delete(keys);
        for (const k of keys) sql.exec("DELETE FROM history WHERE key = ? AND aside < ?", k, cut);
      }
    } catch (e) {
      console.error("heard history: deleting set-aside parts failed:", e instanceof Error ? e.message : String(e));
      soonest = now + HOUR;
    } finally {
      for (const p of prefixes) this.storing.delete(p);
    }
    const next = sql.exec<{ at: number | null }>("SELECT MIN(at) AS at FROM (SELECT MIN(aside) AS at FROM history WHERE aside IS NOT NULL UNION ALL SELECT MIN(at) FROM live_aside WHERE back = 0)").one().at;
    if (next !== null) await this.#alarmBy(Math.max(next + SET_ASIDE_KEPT_MS, soonest));
  }

  async #storeHistory(part: HistoryPart, call: string, from: string, now: number, today: string, prefix: string, of: number): Promise<HistoryAnswer> {
    const sql = this.ctx.storage.sql;
    const addr = sql.exec<{ n: number; gz: number }>("SELECT n, gz FROM history_addr WHERE marker = ? AND day = ?", from, today).toArray()[0] ?? { n: 0, gz: 0 };
    if (addr.n >= HISTORY_PARTS_A_DAY_AN_ADDRESS) return { status: 429, why: `limit: ${HISTORY_PARTS_A_DAY_AN_ADDRESS} history parts a day from one address`, retryAfter: toNextDay(now) };
    if (addr.gz + part.gz.length > HISTORY_BYTES_A_DAY_AN_ADDRESS) return { status: 429, why: "limit: 2 GB of history a day from one address", retryAfter: toNextDay(now) };
    sql.exec("DELETE FROM history_addr WHERE day < ?", today);
    sql.exec("INSERT INTO history_addr (marker, day, n, gz) VALUES (?, ?, 1, 0) ON CONFLICT (marker, day) DO UPDATE SET n = n + 1", from, today);
    // The callsign's history is its first key's: another key's part counts toward its own
    // address's day only, and touches nothing the callsign holds or may send.
    const owner = sql.exec<{ owner: string }>("SELECT owner FROM history_owner WHERE call = ?", call).toArray()[0]?.owner;
    if (owner !== undefined && owner !== part.owner) return { status: 409, why: HISTORY_NOT_OWNER_WHY };
    const count = sql.exec<{ n: number }>("SELECT n FROM history_count WHERE call = ? AND day = ?", call, today).toArray()[0]?.n ?? 0;
    if (count >= HISTORY_PARTS_A_DAY) return { status: 429, why: `limit: ${HISTORY_PARTS_A_DAY} history parts a day for one callsign`, retryAfter: toNextDay(now) };
    if (owner === undefined) sql.exec("INSERT INTO history_owner (call, owner) VALUES (?, ?)", call, part.owner);
    sql.exec("DELETE FROM history_count WHERE day < ?", today);
    sql.exec("INSERT INTO history_count (call, day, n) VALUES (?, ?, 1) ON CONFLICT (call, day) DO UPDATE SET n = n + 1", call, today);

    // The key names the owner, so what is held there is this owner's. Set aside by a removal,
    // it counts for nothing and is replaced (the same install sending again after a removal).
    const held = sql.exec<{ hash: string; raw: number; gz: number; aside: number | null; fmt: number }>("SELECT hash, raw, gz, aside, fmt FROM history WHERE key = ?", part.key).toArray()[0];
    const mine = held?.aside === null ? held : undefined;
    if (mine?.hash === part.hash) {
      if (mine.fmt >= part.fmt) return { status: 200, result: "have it" };
      // The same bytes in a higher format (a day with nothing transmitted reads the same in
      // both): held as that format, nothing written, and the day's other splits compared again.
      sql.exec("UPDATE history SET fmt = ?, tx = ? WHERE key = ?", part.fmt, part.tx, part.key);
      await this.#retireOtherSplits(call, prefix, of);
      await this.#pastDaysChanged(call, part, now);
      return { status: 200, result: "have it" };
    }
    if (mine && mine.fmt > part.fmt) return { status: 200, result: "newer held" };
    if (mine && mine.fmt === part.fmt && mine.raw >= part.raw) return { status: 200, result: "longer held" };
    // Everything held for the callsign and not set aside counts: only its owner's parts are.
    const total = sql.exec<{ n: number | null }>("SELECT SUM(gz) AS n FROM history WHERE call = ? AND aside IS NULL", call).one().n ?? 0;
    if (total - (mine?.gz ?? 0) + part.gz.length > HISTORY_MAX_BYTES_A_CALL) return { status: 403, why: "limit: 2 GB of history for one callsign, until it is looked at" };
    // The bytes are counted before the write, still with nothing awaited since the check, so
    // parts sent at once cannot pass the limit together; a failed write gives them back.
    sql.exec("UPDATE history_addr SET gz = gz + ? WHERE marker = ? AND day = ?", part.gz.length, from, today);
    try {
      await putOnceMore(() => this.env.ARCHIVE.put(part.key, part.gz, { customMetadata: { sha256: part.hash, owner: part.owner, at: String(now), from } }));
    } catch (e) {
      console.error("heard history: writing to the bucket failed:", e instanceof Error ? e.message : String(e));
      sql.exec("UPDATE history_addr SET gz = gz - ? WHERE marker = ? AND day = ?", part.gz.length, from, today);
      return { status: 503, why: "heard: the store could not be written; send again later" };
    }
    this.#countUpload("history", now, { objects: 1, bytes: part.gz.length });
    // A removal while the write was under way leaves this part with no owner, or another's: it
    // is set aside with the rest, from now, and changes nothing else.
    const aside = this.#ownerOf(call) === part.owner ? null : now;
    sql.exec(
      "INSERT INTO history (key, call, owner, hash, raw, gz, aside, fmt, tx) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET owner = excluded.owner, hash = excluded.hash, raw = excluded.raw, gz = excluded.gz, aside = excluded.aside, fmt = excluded.fmt, tx = excluded.tx",
      part.key, call, part.owner, part.hash, part.raw, part.gz.length, aside, part.fmt, part.tx,
    );
    this.#count(now, "history", part.tally ?? []);
    sql.exec(
      "INSERT INTO heard_parts (day, result, parts, gz) VALUES (?, ?, 1, ?) ON CONFLICT (day, result) DO UPDATE SET parts = parts + 1, gz = gz + excluded.gz",
      today, mine ? "replaced" : "stored", part.gz.length,
    );
    if (aside !== null) {
      await this.#alarmBy(now + SET_ASIDE_KEPT_MS);
      return { status: 200, result: "stored" };
    }
    await this.#retireOtherSplits(call, prefix, of);
    await this.#pastDaysChanged(call, part, now);
    return { status: 200, result: mine ? "replaced" : "stored" };
  }

  /** A part stored: its day and the days either side are worked out again once all is quiet. */
  async #pastDaysChanged(call: string, part: HistoryPart, now: number) {
    const { sent, day } = sentDayOf(part.key);
    const t = Date.parse(`${day}T00:00:00Z`);
    this.#markPastDays(call, sent, [t - DAY, t, t + DAY].map((x) => new Date(x).toISOString().slice(0, 10)), now);
    await this.#alarmBy(now + PAST_CALLS_QUIET_MS);
  }

  /**
   * The same day held split another way stays until the split of `of` parts has all its parts
   * and is in a higher format, or in the same format adds up to more bytes unzipped; then its
   * parts go. A split's format is its lowest part's. A lower format, a shorter upload, or one
   * stopped part way, never takes the place of what is held. Readers take the complete split in
   * the highest format, then with the most bytes, a split missing parts only when none is
   * complete (splitToRead, src/heard-history.ts). Only this owner's parts not set aside are
   * compared or deleted (the prefix names the owner): what a removal set aside stays until its
   * 30 days are up.
   */
  async #retireOtherSplits(call: string, prefix: string, of: number) {
    const sql = this.ctx.storage.sql;
    const splits = new Map<number, { keys: string[]; raw: number; fmt: number }>();
    for (const r of sql.exec<{ key: string; raw: number; fmt: number }>("SELECT key, raw, fmt FROM history WHERE call = ? AND aside IS NULL AND substr(key, 1, ?) = ?", call, prefix.length, prefix)) {
      const s = splitOf(r.key);
      if (s.prefix !== prefix) continue;
      const split = splits.get(s.of) ?? { keys: [], raw: 0, fmt: Infinity };
      split.keys.push(r.key);
      split.raw += r.raw;
      split.fmt = Math.min(split.fmt, r.fmt);
      splits.set(s.of, split);
    }
    const these = splits.get(of)!;
    const below = (split: { raw: number; fmt: number }) => split.fmt < these.fmt || (split.fmt === these.fmt && split.raw < these.raw);
    const stale = these.keys.length < of ? [] : [...splits].filter(([n, split]) => n !== of && below(split)).flatMap(([, split]) => split.keys);
    if (stale.length) {
      try {
        await this.env.ARCHIVE.delete(stale);
        for (const k of stale) sql.exec("DELETE FROM history WHERE key = ?", k);
      } catch (e) {
        console.error("heard history: deleting a day's earlier parts failed:", e instanceof Error ? e.message : String(e));
      }
    }
  }

  /** Adds to the day's counts of `kind` (upload_days). */
  #countUpload(kind: "live" | "history", now: number, add: { batches?: number; objects?: number; bytes?: number }) {
    this.ctx.storage.sql.exec(
      `INSERT INTO upload_days (day, kind, batches, objects, bytes) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (day, kind) DO UPDATE SET batches = batches + excluded.batches, objects = objects + excluded.objects, bytes = bytes + excluded.bytes`,
      new Date(now).toISOString().slice(0, 10), kind, add.batches ?? 0, add.objects ?? 0, add.bytes ?? 0,
    );
  }

  /** The owner's counts of `kind` by UTC day, oldest first (GET /v0/counts). */
  async uploadCounts(kind: "live" | "history"): Promise<{ day: string; batches?: number; objects: number; bytes: number }[]> {
    return this.ctx.storage.sql
      .exec<{ day: string; batches: number; objects: number; bytes: number }>("SELECT day, batches, objects, bytes FROM upload_days WHERE kind = ? ORDER BY day", kind)
      .toArray()
      .map((r) => (kind === "live" ? { day: r.day, batches: r.batches, objects: r.objects, bytes: r.bytes } : { day: r.day, objects: r.objects, bytes: r.bytes }));
  }

  /**
   * Once a minute: everything held goes to the bucket as one gzipped object, then is deleted
   * here. First, switched on or off, the history set aside more than 30 days ago is deleted;
   * last, switched on or off, live files are stripped or restored after a removal or its undo.
   */
  async alarm(): Promise<void> {
    await this.#dropSetAside(Date.now());
    if (isOn(this.env)) {
      await this.#workOutPastDay(Date.now());
      // Once a minute, whatever else wakes the alarm (live work, every second): the held rows
      // are written once the minute after the oldest has begun.
      const oldest = this.ctx.storage.sql.exec<{ at: number | null }>("SELECT MIN(at) AS at FROM pending").one().at;
      if (oldest !== null && Date.now() < nextMinute(oldest)) await this.#alarmBy(nextMinute(oldest));
      else await this.#writeLive();
    }
    await this.#liveWork(Date.now());
  }

  async #writeLive() {
    const sql = this.ctx.storage.sql;
    const rows: { id: number; at: number; lines: string; tx: string | null }[] = [];
    let size = 0;
    let full = false;
    for (const r of sql.exec<{ id: number; at: number; lines: string; tx: string | null }>("SELECT id, at, lines, tx FROM pending ORDER BY id")) {
      if (rows.length && size + r.lines.length > OBJECT_MAX_CHARS) {
        full = true;
        break;
      }
      rows.push(r);
      size += r.lines.length;
    }
    const now = Date.now();
    this.#prune(now);
    if (!rows.length) return;
    const first = rows[0]!;
    const last = rows.at(-1)!;
    // Named by the first row, so if the write lands but this object stops before the rows
    // are deleted, the next write of them replaces this one rather than adding a copy.
    const key = `${LIVE_PREFIX}${new Date(first.at).toISOString().slice(0, 10)}/${first.at}-${first.id}.gz`;
    this.#liveFrom(key);
    let bytes = 0;
    try {
      const body = await gzip(`${rows.map((r) => r.lines).join("\n")}\n`);
      await putOnceMore(() => this.env.ARCHIVE.put(key, body));
      bytes = body.length;
    } catch (e) {
      console.error("heard: writing to the bucket failed:", e instanceof Error ? e.message : String(e));
      await this.ctx.storage.setAlarm(nextMinute(now));
      return;
    }
    this.#countUpload("live", now, { objects: 1, bytes });
    sql.exec("DELETE FROM pending WHERE id <= ?", last.id);
    this.held -= size;
    // Which callsigns' lines the file holds, and whose transmission parts (decision 215).
    this.#indexCalls(key, rows.map((r) => r.lines).join("\n"));
    for (const r of rows) {
      const calls = r.tx === null ? sentIn(r.lines.split("\n")) : new Map((JSON.parse(r.tx) as string[]).map((c) => [c, r.at]));
      for (const [c, at] of calls) sql.exec("INSERT INTO live_tx (call, key, at) VALUES (?, ?, ?) ON CONFLICT (call, key) DO UPDATE SET at = MIN(at, excluded.at)", c, key, at);
    }
    if (full || sql.exec("SELECT 1 FROM pending LIMIT 1").toArray().length) await this.ctx.storage.setAlarm(full ? now + 1000 : nextMinute(now));
  }

  /** Marks `key` as where the live indexes start, if nothing is marked yet: files up to it are caught up. */
  #liveFrom(key: string) {
    for (const n of [TX_INDEX, CALLS_INDEX]) this.ctx.storage.sql.exec("INSERT INTO live_state (k, v) VALUES (?, ?) ON CONFLICT (k) DO NOTHING", n.until, key);
  }

  /**
   * Starts the one-time catch-ups from `now` and wakes the alarm to do them. The mark sorts after
   * every live file already written (a file is named by its first row's arrival, so before now)
   * and before any file written from rows taken from now on; a file written later from rows taken
   * before now sorts before it, and is indexed as it is written as well as by the catch-up, which
   * changes nothing the second time.
   */
  async #startLive(now: number) {
    this.#liveFrom(`${LIVE_PREFIX}${new Date(now).toISOString().slice(0, 10)}/${now}`);
    await this.#alarmBy(now);
  }

  /**
   * The readers that say whether the catch-ups are through start them if nothing has yet (no
   * file written and no removal since the indexes were added), so they never wait for an upload.
   * Switched on or off: indexing the files already stored, as the alarm's live work does.
   */
  async #startCatchUp() {
    if (this.#liveState(TX_INDEX.until) === undefined || this.#liveState(CALLS_INDEX.until) === undefined) await this.#startLive(Date.now());
  }

  /** Whether the catch-up named by `n` is through (or has nothing to do). */
  #caught(n: typeof TX_INDEX): boolean {
    return this.#liveState(n.until) === undefined || this.#liveState(n.caught) !== undefined;
  }

  /** Records which base callsigns have lines in the live file `key` (live_calls). */
  #indexCalls(key: string, text: string | null) {
    const calls = new Set<string>();
    for (const line of text?.split("\n") ?? []) {
      const call = line ? (JSON.parse(line) as Partial<LiveLine>).call : undefined;
      if (typeof call === "string") calls.add(base(call));
    }
    if (!calls.size) return;
    const sql = this.ctx.storage.sql;
    sql.exec("INSERT OR IGNORE INTO live_files (key) VALUES (?)", key);
    const file = sql.exec<{ id: number }>("SELECT id FROM live_files WHERE key = ?", key).one().id;
    for (const c of calls) sql.exec("INSERT OR IGNORE INTO live_calls (call, file) VALUES (?, ?)", c, file);
  }

  #liveState(k: string): string | undefined {
    return this.ctx.storage.sql.exec<{ v: string }>("SELECT v FROM live_state WHERE k = ?", k).toArray()[0]?.v;
  }

  /**
   * The live files' share of the alarm (decision 215), at most LIVE_FILES_AN_ALARM files or
   * LIVE_CHARS_AN_ALARM characters read: first, once, the files written before each index was
   * kept are indexed (live_tx, live_calls); then each file holding parts of a removed callsign's lines from before
   * its removal, or parts to come back after an undo, is read, changed and written again under
   * its name. Only lines changed are written anew, so every other line keeps its bytes. A
   * removal or undo can come while a file is read or written: the state is read again after,
   * so parts of an undone removal come back on the next file, and lines put back under a new
   * removal are stripped again. Sets the alarm a second on while anything is left.
   */
  async #liveWork(now: number) {
    const sql = this.ctx.storage.sql;
    let files = 0;
    let chars = 0;
    const more = () => files < LIVE_FILES_AN_ALARM && chars < LIVE_CHARS_AN_ALARM;
    const read = async (key: string) => {
      const text = await this.#readPart(key);
      files++;
      chars += text?.length ?? 0;
      return text;
    };
    const set = (k: string, v: string) => sql.exec("INSERT INTO live_state (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, v);
    const nextFile = () =>
      sql
        .exec<{ key: string }>("SELECT key FROM (SELECT key FROM live_aside WHERE back = 1 UNION ALL SELECT x.key FROM live_tx x JOIN live_removed r ON r.call = x.call WHERE x.at <= r.at) WHERE key NOT IN (SELECT key FROM live_bad) LIMIT 1")
        .toArray()[0]?.key;
    const index = (key: string, text: string | null) => {
      for (const [c, at] of sentIn(text?.split("\n") ?? [])) sql.exec("INSERT INTO live_tx (call, key, at) VALUES (?, ?, ?) ON CONFLICT (call, key) DO UPDATE SET at = MIN(at, excluded.at)", c, key, at);
    };
    const indexCalls = (key: string, text: string | null) => this.#indexCalls(key, text);
    // One file that cannot be read or written holds up nothing else: it is set aside by its key
    // (no callsign in the log) and indexed again an hour on.
    const bad = (key: string, e: unknown) => {
      console.error(`heard: live file ${key} could not be read or written (${e instanceof Error ? e.name : "error"}); tried again in an hour`);
      sql.exec("INSERT INTO live_bad (key, tries, retry) VALUES (?, 1, ?) ON CONFLICT (key) DO UPDATE SET tries = tries + 1, retry = excluded.retry", key, Date.now() + HOUR);
    };
    // The one-time catch-ups of the two live indexes (TX_INDEX, CALLS_INDEX), in one pass: each
    // indexes the files up to its `until`, from its `cursor` on, and a file both still need is
    // read once for both.
    const indexers = new Map([[TX_INDEX, index], [CALLS_INDEX, indexCalls]]);
    const catchUp = async () => {
      for (let open = [...indexers.keys()].filter((n) => !this.#caught(n)); open.length && more(); open = open.filter((n) => !this.#caught(n))) {
        const from = open.map((n) => this.#liveState(n.cursor) ?? "").reduce((a, b) => (b < a ? b : a));
        const page = await this.env.ARCHIVE.list({ prefix: LIVE_PREFIX, startAfter: from || undefined, limit: LIVE_FILES_AN_ALARM - files });
        let stopped = false;
        for (const o of page.objects) {
          for (const n of open) if (o.key > this.#liveState(n.until)!) set(n.caught, "1");
          const need = open.filter((n) => !this.#caught(n) && o.key > (this.#liveState(n.cursor) ?? ""));
          if (!need.length) continue;
          if (!more()) {
            stopped = true;
            break;
          }
          try {
            const text = await read(o.key);
            for (const n of need) indexers.get(n)!(o.key, text);
          } catch (e) {
            bad(o.key, e);
          }
          for (const n of need) set(n.cursor, o.key);
        }
        if (!page.truncated && !stopped) for (const n of open) set(n.caught, "1");
        if (!page.objects.length) break;
      }
    };
    try {
      await catchUp();
      for (const { key } of sql.exec<{ key: string }>("SELECT key FROM live_bad WHERE retry <= ? ORDER BY retry", Date.now()).toArray()) {
        if (!more()) break;
        try {
          const text = await read(key);
          index(key, text);
          indexCalls(key, text);
          sql.exec("DELETE FROM live_bad WHERE key = ?", key);
        } catch (e) {
          bad(key, e);
        }
      }
      for (let key = nextFile(); key !== undefined && more(); key = nextFile()) {
        try {
          await this.#stripOrRestore(key, await read(key));
        } catch (e) {
          bad(key, e);
        }
      }
    } catch (e) {
      console.error("heard: listing live files failed:", e instanceof Error ? e.name : "error");
      await this.#alarmBy(now + MINUTE);
      return;
    }
    if (!this.#caught(TX_INDEX) || !this.#caught(CALLS_INDEX) || nextFile() !== undefined) await this.#alarmBy(Date.now() + 1000);
    // And when a file set aside is tried again, and the oldest parts set aside are deleted.
    const retry = sql.exec<{ at: number | null }>("SELECT MIN(retry) AS at FROM live_bad").one().at;
    if (retry !== null) await this.#alarmBy(retry);
    const oldest = sql.exec<{ at: number | null }>("SELECT MIN(at) AS at FROM live_aside WHERE back = 0").one().at;
    if (oldest !== null) await this.#alarmBy(oldest + SET_ASIDE_KEPT_MS);
  }

  /** One live file (`text`, null when gone): parts put back after an undo, parts of removed callsigns stripped. */
  async #stripOrRestore(key: string, text: string | null) {
    const sql = this.ctx.storage.sql;
    if (text === null) {
      console.error("heard: a live file to strip or restore is not in the bucket");
      sql.exec("DELETE FROM live_tx WHERE key = ?", key);
      sql.exec("DELETE FROM live_aside WHERE key = ? AND back = 1", key);
      return;
    }
    const lines = text.split("\n");
    const removed = new Map(sql.exec<{ call: string; at: number }>("SELECT call, at FROM live_removed").toArray().map((r) => [r.call, r.at]));
    const back = sql.exec<{ id: number; call: string; line: number; parts: string }>("SELECT id, call, line, parts FROM live_aside WHERE key = ? AND back = 1", key).toArray();
    let changed = false;
    for (const r of back) {
      const o = lines[r.line] ? (JSON.parse(lines[r.line]!) as LiveLine) : undefined;
      if (o === undefined || base(o.call) !== r.call) continue;
      for (const [j, parts] of JSON.parse(r.parts) as [number, Partial<HeardSlot>][]) {
        const slot = o.slots[j];
        if (slot?.tx && !hasParts(slot)) o.slots[j] = { ...slot, ...parts };
      }
      lines[r.line] = JSON.stringify(o);
      changed = true;
    }
    const aside: { call: string; line: number; parts: string; at: number }[] = [];
    lines.forEach((line, i) => {
      if (!line) return;
      const o = JSON.parse(line) as LiveLine;
      const at = removed.get(base(o.call));
      if (at === undefined || o.at > at || !o.slots.some(hasParts)) return;
      const parts: [number, Partial<HeardSlot>][] = [];
      o.slots = o.slots.map((slot, j) => {
        if (!hasParts(slot)) return slot;
        parts.push([j, Object.fromEntries(SENT.filter((k) => k in slot).map((k) => [k, slot[k]]))]);
        return Object.fromEntries(Object.entries(slot).filter(([k]) => !(SENT as readonly string[]).includes(k))) as HeardSlot;
      });
      lines[i] = JSON.stringify(o);
      aside.push({ call: base(o.call), line: i, parts: JSON.stringify(parts), at });
      changed = true;
    });
    if (changed) {
      const body = await gzip(lines.join("\n"));
      await putOnceMore(() => this.env.ARCHIVE.put(key, body));
    }
    // After the write, as things now stand: parts of a removal undone meanwhile come back on
    // the next file; the index is the file's own.
    const still = new Map(sql.exec<{ call: string; at: number }>("SELECT call, at FROM live_removed").toArray().map((r) => [r.call, r.at]));
    for (const r of back) sql.exec("DELETE FROM live_aside WHERE id = ?", r.id);
    for (const a of aside) sql.exec("INSERT INTO live_aside (call, key, line, parts, at, back) VALUES (?, ?, ?, ?, ?, ?)", a.call, key, a.line, a.parts, a.at, still.get(a.call) === a.at ? 0 : 1);
    sql.exec("DELETE FROM live_tx WHERE key = ?", key);
    for (const [c, at] of sentIn(lines)) sql.exec("INSERT INTO live_tx (call, key, at) VALUES (?, ?, ?)", c, key, at);
  }

  /** Notes the stations shaped as locators that `batch`'s receiver decoded sending (#senders). */
  #noteSenders(batch: HeardBatch) {
    for (const s of batch.slots) {
      for (const d of s.dec ?? []) {
        const from = decodedSender(d.msg);
        if (from === undefined || !locator(from)) continue;
        const me = base(batch.call);
        const heard = this.#senders.get(me) ?? this.#senders.set(me, new Map()).get(me)!;
        heard.set(from, Math.max(heard.get(from) ?? -Infinity, s.t));
      }
    }
  }

  // Private to the object (#), so Durable Object RPC cannot call them.
  #prune(now: number) {
    for (const [me, heard] of this.#senders) {
      for (const [from, t] of heard) if (t + WORKED_HEARD_S < now / 1000) heard.delete(from);
      if (!heard.size) this.#senders.delete(me);
    }
    for (const [k, at] of this.repeats) if (at <= now - REPEATS_KEPT_MS) this.repeats.delete(k);
    for (const [who, recent] of this.bands) {
      for (const [band, at] of recent) if (at <= now - BANDS_WINDOW_MS) recent.delete(band);
      if (!recent.size) this.bands.delete(who);
    }
  }

  #todaysSalt(now: number): string {
    const day = Math.floor(now / DAY);
    if (this.salt?.day === day) return this.salt.salt;
    const sql = this.ctx.storage.sql;
    let salt = sql.exec<{ salt: string }>("SELECT salt FROM salts WHERE day = ?", day).toArray()[0]?.salt;
    if (!salt) {
      sql.exec("DELETE FROM salts WHERE day < ?", day);
      salt = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
      sql.exec("INSERT INTO salts (day, salt) VALUES (?, ?)", day, salt);
    }
    this.salt = { day, salt };
    return salt;
  }
}

const nextMinute = (now: number) => (Math.floor(now / MINUTE) + 1) * MINUTE;

/** A day's past calls, why it gives none, or null when it has no complete copy in format 2. */
type PastDay = { calls: Record<string, unknown>[] } | { why: NotWorkedOut } | null;

/** The callsign as sent and the day (YYYY-MM-DD) of a stored history key (src/heard-history.ts). */
function sentDayOf(key: string): { sent: string; day: string } {
  const [, , , sent, , name] = key.split("/");
  return { sent: sent!.replaceAll("_", "/"), day: name!.slice(0, 10) };
}

/** A stored live line: the batch as checked, with when it came. */
type LiveLine = HeardBatch & { at: number };

/** Whether a slot carries what was sent (decision 202). */
const hasParts = (slot: HeardSlot) => SENT.some((k) => k in slot);

/** The base callsigns with transmission parts in these live lines, each with its earliest line's arrival. */
function sentIn(lines: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of lines) {
    if (!line) continue;
    const o = JSON.parse(line) as LiveLine;
    if (!o.slots?.some(hasParts)) continue;
    const c = base(o.call);
    out.set(c, Math.min(out.get(c) ?? Infinity, o.at));
  }
  return out;
}

/** One slot as one receiver sent it: the same key only when every field is the same. */
async function slotKey(batch: HeardBatch, slot: HeardSlot): Promise<string> {
  const text = `${batch.call}\n${batch.band}\n${batch.mode}\n${batch.dial}\n${JSON.stringify(slot)}`;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...hash.subarray(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function gzip(text: string): Promise<Uint8Array> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
