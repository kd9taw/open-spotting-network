// Copies capture rows from the phase 0 Worker into data/capture/, for offline modelling.
// Only rows not already on disk are fetched, so it can be re-run to catch up.
// Then the second copy of what exists nowhere else (decision 203), into data/bucket/<key>:
// the decode files (heard/v1/live/, heard/v1/history/) and the forecasts kept as issued
// (issued/v1/), through the owner's routes of src/copy.ts. A file is fetched when it is new or
// its version changed. Live files and forecasts are never deleted here; a history part the
// server no longer holds (a removal on request, decision 75, or a replaced split) is.
//   node tools/fetch-capture.mjs [first row to take, as an ISO time]
// The token is read from .dev.vars and is never printed.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const base = "https://api.openspotting.org";
export const PREFIXES = ["heard/v1/live/", "heard/v1/history/", "issued/v1/"];
/** The prefix whose copy follows the server's deletions. */
const MIRRORED = "heard/v1/history/";
const VERSIONS = ".versions.json";

async function fetchCapture(headers, first) {
  const dir = "data/capture";
  mkdirSync(dir, { recursive: true });
  const have = readdirSync(dir).map((f) => Number(f.replace(".gz", ""))).filter(Boolean);
  let after = Math.max(first ? Date.parse(first) - 1 : 0, ...have);
  let rows = 0, bytes = 0;
  for (;;) {
    const list = await (await fetch(`${base}/capture?after=${after}`, { headers })).json();
    if (list.length === 0) break;
    for (const row of list) {
      const res = await fetch(`${base}/capture/${row.at}`, { headers });
      if (!res.ok) throw new Error(`row ${row.at}: HTTP ${res.status}`);
      const data = new Uint8Array(await res.arrayBuffer());
      writeFileSync(`${dir}/${row.at}.gz`, data);
      rows++; bytes += data.length; after = row.at;
    }
    console.log(`${rows} rows, ${(bytes / 1e6).toFixed(0)} MB, up to ${new Date(after).toISOString()}`);
  }
  console.log(`done: ${rows} new rows`);
}

/**
 * Brings `dir` up to the server's copy prefixes. `get(path)` fetches one owner route (the
 * token already given). Answers what it did, in counts.
 */
export async function copyBucket(get, dir) {
  mkdirSync(dir, { recursive: true });
  const versionsFile = join(dir, VERSIONS);
  const versions = existsSync(versionsFile) ? JSON.parse(readFileSync(versionsFile, "utf8")) : {};
  const done = { fetched: 0, bytes: 0, deleted: 0 };
  for (const prefix of PREFIXES) {
    const listed = new Set();
    let after = "";
    for (;;) {
      const res = await get(`/capture/objects?prefix=${encodeURIComponent(prefix)}${after ? `&after=${encodeURIComponent(after)}` : ""}`);
      if (!res.ok) throw new Error(`list ${prefix}: HTTP ${res.status}`);
      const page = await res.json();
      for (const o of page.objects) {
        listed.add(o.key);
        if (versions[o.key] === o.version && existsSync(join(dir, o.key))) continue;
        const got = await get(`/capture/object?key=${encodeURIComponent(o.key)}`);
        // Listed, then deleted or set aside before it was fetched: the next run settles it.
        if (got.status === 404) continue;
        if (!got.ok) throw new Error(`object: HTTP ${got.status}`);
        const data = new Uint8Array(await got.arrayBuffer());
        mkdirSync(dirname(join(dir, o.key)), { recursive: true });
        writeFileSync(join(dir, o.key), data);
        versions[o.key] = o.version;
        done.fetched++; done.bytes += data.length;
      }
      if (!page.more || !page.objects.length) break;
      after = page.objects.at(-1).key;
    }
    if (prefix === MIRRORED) {
      for (const key of Object.keys(versions)) {
        if (!key.startsWith(prefix) || listed.has(key)) continue;
        rmSync(join(dir, key), { force: true });
        delete versions[key];
        done.deleted++;
      }
    }
    // Saved after each prefix, so a run stopped part way keeps what it fetched.
    writeFileSync(versionsFile, JSON.stringify(versions));
  }
  return done;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const token = readFileSync(".dev.vars", "utf8").match(/^QUERY_TOKEN=(.+)$/m)?.[1];
  if (!token) throw new Error("no QUERY_TOKEN in .dev.vars");
  const headers = { Authorization: `Bearer ${token}` };
  await fetchCapture(headers, process.argv[2]);
  const copied = await copyBucket((path) => fetch(`${base}${path}`, { headers }), "data/bucket");
  console.log(`second copy: ${copied.fetched} files fetched, ${(copied.bytes / 1e6).toFixed(1)} MB; ${copied.deleted} history parts deleted as the server no longer holds them`);
}
