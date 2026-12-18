// The history upload, POST /v0/heard/history (decisions 165 and 167 e). The OSN Companion
// sends it only when the operator presses its button: what WSJT-X or JTDX kept in ALL.TXT,
// converted on the operator's computer into heard batches marked hist: true. The raw file
// never leaves that computer.
//
// The body is one gzipped part: JSON lines, each a heard batch, all under one callsign and
// on one UTC day. `?part=k&of=n` numbers the parts of a day too large for one (both 1 when
// left out). Every line is checked as the live record is (src/heard.ts), but not held to
// seven days, and stored rebuilt from its known fields, gzipped, at
// heard/v1/history/<callsign>/<owner>/<day>.gz (<day>.<k>of<n>.gz for a split day), a slash in
// the callsign written as "_", <owner> the SHA-256 of the sending install's key (below), which
// each object also carries in its metadata. The same part again is answered "have it"; a longer version of a
// part replaces it, and a shorter one is not taken. A day stored split into a different number
// of parts than before keeps its earlier parts until the new split has all its parts and they add
// up to more bytes unzipped; then they are deleted. One request at a time stores a callsign's
// day: another for the same day meanwhile is answered 503, to be sent again. While a day is held split more than one way, a reader takes
// the complete split (all its parts held) with the most bytes unzipped, on a tie the one in fewer
// parts; a split missing parts is read only when no split is complete, and then the one with the
// most bytes (splitToRead). No other split is read as that day, and only the callsign's current
// owner's parts that are not set aside are read (the Heard object's historyToRead), so the parts
// of two keys never mix into one split.
//
// `?fmt=` is the part's format (decision 212), 1 when left out: 1 as the OSN Companion 0.4.0
// sends, 2 once its transmitting slots carry what was sent. A higher format replaces a lower
// one for the same part, whatever the lengths, and a lower one never replaces a higher
// ("newer held"); between parts of one format the longer is kept, as above. The same bytes
// sent again in a higher format are "have it" and held as that format. A split counts as its
// lowest part's format: a complete split in a higher format retires the day's other splits in
// a lower one, and a reader takes, among complete splits, the highest format first, then the
// most bytes. The transmitting slots of each part are counted as it is stored.
//
// Every part carries the sending install's key, the osn-install-key header: random, made by
// the install on its first run, the same on every part it sends. The server keeps only its
// SHA-256. A callsign's history belongs to the first key that sends a part for it: a part
// under another key is answered 409 and never replaces, deletes or counts against what that
// callsign holds; it counts only toward its own address's day. A removal on request
// (/v0/removal, decision 75) sets the callsign's history aside with its other records: every
// part held, whichever key sent it, is never read again and is deleted 30 days later, and the
// callsign has no owner, so the next key to send owns it, its parts stored beside the earlier
// key's, never over them. An undo within the 30 days brings back the parts and the owner the
// latest removal set aside; parts sent meanwhile by another key are set aside in their turn,
// from the undo. The past calls worked out from a callsign's history (src/past-calls.ts) are
// deleted at once by a removal and worked out again after an undo.
//
// Checked here, with no platform in reach (test/core-portable.test.ts); the route, the limits
// and the write are the Heard object's (src/heard-object.ts), in an instance of its own
// ("history") so it never shares memory with live batches, behind the same off switch.

import { HEARD_OFF_WHY, addTally, checkHeard, type HeardTally } from "./heard";

/** At most this much gzipped in one part. */
export const HISTORY_MAX_PART_BYTES = 4 * 1024 * 1024;
/** At most this much once unzipped: a part past it is refused before all of it is unzipped. */
export const HISTORY_MAX_RAW_BYTES = 16 * 1024 * 1024;
/** Parts a UTC day for one callsign, counted whatever became of them. */
export const HISTORY_PARTS_A_DAY = 2000;
/** Held in all for one callsign, gzipped, until the owner looks at it. */
export const HISTORY_MAX_BYTES_A_CALL = 2 * 1024 ** 3;
/**
 * Parts a UTC day from one internet address, whatever the callsigns, and bytes stored from it,
 * gzipped. Counted by the day's salted marker of the address (src/intake.ts markerFor), never
 * the address: the marker changes each day, so the bytes are counted a day, not in all.
 */
export const HISTORY_PARTS_A_DAY_AN_ADDRESS = 2000;
export const HISTORY_BYTES_A_DAY_AN_ADDRESS = 2 * 1024 ** 3;
/** The newest history format the server takes (decision 212); ?fmt= is 1 to this. */
export const HISTORY_FORMAT_NEWEST = 2;
/** The most parts one day may be split into. */
export const HISTORY_MAX_PARTS_OF_A_DAY = 64;

const DAY_MS = 86_400_000;

/** The header that carries the install key. */
export const INSTALL_KEY_HEADER = "osn-install-key";
const INSTALL_KEY = /^[A-Za-z0-9_-]{32,128}$/;
/**
 * The why of a part under a key other than the callsign's owner (409), in the owner's wording
 * of 2026-12-14. At most 160 characters, so the Companion shows it whole.
 */
export const HISTORY_NOT_OWNER_WHY = "heard: this callsign's history belongs to the install that sent it first; if that was not you, ask for it to be removed at openspotting.org/your-data";

export interface HistoryPart {
  /** The callsign as sent. Limits count by its base. */
  call: string;
  /** SHA-256 of the sending install's key, hex. The key itself is never kept. */
  owner: string;
  key: string;
  /** SHA-256 of the stored text. */
  hash: string;
  /** The stored text's length in bytes, unzipped. */
  raw: number;
  gz: Uint8Array;
  /** The part's format: 1 to HISTORY_FORMAT_NEWEST, 1 when the request leaves it out. */
  fmt: number;
  /** The slots with tx: true in the part, over all its lines. */
  tx: number;
  ip?: string;
  /** Its lines counted for the owner's private count (decision 203), added once the part is stored. */
  tally?: HeardTally[];
}
export interface HistoryAnswer {
  status: 200 | 403 | 409 | 429 | 503;
  result?: "stored" | "replaced" | "have it" | "longer held" | "newer held";
  why?: string;
  retryAfter?: number;
}

/**
 * The request as one part to store, or why it is refused. `nowS` is the server's clock.
 * Every line is rebuilt from its known fields, as the live record is.
 */
export async function checkHistoryPart(request: Request, nowS: number): Promise<{ ok: true; part: HistoryPart; day: string } | { ok: false; status: 400 | 413; why: string }> {
  const url = new URL(request.url);
  const number = (name: string) => (url.searchParams.has(name) ? Number(url.searchParams.get(name)) : 1);
  const install = request.headers.get(INSTALL_KEY_HEADER) ?? "";
  if (!INSTALL_KEY.test(install)) return { ok: false, status: 400, why: `${INSTALL_KEY_HEADER}: a header of 32 to 128 letters, digits, - or _, the same on every part from one install` };
  const [part, of] = [number("part"), number("of")];
  if (!Number.isInteger(part) || !Number.isInteger(of) || part < 1 || part > of || of > HISTORY_MAX_PARTS_OF_A_DAY) {
    return { ok: false, status: 400, why: `part and of: whole numbers, 1 <= part <= of <= ${HISTORY_MAX_PARTS_OF_A_DAY}` };
  }
  const fmt = number("fmt");
  if (!Number.isInteger(fmt) || fmt < 1 || fmt > HISTORY_FORMAT_NEWEST) return { ok: false, status: 400, why: "fmt: 1 or 2, the history format (1 when left out)" };
  const body = await readBytes(request, HISTORY_MAX_PART_BYTES);
  if (!body) return { ok: false, status: 413, why: `body over ${HISTORY_MAX_PART_BYTES} bytes` };
  const text = await gunzip(body, HISTORY_MAX_RAW_BYTES);
  if (text === "not gzip") return { ok: false, status: 400, why: "body is not gzip" };
  if (text === "too long") return { ok: false, status: 413, why: `body over ${HISTORY_MAX_RAW_BYTES} bytes unzipped` };

  const lines = text.split("\n").filter((l) => l !== "");
  if (!lines.length) return { ok: false, status: 400, why: "a part holds at least one line" };
  const kept: string[] = [];
  const tally = new Map<string, HeardTally>();
  let call: string | undefined;
  let day: number | undefined;
  let tx = 0;
  for (const [i, line] of lines.entries()) {
    const refuse = (why: string) => ({ ok: false as const, status: 400 as const, why: `line ${i + 1}: ${why}` });
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      return refuse("not JSON");
    }
    const got = checkHeard(json, nowS, true);
    if (!got.ok) return refuse(got.why);
    const batch = got.record;
    call ??= batch.call;
    if (batch.call !== call) return refuse("call: every line of a part has the same callsign");
    for (const [j, s] of batch.slots.entries()) {
      day ??= Math.floor(s.t / 86_400);
      if (Math.floor(s.t / 86_400) !== day) return refuse(`slots[${j}].t: every slot of a part is on one UTC day`);
    }
    tx += batch.slots.filter((s) => s.tx).length;
    kept.push(JSON.stringify(batch));
    addTally(tally, batch, batch.slots);
  }
  const bytes = new TextEncoder().encode(`${kept.join("\n")}\n`);
  const date = new Date(day! * DAY_MS).toISOString().slice(0, 10);
  const owner = await sha256(new TextEncoder().encode(install));
  // Under its owner's folder, so a later owner's part never lands on an earlier one's set aside.
  const key = `heard/v1/history/${call!.replaceAll("/", "_")}/${owner}/${date}${of > 1 ? `.${part}of${of}` : ""}.gz`;
  const hash = await sha256(bytes);
  const gz = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
  return { ok: true, part: { call: call!, owner, key, hash, raw: bytes.length, gz, fmt, tx, tally: [...tally.values()] }, day: date };
}

async function sha256(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A stored key as its day's prefix (`.../<callsign>/<day>.`) and the number of parts it is one of. */
export function splitOf(key: string): { prefix: string; of: number } {
  const m = /^(.*\/\d{4}-\d{2}-\d{2})(?:\.\d+of(\d+))?\.gz$/.exec(key);
  return m ? { prefix: `${m[1]}.`, of: Number(m[2] ?? 1) } : { prefix: key, of: 1 };
}

/**
 * The keys a reader takes as a day held split more than one way, from `owner`'s parts only (the
 * callsign's current owner): the complete split (all its parts held) in the highest format (a
 * split's is its lowest part's; 1 when not given), then with the most bytes unzipped, on a tie
 * the one in fewer parts; a split missing parts is read only when no split is complete, and then
 * by the same order.
 */
export function splitToRead(held: { key: string; raw: number; owner: string; fmt?: number }[], owner: string): string[] {
  const splits = new Map<number, { keys: string[]; raw: number; fmt: number }>();
  for (const h of held) {
    if (h.owner !== owner) continue;
    const { of } = splitOf(h.key);
    const split = splits.get(of) ?? { keys: [], raw: 0, fmt: Infinity };
    split.keys.push(h.key);
    split.raw += h.raw;
    split.fmt = Math.min(split.fmt, h.fmt ?? 1);
    splits.set(of, split);
  }
  const complete = (of: number, split: { keys: string[] }) => Number(split.keys.length === of);
  const best = [...splits].sort(([a, x], [b, y]) => complete(b, y) - complete(a, x) || y.fmt - x.fmt || y.raw - x.raw || a - b)[0];
  return best ? best[1].keys.sort() : [];
}

/** The seconds from `now` (ms) to the next UTC midnight, when the day's count starts again. */
export const toNextDay = (now: number) => Math.ceil(((Math.floor(now / DAY_MS) + 1) * DAY_MS - now) / 1000);

/** The body's bytes, read no further than `max` whatever its declared length; null past it. */
async function readBytes(request: Request, max: number): Promise<Uint8Array | null> {
  if (Number(request.headers.get("content-length")) > max) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  for (;;) {
    const { value, done } = (await reader?.read()) ?? { done: true, value: undefined };
    if (done || !value) break;
    size += value.length;
    if (size > max) {
      void reader!.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** The text a gzip body holds, unzipped no further than `max` bytes. */
async function gunzip(bytes: Uint8Array, max: number): Promise<string | "not gzip" | "too long"> {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) {
        void reader.cancel().catch(() => {});
        return "too long";
      }
      chunks.push(value);
    }
  } catch {
    return "not gzip";
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(out);
  } catch {
    return "not gzip";
  }
}
