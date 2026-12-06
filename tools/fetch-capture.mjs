// Copies capture rows from the phase 0 Worker into data/capture/, for offline modelling.
// Only rows not already on disk are fetched, so it can be re-run to catch up.
//   node tools/fetch-capture.mjs [first row to take, as an ISO time]
// The token is read from .dev.vars and is never printed.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";

const base = "https://api.openspotting.org";
const dir = "data/capture";
const token = readFileSync(".dev.vars", "utf8").match(/^QUERY_TOKEN=(.+)$/m)?.[1];
if (!token) throw new Error("no QUERY_TOKEN in .dev.vars");
const headers = { Authorization: `Bearer ${token}` };
mkdirSync(dir, { recursive: true });

const have = readdirSync(dir).map((f) => Number(f.replace(".gz", ""))).filter(Boolean);
let after = Math.max(process.argv[2] ? Date.parse(process.argv[2]) - 1 : 0, ...have);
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
