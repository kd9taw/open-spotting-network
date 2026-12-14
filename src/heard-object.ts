// The Heard object and POST /v0/heard (decisions 160 and 167). Batches are
// checked, limited, held in this object's storage before the reply, so nothing acknowledged
// is lost to a restart, and written once a minute as one gzipped object of JSON lines in the
// osn-capture bucket. Nothing here is read back: no live product uses these records, and
// every line is marked unconfirmed (only a later, offline check against the feed confirms a
// receiver).
//
// The off switch is HEARD_ON. Anything but exactly "on", including unset, is off: the route
// answers 503 without reaching the object, and the object takes nothing and writes nothing.
// What it had already acknowledged stays held until it is on again. It is a secret, not a
// var in wrangler.jsonc, so no deploy changes it: `npx wrangler secret put HEARD_ON` (type
// on) turns it on and `npx wrangler secret delete HEARD_ON` turns it off, each a Cloudflare
// change the owner makes or approves.

import { DurableObject } from "cloudflare:workers";
import { base } from "./gate0";
import { HEARD_BANDS_AT_ONCE, HEARD_CALL_PER_HOUR, HEARD_IP_PER_HOUR, HEARD_MAX_BATCHES, HEARD_OFF_WHY, checkHeard, type HeardBatch, type HeardSlot } from "./heard";
import { HISTORY_BYTES_A_DAY_AN_ADDRESS, HISTORY_MAX_BYTES_A_CALL, HISTORY_NOT_OWNER_WHY, HISTORY_PARTS_A_DAY, HISTORY_PARTS_A_DAY_AN_ADDRESS, checkHistoryPart, splitOf, toNextDay, type HistoryAnswer, type HistoryPart } from "./heard-history";
import { MAX_BODY_BYTES, markerFor, readCapped } from "./intake";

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

/** A removal on request (src/index.ts): `call`'s decode history no longer belongs to any install key. */
export async function clearHistoryOwnerOf(env: Env, call: string): Promise<void> {
  await env.HEARD.getByName("history").clearHistoryOwner(call);
}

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

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    // Batches taken and not yet in the bucket: one row a request, deleted once written.
    sql.exec("CREATE TABLE IF NOT EXISTS pending (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, lines TEXT NOT NULL, keys TEXT NOT NULL)");
    // A random salt a day for the address marker, deleted the next day.
    sql.exec("CREATE TABLE IF NOT EXISTS salts (day INTEGER PRIMARY KEY, salt TEXT NOT NULL)");
    // The history upload (src/heard-history.ts): every part held, and parts a day by base callsign.
    sql.exec("CREATE TABLE IF NOT EXISTS history (key TEXT PRIMARY KEY, call TEXT NOT NULL, owner TEXT NOT NULL, hash TEXT NOT NULL, raw INTEGER NOT NULL, gz INTEGER NOT NULL)");
    sql.exec("CREATE INDEX IF NOT EXISTS history_call ON history (call)");
    // Whose each base callsign's history is: the SHA-256 of the first install key that sent a
    // part for it (never the key). Cleared by a removal on request (clearHistoryOwner).
    sql.exec("CREATE TABLE IF NOT EXISTS history_owner (call TEXT PRIMARY KEY, owner TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS history_count (call TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (call, day))");
    // The same by the day's marker of the address (never the address), with bytes stored from it.
    sql.exec("CREATE TABLE IF NOT EXISTS history_addr (marker TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, gz INTEGER NOT NULL, PRIMARY KEY (marker, day))");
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
    const checked = batches.map((b) => checkHeard(b, Math.floor(now / 1000)));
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
      if (fresh.length) lines.push(JSON.stringify({ at: now, from, confirmed: false, ...batch, slots: fresh }));
    });

    if (lines.length) {
      const text = lines.join("\n");
      this.ctx.storage.sql.exec("INSERT INTO pending (at, lines, keys) VALUES (?, ?, ?)", now, text, JSON.stringify(taken));
      this.held += text.length;
      if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(nextMinute(now));
    }
    return out;
  }

  /**
   * One part of the history upload, checked by the route: the limits, "have it" for the same
   * part, a longer version replacing a shorter, then the write. It says only what became of it.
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
   * A removal on request (decision 75): `call`'s history no longer belongs to any key, and
   * its parts counted today are forgotten, so the next key to send owns it. What is held
   * stays until that key's parts replace it.
   */
  async clearHistoryOwner(call: string): Promise<void> {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM history_owner WHERE call = ?", base(call));
    sql.exec("DELETE FROM history_count WHERE call = ?", base(call));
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

    // A part held under an earlier owner (before a removal) is replaced whatever its length.
    const held = sql.exec<{ hash: string; raw: number; gz: number; owner: string }>("SELECT hash, raw, gz, owner FROM history WHERE key = ?", part.key).toArray()[0];
    const mine = held?.owner === part.owner ? held : undefined;
    if (mine?.hash === part.hash) return { status: 200, result: "have it" };
    if (mine && mine.raw >= part.raw) return { status: 200, result: "longer held" };
    const total = sql.exec<{ n: number | null }>("SELECT SUM(gz) AS n FROM history WHERE call = ? AND owner = ?", call, part.owner).one().n ?? 0;
    if (total - (mine?.gz ?? 0) + part.gz.length > HISTORY_MAX_BYTES_A_CALL) return { status: 403, why: "limit: 2 GB of history for one callsign, until it is looked at" };
    // The bytes are counted before the write, still with nothing awaited since the check, so
    // parts sent at once cannot pass the limit together; a failed write gives them back.
    sql.exec("UPDATE history_addr SET gz = gz + ? WHERE marker = ? AND day = ?", part.gz.length, from, today);
    try {
      await this.env.ARCHIVE.put(part.key, part.gz, { customMetadata: { sha256: part.hash, at: String(now), from } });
    } catch (e) {
      console.error("heard history: writing to the bucket failed:", e instanceof Error ? e.message : String(e));
      sql.exec("UPDATE history_addr SET gz = gz - ? WHERE marker = ? AND day = ?", part.gz.length, from, today);
      return { status: 503, why: "heard: the store could not be written; send again later" };
    }
    sql.exec(
      "INSERT INTO history (key, call, owner, hash, raw, gz) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET owner = excluded.owner, hash = excluded.hash, raw = excluded.raw, gz = excluded.gz",
      part.key, call, part.owner, part.hash, part.raw, part.gz.length,
    );
    // The same day held split another way stays until this split has all its parts and they
    // add up to more bytes unzipped; then its parts go. A shorter upload, or one stopped part
    // way, never takes the place of a longer one. Readers take the complete split with the most
    // bytes, a split missing parts only when none is complete (splitToRead, src/heard-history.ts).
    // Sizes are compared within this owner's parts; parts of another split held under an
    // earlier owner go once this split is complete, whatever their size.
    const splits = new Map<number, { keys: string[]; raw: number }>();
    const earlier: string[] = [];
    for (const r of sql.exec<{ key: string; raw: number; owner: string }>("SELECT key, raw, owner FROM history WHERE call = ? AND substr(key, 1, ?) = ?", call, prefix.length, prefix)) {
      const s = splitOf(r.key);
      if (s.prefix !== prefix) continue;
      if (r.owner !== part.owner) {
        if (s.of !== of) earlier.push(r.key);
        continue;
      }
      const split = splits.get(s.of) ?? { keys: [], raw: 0 };
      split.keys.push(r.key);
      split.raw += r.raw;
      splits.set(s.of, split);
    }
    const these = splits.get(of)!;
    const stale = these.keys.length < of ? [] : [...earlier, ...[...splits].filter(([n, split]) => n !== of && split.raw < these.raw).flatMap(([, split]) => split.keys)];
    if (stale.length) {
      try {
        await this.env.ARCHIVE.delete(stale);
        for (const k of stale) sql.exec("DELETE FROM history WHERE key = ?", k);
      } catch (e) {
        console.error("heard history: deleting a day's earlier parts failed:", e instanceof Error ? e.message : String(e));
      }
    }
    return { status: 200, result: held ? "replaced" : "stored" };
  }

  /** Once a minute: everything held goes to the bucket as one gzipped object, then is deleted here. */
  async alarm(): Promise<void> {
    if (!isOn(this.env)) return;
    const sql = this.ctx.storage.sql;
    const rows: { id: number; at: number; lines: string }[] = [];
    let size = 0;
    let full = false;
    for (const r of sql.exec<{ id: number; at: number; lines: string }>("SELECT id, at, lines FROM pending ORDER BY id")) {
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
    const key = `heard/v1/live/${new Date(first.at).toISOString().slice(0, 10)}/${first.at}-${first.id}.gz`;
    try {
      await this.env.ARCHIVE.put(key, await gzip(`${rows.map((r) => r.lines).join("\n")}\n`));
    } catch (e) {
      console.error("heard: writing to the bucket failed:", e instanceof Error ? e.message : String(e));
      await this.ctx.storage.setAlarm(nextMinute(now));
      return;
    }
    sql.exec("DELETE FROM pending WHERE id <= ?", last.id);
    this.held -= size;
    if (full || sql.exec("SELECT 1 FROM pending LIMIT 1").toArray().length) await this.ctx.storage.setAlarm(full ? now + 1000 : nextMinute(now));
  }

  // Private to the object (#), so Durable Object RPC cannot call them.
  #prune(now: number) {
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
