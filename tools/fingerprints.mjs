// Appends the server's new hourly fingerprints (decision 118) to the public copy, after
// checking that every hour links to the one before. Run hourly by
// .github/workflows/fingerprints.yml in the public repository; exits non-zero, writing
// nothing, on any break, and when the server's chain has stopped advancing. The rule is in
// src/fingerprints.ts.
//
//   node tools/fingerprints.mjs <server> <file>
//   e.g. node tools/fingerprints.mjs https://api.openspotting.org fingerprints/v0.jsonl
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

export const GENESIS = "0".repeat(64);
const HEX = /^[0-9a-f]{64}$/;
const HOUR = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/;
/** The server hashes hour H at the start of H + 2; a chain this much later than that is stalled. */
const LAG_MS = 2 * 3_600_000;
const STALE_MS = 3 * 3_600_000;

export async function link(prev, hour, commitment) {
  return createHash("sha256").update(`${prev}\n${hour}\n${commitment}`).digest("hex");
}

/**
 * The entries of `fetched` that may be appended to `kept`: the whole chain, kept and new,
 * must start at the genesis, run hour after hour with none missing, and link at every
 * hour. Throws on any break.
 */
export async function appendable(kept, fetched) {
  let prev = GENESIS, last = null;
  for (const e of [...kept, ...fetched]) {
    const keys = Object.keys(e).sort().join(",");
    if (keys !== "commitment,hash,hour" || !HOUR.test(e.hour) || !HEX.test(e.commitment) || !HEX.test(e.hash)) {
      throw new Error(`malformed entry: ${JSON.stringify(e)}`);
    }
    if (last !== null && Date.parse(e.hour) !== last + 3_600_000) throw new Error(`hour ${e.hour} does not follow ${new Date(last).toISOString()}`);
    if (e.hash !== (await link(prev, e.hour, e.commitment))) throw new Error(`hour ${e.hour} does not link to the hour before`);
    prev = e.hash;
    last = Date.parse(e.hour);
  }
  return fetched;
}

/** Throws when the newest hour of `chain` is more than three hours later than it should be at `now`. */
export function checkFresh(chain, now) {
  const newest = chain.at(-1);
  if (!newest) throw new Error("the server's chain has no hours");
  if (now - (Date.parse(newest.hour) + LAG_MS) > STALE_MS) throw new Error(`the server's chain has not advanced since ${newest.hour}`);
}

async function main(server, file) {
  const kept = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const fetched = [];
  for (;;) {
    const after = (fetched.at(-1) ?? kept.at(-1))?.hour;
    const url = `${server}/v0/fingerprints${after ? `?after=${encodeURIComponent(after)}` : ""}`;
    const res = await fetch(url, { headers: { "user-agent": "osn-fingerprints/1" } });
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    const page = await res.json();
    if (page.genesis !== GENESIS) throw new Error(`unexpected genesis ${page.genesis}`);
    fetched.push(...page.hours);
    if (!page.more || page.hours.length === 0) break;
  }
  const add = await appendable(kept, fetched);
  checkFresh([...kept, ...add], Date.now());
  mkdirSync(dirname(file), { recursive: true });
  if (add.length) appendFileSync(file, add.map((e) => JSON.stringify({ hour: e.hour, commitment: e.commitment, hash: e.hash }) + "\n").join(""));
  console.log(`${add.length} new hour(s); ${kept.length + add.length} in all`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [server, file] = process.argv.slice(2);
  if (!server || !file) {
    console.error("usage: node tools/fingerprints.mjs <server> <file>");
    process.exit(2);
  }
  await main(server, file).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
