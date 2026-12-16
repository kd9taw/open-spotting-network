// Rebuilds the daily fingerprints of the kept forecasts (decision 203, src/issued.ts) from the
// files themselves, as tools/fetch-capture.mjs copies them (data/bucket/issued/v1/...), and
// checks each against the server's record and each link against the day before.
//
//   node tools/check-issued.mjs [folder holding issued/v1/=data/bucket]
//
// Prints one line a day; exits non-zero on any difference.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

export const GENESIS = "0".repeat(64);
const KINDS = ["bands", "reach", "dxcc-next", "dxcc-heard"];
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** Every file under `dir`, as paths relative to `root`, with "/" between parts. */
function filesUnder(root, dir) {
  const out = [];
  const walk = (rel) => {
    const at = join(root, rel);
    if (!existsSync(at)) return;
    for (const name of readdirSync(at)) {
      const r = `${rel}/${name}`;
      if (statSync(join(root, r)).isDirectory()) walk(r);
      else out.push(r);
    }
  };
  walk(dir);
  return out;
}

/** The day's manifest, worked out from the files: "<sha256 of the text>  <key>\n", by key. */
export function manifestFromFiles(root, day) {
  const keys = KINDS.flatMap((kind) => filesUnder(root, `issued/v1/${kind}/${day}`));
  keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return keys.map((key) => `${sha256(gunzipSync(readFileSync(join(root, key))))}  ${key}\n`).join("");
}

/** Every day the server chained, checked from the files. */
export function checkIssued(root) {
  const dir = join(root, "issued/v1/days");
  const days = existsSync(dir) ? readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map((f) => f.slice(0, 10)).sort() : [];
  const results = [];
  let prev = GENESIS;
  for (const day of days) {
    const record = JSON.parse(readFileSync(join(dir, `${day}.json`), "utf8"));
    const manifest = manifestFromFiles(root, day);
    const digest = sha256(manifest);
    const hash = sha256(`${prev}\n${day}\n${digest}`);
    const why = [];
    if (record.prev !== prev) why.push("does not link to the day before");
    if (record.manifest !== digest) why.push("the files do not give its manifest");
    if (record.hash !== hash) why.push("its hash is not the link worked out from the files");
    results.push({ day, files: manifest ? manifest.split("\n").length - 1 : 0, hash, ok: why.length === 0, why });
    prev = record.hash;
  }
  return results;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const results = checkIssued(process.argv[2] ?? "data/bucket");
  for (const r of results) console.log(`${r.day} ${r.files} files ${r.ok ? "ok" : `FAILED: ${r.why.join("; ")}`}`);
  if (!results.length) console.log("no days chained in this copy");
  process.exitCode = results.every((r) => r.ok) ? 0 : 1;
}
