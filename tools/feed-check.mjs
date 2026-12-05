// The feed check for Gate 0 (decision 29): which outcome records' callers the public feed
// heard on that band and mode around the record's time.
//   node tools/feed-check.mjs outcomes.json [capture dir=data/capture] > keys.json
// outcomes.json is what GET /v0/outcomes returns, every page joined into one list. keys.json
// is what `tools/gate0.mjs --confirmed` reads. The capture is read one file at a time.
import { readFileSync, readdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { feedCheck } from "../src/feed-check.ts";
import { attemptKey } from "../src/gate0.ts";

const [outcomesFile, dir = "data/capture"] = process.argv.slice(2);
if (!outcomesFile) {
  console.error("usage: node tools/feed-check.mjs outcomes.json [capture dir] > keys.json");
  process.exit(2);
}

function* spots() {
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".gz")).sort())
    for (const line of gunzipSync(readFileSync(`${dir}/${f}`)).toString().split("\n"))
      if (line) yield JSON.parse(line);
}

const started = Date.now();
const r = feedCheck(JSON.parse(readFileSync(outcomesFile, "utf8")), spots());
console.log(JSON.stringify([...new Set(r.confirmed.map(attemptKey))]));
console.error(
  `${r.checked} calls checked; caller heard for ${r.confirmedCount}; station called heard for ${r.dxHeard}` +
    ` (${((Date.now() - started) / 1000).toFixed(1)} s)`,
);
