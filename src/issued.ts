// Every forecast kept as it was issued, with a daily fingerprint (decision 203). Private: no
// route serves anything under issued/; the owner's copy (src/copy.ts, tools/fetch-capture.mjs)
// takes it, and tools/check-issued.mjs rebuilds every fingerprint from the files.
//
// Kept in the osn-capture bucket, gzipped, the SHA-256 of the text (not of the gzip) in the
// object's customMetadata `sha256`, under the UTC day it was written:
//
//   issued/v1/bands/<day>/<asOf>.json.gz        bands/now.json each time a run makes it the served
//                                               one; every reply is fieldReply(doc, field)
//   issued/v1/reach/<day>/<asOf>.jsonl.gz       line 1 {"cuts": {field, offset}}, the fit cuts of
//                                               the deployed models, and "reduced": true when the
//                                               reduced ones gave the replies; line 2 reach/now.json as
//                                               stored; every reply is reachReply(doc, models, ...)
//   issued/v1/dxcc-next/<day>/<asOf>.jsonl.gz   each hour: line 1 dxcc/next.json, then each field's
//                                               dxcc/next/<FIELD>.json in the index's order, each
//                                               line the exact text stored
//   issued/v1/dxcc-heard/<day>/<nextAsOf>.json.gz
//                                               each pass the bridge makes for GET /v0/dxcc/heard
//                                               (at most one a minute, whoever asks), every field
//                                               in one object (heardSnapshot); every reply of the
//                                               pass is heardReply(fieldOf(snapshot, field), ...)
//
// Each is written by what makes it, once per issue: never by a request, so no write grows with
// requests, data centres or probers. At most 96 + 96 + 24 + 1,440 a day.
//
// The daily fingerprint, on its own trigger at 00:40Z, for each UTC day not yet chained:
//   lines    = one line "<sha256>  <key>\n" per object of the day under the four prefixes, by key
//              (sha256sum's form): the kinds in key order, each as the bucket lists it, which is
//              key order, so nothing is sorted or held whole
//   parts    = the lines in runs of PART_LINES (the last shorter; none for a day with none), each
//              written as issued/v1/days/<day>/<n>.sha256, n from 000001
//   manifest = one line "<SHA-256 of the part>\n" per part, in order, as issued/v1/days/<day>.sha256
//   hash     = SHA-256(previous hash + "\n" + day + "\n" + SHA-256(manifest)), the first day's
//              previous hash being GENESIS: decision 118's link, with the day for the hour
// then issued/v1/days/<day>.json ({v, day, files, parts, manifest, prev, hash}) and
// issued/v1/chain.json (the last day chained). A run holds one part and the part hashes, so a day
// of a million copies takes a few MB. Private: the chain is as tamper-evident as the owner's last
// pull of it (tools/fetch-capture.mjs), nothing more; it is not decision 118's outside copy.
import { GENESIS, link, sha256 } from "./fingerprints";
import { putOnceMore, putThrice } from "./r2-retry";

export const ISSUED = "issued/v1/";
/** In key order: the manifest takes them in this order. */
export const KINDS = ["bands", "dxcc-heard", "dxcc-next", "reach"] as const;
export type IssuedKind = (typeof KINDS)[number];
/** The fingerprint's trigger: daily, after the last of the day's forecasts has been written. */
export const DAILY_CRON = "40 0 * * *";
/** Days chained in one run, at most: a run after an outage catches up over the next runs. */
export const DAYS_PER_RUN = 7;
/** Lines in one part of a day's manifest. */
export const PART_LINES = 1000;
/** No further day is begun in a run once it has listed this many copies. */
export const FILES_PER_RUN = 1_000_000;
const CHAIN_KEY = `${ISSUED}chain.json`;
const DAY_MS = 86_400_000;

export interface PutBucket {
  put(key: string, value: Uint8Array | string, options?: { customMetadata?: Record<string, string> }): Promise<unknown>;
}
interface ListBucket extends PutBucket {
  get(key: string): Promise<{ text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer> } | null>;
  list(o: { prefix: string; cursor?: string; include?: "customMetadata"[] }): Promise<{
    objects: { key: string; customMetadata?: Record<string, string> }[];
    truncated: boolean;
    cursor?: string;
  }>;
}
export interface DayRecord {
  v: 1;
  day: string;
  files: number;
  parts: number;
  manifest: string;
  prev: string;
  hash: string;
}

const dayName = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const extension = (kind: IssuedKind) => (kind === "dxcc-next" || kind === "reach" ? "jsonl" : "json");

async function gzip(text: string): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
}
async function gunzip(bytes: ArrayBuffer): Promise<string> {
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
}

/**
 * Keeps `text`, exactly as served, as issued/v1/<kind>/<today>/<name>.<json|jsonl>.gz. Never
 * throws: a copy that fails is logged and costs the run or the reply nothing.
 */
export async function keepIssued(bucket: PutBucket, kind: IssuedKind, name: string, text: string): Promise<void> {
  const key = `${ISSUED}${kind}/${dayName(Date.now())}/${name}.${extension(kind)}.gz`;
  try {
    const body = await gzip(text), hash = await sha256(text);
    await putThrice(() => bucket.put(key, body, { customMetadata: { sha256: hash } }));
  } catch (e) {
    console.error(`issued: keeping ${kind} ${name} failed:`, e instanceof Error ? e.message : String(e));
  }
}

/**
 * Hashes and writes one day's parts, page by page; answers the part hashes and the copies counted.
 * The bucket lists each prefix in key order (R2 guarantees it), and the kinds are taken in key
 * order, so the lines come in key order without being held.
 */
async function writeParts(bucket: ListBucket, day: string): Promise<{ hashes: string[]; files: number }> {
  const hashes: string[] = [];
  let part: string[] = [], files = 0;
  const flush = async () => {
    const text = part.join("");
    hashes.push(await sha256(text));
    await putOnceMore(() => bucket.put(`${ISSUED}days/${day}/${String(hashes.length).padStart(6, "0")}.sha256`, text));
    part = [];
  };
  for (const kind of KINDS) {
    let cursor: string | undefined;
    do {
      const page = await bucket.list({ prefix: `${ISSUED}${kind}/${day}/`, include: ["customMetadata"], ...(cursor ? { cursor } : {}) });
      for (const o of page.objects) {
        let hash = o.customMetadata?.sha256;
        // Every copy is written with its hash; one without is read and hashed, never left out.
        if (!hash) {
          const got = await bucket.get(o.key);
          if (!got) continue;
          hash = await sha256(await gunzip(await got.arrayBuffer()));
        }
        part.push(`${hash}  ${o.key}\n`);
        files++;
        if (part.length === PART_LINES) await flush();
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  if (part.length) await flush();
  return { hashes, files };
}

/**
 * The daily run: every UTC day before `at`'s not yet chained, oldest first, at most DAYS_PER_RUN.
 * With nothing chained yet it starts at the day before `at`'s.
 */
export async function fingerprintIssued(at: number, bucket: ListBucket): Promise<DayRecord[]> {
  const last = dayName(at - DAY_MS);
  const kept = await bucket.get(CHAIN_KEY);
  const chain = kept ? (JSON.parse(await kept.text()) as { day: string; hash: string }) : null;
  let prev = chain?.hash ?? GENESIS;
  let day = chain ? dayName(Date.parse(chain.day) + DAY_MS) : last;
  const done: DayRecord[] = [];
  let listed = 0;
  while (day <= last && done.length < DAYS_PER_RUN && listed < FILES_PER_RUN) {
    const { hashes, files } = await writeParts(bucket, day);
    listed += files;
    const manifest = hashes.map((h) => `${h}\n`).join("");
    const digest = await sha256(manifest);
    const record: DayRecord = { v: 1, day, files, parts: hashes.length, manifest: digest, prev, hash: await link(prev, day, digest) };
    await putOnceMore(() => bucket.put(`${ISSUED}days/${day}.sha256`, manifest));
    await putOnceMore(() => bucket.put(`${ISSUED}days/${day}.json`, JSON.stringify(record)));
    // Last: a run stopped before it chains the same day again, to the same hash.
    await putOnceMore(() => bucket.put(CHAIN_KEY, JSON.stringify({ day, hash: record.hash })));
    done.push(record);
    prev = record.hash;
    day = dayName(Date.parse(day) + DAY_MS);
  }
  return done;
}
