// Publishes one version of the open dataset (decisions 246 and 248): the folder
// tools/dataset-month.mjs made, to the public bucket behind data.openspotting.org.
//
//   node tools/dataset-publish.mjs <out dir>                       a dry run: what would be sent
//   node tools/dataset-publish.mjs <out dir> --publish [--resume]  sends it; the index stays as it is
//   node tools/dataset-publish.mjs <out dir> --finish [--note "why the version before is replaced"]
//   node tools/dataset-publish.mjs --withdraw <YYYY-MM>/v<n> --reason "..." [--publish]
//
// --publish checks the folder against its SHA256SUMS, asks the public address for the private
// buckets' keys (each must be 404), sends each file, reads each back from the bucket and then from
// the public address, prints the lock rule the owner adds by hand for this version's folder, and
// stops. --resume sends what a stopped run left out.
// --finish reads every file back again, tries the lock by sending CHANGES.md and SHA256SUMS once
// more, the same bytes, which a locked bucket refuses, and only then replaces index.json, which no
// lock covers. A single rule that covers both files covers the whole folder.
//
// Nothing else is ever written over, and nothing is deleted. If a file in the bucket is bad, the
// owner deletes the version's folder, not yet locked nor in the index, and it is sent again. For a
// withdrawal the owner lifts the lock and deletes the files first; the version's entry and
// checksums stay in the index.
//
// --test is the rehearsal on the real bucket, which is public: a made-up folder, of a month of 2099
// and marked as a rehearsal, goes to test/v<n>/, with an index of its own, test/index.json.
//
// The key, for that bucket alone, is read from DATASET_R2_ENDPOINT, DATASET_R2_ACCESS_KEY_ID and
// DATASET_R2_SECRET_ACCESS_KEY, and never printed. A dry run without them does not look at the bucket.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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
  v: 1, updated: stamp(now), licence: "Each file's entry names its licence: CC BY 4.0 for the Open Spotting Network's own tables; spacewx is NOAA's, in the public domain.",
  credit: "Data from the Open Spotting Network (openspotting.org). Data from PSK Reporter by Philip Gladstone. Live spots from mqtt.pskreporter.info by Tom Fanning M0LTE. Space weather from the NOAA Space Weather Prediction Center.",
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
  for (const f of manifest.files) if (!f.licence) throw new Error(`manifest.json names no licence for ${f.name}`);
  return { manifest, files: [...files, { name: "SHA256SUMS", body: sums, sha256: sha256(sums) }] };
}

/** The index with the manifest's version, at `base`, as its month's current one. */
function withVersion(index, { month, label, from, to, version, files }, base, sums, note, now) {
  const next = structuredClone(index);
  let m = next.months.find((x) => x.month === month);
  if (!m) next.months.push((m = { month, label, from, to, current: null, versions: [] }));
  const due = m.versions.length + 1;
  if (version !== due) throw new Error(`the next of ${month} is version ${due}, not ${version}`);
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

/**
 * The bucket's index and the keys of every version in it. Files without an index mean it was lost,
 * unless they are all of `first`, the very first version, on its way.
 */
async function readBucket(store, { index, versions }, now, first) {
  const keys = (await store.list(versions)).keys, held = await store.get(index);
  if (!held && keys.some((k) => !first || !k.startsWith(first))) throw new Error(`${index} is missing, and the bucket holds ${keys.length} files of versions: put the index back first`);
  return { index: held ? JSON.parse(held.toString()) : emptyIndex(now), keys };
}
async function putIndex(store, key, index) {
  const text = JSON.stringify(index, null, 2) + "\n";
  await store.put(key, text, { "content-type": "application/json", "cache-control": "public, max-age=300" });
  if ((await store.get(key))?.toString() !== text) throw new Error(`${key} read back is not what was written`);
}

const REAL = { index: INDEX, versions: "20" }, TEST = { index: `test/${INDEX}`, versions: "test/v" };
const headersOf = (name) => ({ "content-type": typeOf(name), "cache-control": FOREVER });

/** The folder, checked, and where it goes: `at`, its folder in the bucket. */
function readVersion(dir, test) {
  const { manifest, files } = readFolder(dir);
  const { month, version, base, rehearsal } = manifest;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !(Number.isInteger(version) && version > 0)) throw new Error("manifest.json must give the month as YYYY-MM, and a version from 1");
  if (base !== `${BASE}${month}/v${version}/`) throw new Error(`manifest.json gives the address ${base}, not ${BASE}${month}/v${version}/`);
  if (test && !month.startsWith("2099-")) throw new Error("--test takes only a made-up month, of 2099: what it sends is public");
  return { manifest, files, where: test ? TEST : REAL, at: test ? `test/v${version}/` : `${month}/v${version}/`, rehearsal: !!rehearsal };
}
const mustMatch = (rehearsal, test) => {
  if (rehearsal && !test) throw new Error("this folder is a rehearsal: it is not for publication (--test sends it to test/)");
  if (test && !rehearsal) throw new Error("--test takes only a folder marked as a rehearsal");
};
const needsKey = () => new Error("this needs DATASET_R2_ENDPOINT, DATASET_R2_ACCESS_KEY_ID and DATASET_R2_SECRET_ACCESS_KEY");
const badFile = (key, at) => new Error(`${key} in the bucket is not what this folder holds. This version is not in ${INDEX}. This program writes over nothing and deletes nothing: the owner is to delete the folder ${at} in the dashboard (lifting its lock, if it has one), purge its addresses, and start again with --publish`);

/** Reads every file back, from the bucket first and then as a reader gets it. */
async function readBack(store, web, at, files, log) {
  for (const f of files) {
    const got = await store.get(at + f.name);
    if (!got) throw new Error(`${at}${f.name} is not in the bucket: send what is left out with --publish --resume`);
    if (sha256(got) !== f.sha256) throw badFile(at + f.name, at);
  }
  for (const f of files) {
    const url = BASE + at + f.name, r = await web(url);
    if (!r.ok || sha256(Buffer.from(await r.arrayBuffer())) !== f.sha256) throw new Error(`the bucket holds the right ${f.name}, but the public address answers something else (HTTP ${r.status}); the index was not changed. In the dashboard, purge this address: ${url} and run this again (--publish with --resume)`);
    if (r.headers.get("cache-control") !== FOREVER) log(`note: ${f.name} is served with cache-control ${r.headers.get("cache-control")}`);
  }
  log(`${files.length} files read back from the bucket and from ${BASE}${at}: all as in this folder`);
}

/** Sends `dir`, or without `really` says what it would send. `store` may be absent then. The index is only read. */
export async function publish(dir, { store, fetch: web = fetch, now = Date.now(), log = console.log, really, resume, test }) {
  const { manifest, files, where, at, rehearsal } = readVersion(dir, test);
  if (really) mustMatch(rehearsal, test);
  if (really && !store) throw needsKey();

  let held = new Set(), replaces = false;
  if (store) {
    const { index, keys } = await readBucket(store, where, now, manifest.version === 1 ? at : undefined);
    withVersion(index, manifest, BASE + at, "", "asked for by --finish", now); // its number must be the next
    replaces = index.months.some((m) => m.month === manifest.month && m.current);
    held = new Set(keys.filter((k) => k.startsWith(at)));
    if (held.size && !resume) throw new Error(`${at} already holds ${held.size} files: a published version is never changed (--resume sends what a stopped run left out)`);
    for (const key of held) {
      const f = files.find((x) => at + x.name === key), body = f && (await store.get(key));
      if (!body || sha256(body) !== f.sha256) throw badFile(key, at);
    }
  } else log("no key: the bucket was not looked at");
  for (const f of files) log(`${held.has(at + f.name) ? "there already" : really ? "sending" : "would send"}: ${at}${f.name}  ${f.body.length} bytes  ${typeOf(f.name)}`);
  if (!really) return;

  for (const key of PRIVATE) {
    const { status } = await web(BASE + key);
    if (status !== 404) throw new Error(`${BASE}${key} answers ${status}, not 404: is a private bucket public? Nothing was sent`);
  }
  for (const f of files) if (!held.has(at + f.name)) await store.put(at + f.name, f.body, headersOf(f.name));
  await readBack(store, web, at, files, log);
  log(`Not published yet: ${where.index} was not touched. Next, the owner locks this folder in the Cloudflare dashboard:
  bucket     ${BUCKET}, Settings, Bucket lock rules, "Add rule"
  prefix     ${at}
             (with the final slash: without it, v1 would cover v10 too)
  retention  indefinite
Add a rule; never "lock set" or the API's PUT, which replace the whole list of rules.
Then run: node tools/dataset-publish.mjs ${dir} --finish${test ? " --test" : ""}${replaces ? ' --note "why the version before is replaced"' : ""}`);
}

/** Puts a version that --publish sent into the index, once its folder proves to be locked. */
export async function finish(dir, { store, fetch: web = fetch, now = Date.now(), log = console.log, note, test }) {
  const { manifest, files, where, at, rehearsal } = readVersion(dir, test);
  mustMatch(rehearsal, test);
  if (!store) throw needsKey();
  const { index, keys } = await readBucket(store, where, now, manifest.version === 1 ? at : undefined);
  const sums = files.at(-1), next = withVersion(index, manifest, BASE + at, sums.sha256, note, now);
  const stray = keys.find((k) => k.startsWith(at) && !files.some((f) => at + f.name === k));
  if (stray) throw badFile(stray, at);
  await readBack(store, web, at, files, log);

  for (const name of ["CHANGES.md", "SHA256SUMS"]) {
    const f = files.find((x) => x.name === name);
    if (!f) throw new Error(`this folder has no ${name}, which the lock is tried with`);
    const refused = await store.put(at + name, f.body, headersOf(name)).then(() => null, (e) => e);
    if (!refused) throw new Error(`${at} is not locked: the bucket took ${name} again (the same bytes). ${where.index} was not changed. Add the rule --publish printed, prefix ${at}, and run --finish again`);
    if (refused.status !== 409 || refused.code !== "ObjectLockedByBucketPolicy") throw new Error(`the lock on ${at} could not be tried: ${refused.message} ${refused.code ?? ""}. ${where.index} was not changed`);
  }
  log(`${at} is locked`);

  await putIndex(store, where.index, next);
  log(`published ${BASE}${at} . SHA-256 of SHA256SUMS: ${sums.sha256}`);
  if (!test) log(`Look over the bucket's lock rules now: there should be one rule for each version published, its prefix the version's folder with the final slash. A wider one would lock a later version before it is checked, and this program cannot see it.
Today: commit ${dir}.repo/datasets/${at}SHA256SUMS to the public code repository as datasets/${at}SHA256SUMS . The README links to it, and the link is dead until then.`);
}

/** Marks a version withdrawn, once its files are gone, and leaves WITHDRAWN.txt at its address. */
export async function withdraw({ store, now = Date.now(), log = console.log, really, month, version, reason }) {
  if (!reason) throw new Error("a withdrawal needs --reason");
  if (!store) throw needsKey();
  const { index, keys } = await readBucket(store, REAL, now);
  const m = index.months.find((x) => x.month === month), v = m?.versions.find((x) => x.version === version);
  if (!v) throw new Error(`the index has no version ${version} of ${month}`);
  const at = `${month}/v${version}/`, notice = `${at}WITHDRAWN.txt`;
  const left = keys.filter((k) => k.startsWith(at) && k !== notice);
  const textOf = (day) => `Version ${version} of the open dataset for ${month} was withdrawn on ${day}.\nReason: ${reason}\nIts checksums stay in ${BASE}${INDEX}.\n`;
  // A run that stopped before the index may have left the notice: its date and its reason hold.
  const there = (await store.get(notice))?.toString();
  const withdrawn = there ? /withdrawn on (\d{4}-\d\d-\d\d)\./.exec(there)?.[1] : today(now);
  if (there && there !== textOf(withdrawn)) throw new Error(`${notice} is there already with another reason; give the same one:\n${there}`);
  log(`${month} version ${version} would be marked withdrawn on ${withdrawn}: ${reason}`);
  if (left.length) {
    const say = `still in the bucket, for the owner to delete first:\n${left.join("\n")}`;
    if (really) throw new Error(say);
    log(say);
  }
  if (!really) return;
  if (!there) await store.put(notice, textOf(withdrawn), { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=300" });
  delete v.base;
  Object.assign(v, { status: "withdrawn", withdrawn, note: reason });
  if (m.current === version) m.current = null;
  index.updated = stamp(now);
  await putIndex(store, INDEX, index);
  log(`marked withdrawn; purge the addresses under ${BASE}${at} in the dashboard`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const flag = { type: "boolean" }, text = { type: "string" };
  const { values: o, positionals: [dir] } = parseArgs({ allowPositionals: true, options: { publish: flag, resume: flag, finish: flag, test: flag, note: text, withdraw: text, reason: text } });
  const { DATASET_R2_ENDPOINT: endpoint, DATASET_R2_ACCESS_KEY_ID: accessKeyId, DATASET_R2_SECRET_ACCESS_KEY: secretAccessKey } = process.env;
  const store = endpoint && accessKeyId && secretAccessKey ? r2Store({ endpoint, bucket: BUCKET, accessKeyId, secretAccessKey }) : undefined;
  const [, month, version] = /^(\d{4}-\d\d)\/v(\d+)$/.exec(o.withdraw ?? "") ?? [];
  if ((o.withdraw ? !month || o.test : !dir) || (o.finish && (o.publish || o.resume || o.withdraw))) throw new Error("usage: at the top of the file");
  try {
    if (month) await withdraw({ store, month, version: Number(version), reason: o.reason, really: o.publish });
    else if (o.finish) await finish(dir, { store, note: o.note, test: o.test });
    else await publish(dir, { store, really: o.publish, resume: o.resume, test: o.test });
  } catch (e) {
    console.error(`STOPPED: ${e.message}`);
    process.exitCode = 1;
  }
}
