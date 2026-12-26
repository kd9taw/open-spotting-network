// Publishes one version of the open dataset (decision 246): the folder tools/dataset-month.mjs
// made, to the public bucket behind data.openspotting.org. A dry run unless --publish is given.
//
//   node tools/dataset-publish.mjs <out dir> [--publish] [--note "why the version before is replaced"] [--resume]
//   node tools/dataset-publish.mjs --withdraw <YYYY-MM>/v<n> --reason "..." [--publish]
//
// With --publish, in this order: the folder is checked against its SHA256SUMS; the public address
// must answer 404 for the private buckets' keys; the version's address must hold nothing; each file
// goes up and is read back over the public address; the lock on the version's folder (decision 248)
// is asked for, which the owner sets by hand, and this waits until told it is done; and last,
// index.json is replaced, the only file that ever is. A new bucket is given an index of no months
// before its first file, so files without an index always mean that the index was lost.
//
// --resume goes on after a run that stopped: files already there must be the same. If they are
// damaged, build the month as the next version: the index then lists the one left behind as
// "abandoned". A version's number is the next above the index's and the bucket's folders'.
// A withdrawal keeps the version's entry and checksums; this program deletes nothing, so the owner
// lifts the lock and deletes the files first.
//
// The key, for that bucket alone, is read from DATASET_R2_ENDPOINT, DATASET_R2_ACCESS_KEY_ID and
// DATASET_R2_SECRET_ACCESS_KEY, and never printed. A dry run without them does not look at the bucket.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { r2Store } from "./r2.mjs";

const BUCKET = "osn-open-data";
const BASE = "https://data.openspotting.org/";
const INDEX = "index.json";
/** Must not answer: a folder and a key of osn-capture, and a key of osn-cards. */
const PRIVATE = ["capture/", "issued/v1/chain.json", "summaries/v1/2026-12-06/done.json"];
const TYPES = { ".gz": "application/gzip", ".csv": "text/csv; charset=utf-8", ".json": "application/json", ".md": "text/markdown; charset=utf-8" };
const FOREVER = "public, max-age=31536000, immutable";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const typeOf = (name) => TYPES[name.slice(name.lastIndexOf("."))] ?? "text/plain; charset=utf-8";
const stamp = (now) => new Date(now).toISOString().replace(/\.\d+Z$/, "Z");
const today = (now) => new Date(now).toISOString().slice(0, 10);
const emptyIndex = (now) => ({
  v: 1, updated: stamp(now), licence: "CC-BY-4.0",
  credit: "Data from the Open Spotting Network (openspotting.org). Data from PSK Reporter by Philip Gladstone. Live spots from mqtt.pskreporter.info by Tom Fanning M0LTE.",
  page: "https://openspotting.org/data", months: [],
});

/** The folder's files, SHA256SUMS last, each as SHA256SUMS says; throws on any difference. */
function readFolder(dir) {
  const sums = readFileSync(join(dir, "SHA256SUMS"));
  const files = sums.toString().trimEnd().split("\n").map((line) => {
    const [, hash, name] = /^([0-9a-f]{64}) {2}([\w.-]+)$/.exec(line) ?? [];
    if (!name) throw new Error("SHA256SUMS has a line that is not a checksum and a name");
    const body = readFileSync(join(dir, name));
    if (sha256(body) !== hash) throw new Error(`${name} is not the file SHA256SUMS lists`);
    return { name, body, sha256: hash };
  });
  const unlisted = readdirSync(dir).filter((f) => f !== "SHA256SUMS" && !files.some((x) => x.name === f));
  if (unlisted.length) throw new Error(`not in SHA256SUMS: ${unlisted.join(", ")}`);
  const manifest = JSON.parse(files.find((f) => f.name === "manifest.json").body.toString());
  for (const f of manifest.files) if (files.find((x) => x.name === f.name)?.sha256 !== f.sha256) throw new Error(`manifest.json and SHA256SUMS differ on ${f.name}`);
  return { manifest, files: [...files, { name: "SHA256SUMS", body: sums, sha256: sha256(sums) }] };
}

/**
 * The index with the manifest's version as its month's current one. `folders`: the numbers of the
 * month's folders in the bucket; one the index does not know was left behind by an upload.
 */
function withVersion(index, { month, label, from, to, version, base, files }, folders, sums, note, now) {
  const next = structuredClone(index);
  let m = next.months.find((x) => x.month === month);
  if (!m) next.months.push((m = { month, label, from, to, current: null, versions: [] }));
  const left = folders.filter((n) => n !== version && !m.versions.some((v) => v.version === n));
  const due = Math.max(0, ...left, ...m.versions.map((v) => v.version)) + 1;
  if (version !== due) throw new Error(`the next of ${month} is version ${due}, not ${version}`);
  for (const n of left) m.versions.push({ version: n, status: "abandoned", note: "Its upload was not finished. It was never published.", files: [] });
  m.versions.sort((a, b) => a.version - b.version);
  const before = m.versions.find((v) => v.status === "current");
  if (before) {
    if (!note) throw new Error(`version ${before.version} is current: say with --note why it is replaced`);
    Object.assign(before, { status: "superseded", note });
  }
  const published = today(now);
  const cite = `Open Spotting Network, Open dataset, ${month}${label && ` (${label})`}, version ${version}, published ${published}. ${base} . SHA-256 of SHA256SUMS: ${sums}.`;
  m.versions.push({ version, status: "current", published, base, sha256sums: sums, cite, note: "", files });
  Object.assign(m, { label, from, to, current: version });
  next.months.sort((a, b) => (a.month < b.month ? -1 : 1));
  next.updated = stamp(now);
  return next;
}

/** The index, or null in a bucket that holds no version; and the keys of every version. */
async function readBucket(store) {
  const keys = (await store.list("20")).keys, held = await store.get(INDEX);
  if (!held && keys.length) throw new Error(`${INDEX} is missing, and the bucket holds ${keys.length} files of versions: put the index back first`);
  return { index: held && JSON.parse(held.toString()), keys };
}
async function putIndex(store, index) {
  const text = JSON.stringify(index, null, 2) + "\n";
  await store.put(INDEX, text, { "content-type": "application/json", "cache-control": "public, max-age=300" });
  if ((await store.get(INDEX))?.toString() !== text) throw new Error("index.json read back is not what was written");
}

/** Publishes `dir`, or with `really` false says what it would do. `store` may be absent then. */
export async function publish(dir, { store, fetch: web = fetch, now = Date.now(), log = console.log, confirm, really, resume, note }) {
  const { manifest, files } = readFolder(dir);
  const at = `${manifest.month}/v${manifest.version}/`;
  if (manifest.base !== BASE + at) throw new Error(`manifest.json gives the address ${manifest.base}, not ${BASE + at}`);
  if (manifest.rehearsal && really) throw new Error("this folder is a rehearsal: it is not for publication");
  const sums = files.at(-1).sha256;

  let index, next, held = new Set();
  if (store) {
    const bucket = await readBucket(store);
    index = bucket.index;
    held = new Set(bucket.keys.filter((k) => k.startsWith(at)));
    if (held.size && !resume) throw new Error(`${at} already holds ${held.size} file${held.size === 1 ? "" : "s"}: a published version is never changed (--resume goes on after an upload that stopped)`);
    const names = new Set(files.map((f) => at + f.name));
    for (const key of held) {
      if (!names.has(key)) throw new Error(`${key} is there and not in this folder`);
      const body = await store.get(key);
      if (!body || sha256(body) !== files.find((f) => at + f.name === key).sha256) throw new Error(`${key} is there and differs from this folder's: build the month as the next version`);
    }
    const folders = new Set(bucket.keys.filter((k) => k.startsWith(`${manifest.month}/v`)).map((k) => Number(/\/v(\d+)\//.exec(k)[1])));
    next = withVersion(index ?? emptyIndex(now), manifest, [...folders], sums, note, now);
  } else if (really) throw new Error("--publish needs DATASET_R2_ENDPOINT, DATASET_R2_ACCESS_KEY_ID and DATASET_R2_SECRET_ACCESS_KEY");

  for (const f of files) log(`${held.has(at + f.name) ? "there already" : really ? "sending" : "would send"}: ${at}${f.name}  ${f.body.length} bytes  ${typeOf(f.name)}`);
  if (!really) {
    log(next ? `would then replace ${INDEX}, with this for ${manifest.month}:\n${JSON.stringify(next.months.find((m) => m.month === manifest.month), null, 2)}` : `no key: the bucket was not looked at, so what is there and the new ${INDEX} are not known`);
    return;
  }

  for (const key of PRIVATE) {
    const { status } = await web(BASE + key);
    if (status !== 404) throw new Error(`${BASE}${key} answers ${status}, not 404: is a private bucket public? Nothing was sent`);
  }
  if (!index) await putIndex(store, emptyIndex(now));
  for (const f of files) if (!held.has(at + f.name)) await store.put(at + f.name, f.body, { "content-type": typeOf(f.name), "cache-control": FOREVER });
  for (const f of files) {
    const r = await web(BASE + at + f.name);
    if (!r.ok || sha256(Buffer.from(await r.arrayBuffer())) !== f.sha256) throw new Error(`${at}${f.name} read back over ${BASE} is not what was sent (HTTP ${r.status}): the index was not changed`);
    if (r.headers.get("cache-control") !== FOREVER) log(`note: ${f.name} is served with cache-control ${r.headers.get("cache-control")}`);
  }
  const lock = `Every file is up and read back. Now add a lock rule to the bucket ${BUCKET}: prefix ${at} , kept indefinitely.`;
  if (!(await confirm(lock))) throw new Error(`the lock on ${at} was not confirmed, so ${INDEX} was not changed: run again with --resume`);
  await putIndex(store, next);
  log(`published ${BASE}${at} . SHA-256 of SHA256SUMS: ${sums}`);
}

/** Marks a version withdrawn, once its files are gone, and leaves WITHDRAWN.txt at its address. */
export async function withdraw({ store, now = Date.now(), log = console.log, really, month, version, reason }) {
  if (!reason) throw new Error("a withdrawal needs --reason");
  if (!store) throw new Error("a withdrawal reads the bucket, even in a dry run: its key is not set");
  const { index, keys } = await readBucket(store);
  const m = index?.months.find((x) => x.month === month), v = m?.versions.find((x) => x.version === version);
  if (!v) throw new Error(`the index has no version ${version} of ${month}`);
  const at = `${month}/v${version}/`, notice = `${at}WITHDRAWN.txt`, withdrawn = today(now);
  const left = keys.filter((k) => k.startsWith(at) && k !== notice);
  log(`${month} version ${version} would be marked withdrawn on ${withdrawn}: ${reason}`);
  if (left.length) {
    const say = `still in the bucket, for the owner to delete first:\n${left.join("\n")}`;
    if (really) throw new Error(say);
    log(say);
  }
  if (!really) return;
  const text = `Version ${version} of the open dataset for ${month} was withdrawn on ${withdrawn}.\nReason: ${reason}\nIts checksums stay in ${BASE}${INDEX}.\n`;
  // The notice may be under a lock: a run after a stopped one leaves it as it is.
  if (!(await store.get(notice))) await store.put(notice, text, { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=300" });
  delete v.base;
  Object.assign(v, { status: "withdrawn", withdrawn, note: reason });
  if (m.current === version) m.current = null;
  index.updated = stamp(now);
  await putIndex(store, index);
  log("marked withdrawn; purge the address's cache in the dashboard");
}

/** True only when "locked" is typed. */
async function askOwner(text) {
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  const ended = new Promise((done) => ask.once("close", () => done(""))); // no one at the keyboard
  const said = await Promise.race([ask.question(`${text}\nType "locked" when it is done: `), ended]);
  ask.close();
  return said.trim() === "locked";
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { values: o, positionals: [dir] } = parseArgs({
    allowPositionals: true,
    options: { publish: { type: "boolean" }, resume: { type: "boolean" }, note: { type: "string" }, withdraw: { type: "string" }, reason: { type: "string" } },
  });
  const { DATASET_R2_ENDPOINT: endpoint, DATASET_R2_ACCESS_KEY_ID: accessKeyId, DATASET_R2_SECRET_ACCESS_KEY: secretAccessKey } = process.env;
  const store = endpoint && accessKeyId && secretAccessKey ? r2Store({ endpoint, bucket: BUCKET, accessKeyId, secretAccessKey }) : undefined;
  const [, month, version] = /^(\d{4}-\d\d)\/v(\d+)$/.exec(o.withdraw ?? "") ?? [];
  if (o.withdraw ? !month : !dir) throw new Error("usage: at the top of the file");
  if (month) await withdraw({ store, month, version: Number(version), reason: o.reason, really: o.publish });
  else await publish(dir, { store, confirm: askOwner, really: o.publish, resume: o.resume, note: o.note });
}
