// Works the inputs kept with score copies (decision 154, src/score-inputs.ts) out again, from the
// capture and the call records, and compares them with what the server kept. The spot inputs go
// through the server's own store (src/band-store.ts), taking the rows up to the newest one the
// live store held and asked at the live request's second; the history through the server's own rule.
//
//   node tools/derive-inputs.mjs scores.jsonl outcomes.jsonl CAPTURE_DIR [--from ISO] [--to ISO]
//
// scores.jsonl and outcomes.jsonl are what GET /v0/scores and GET /v0/outcomes return, one item a
// line. CAPTURE_DIR holds the capture rows as tools/fetch-capture.mjs saves them, and must reach
// two hours back from the first copy. --from and --to take the copies made in [from, to).
// Prints counts only, never a callsign. Exits 1 when anything differs or nothing could be checked.
//
// The history can differ for an honest reason: a record removed, or sent again, since the copy was
// made is not in the records given as the server had it then.
import { createReadStream, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";

// The store's class is TypeScript that plain Node does not run as it is, so it is built first.
// esbuild comes with wrangler, which the package has anyway.
const entry = ["band-store", "gate0", "score-inputs"].map((m) => `export * from "./${m}";`).join("\n");
const built = await build({ stdin: { contents: entry, resolveDir: fileURLToPath(new URL("../src", import.meta.url)) }, bundle: true, write: false, format: "esm", target: "es2022" });
const { BandStore, base, calledBefore, keepInputs } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].contents).toString("base64")}`);

/** What `of` holds for a station, in order: the spots' seven, then the history's three. */
const KEPT = ["ops_snr_med", "ops_near1500_snr", "ops_near1500_n", "dx_heard_me30", "dx_heard_me_snr", "dxs_snr_med", "dxs_n30", "dx_prev_n", "dx_prev_ok", "dx_calls_10m"];
const SPOTS = 7;

const { values, positionals } = parseArgs({ allowPositionals: true, options: { from: { type: "string" }, to: { type: "string" } } });
if (positionals.length !== 3) throw new Error("usage: node tools/derive-inputs.mjs scores.jsonl outcomes.jsonl CAPTURE_DIR [--from ISO] [--to ISO]");
const [scoresFile, outcomesFile, captureDir] = positionals;
const time = (text, otherwise) => {
  const ms = text === undefined ? otherwise : Date.parse(text);
  if (Number.isNaN(ms)) throw new Error(`not a time: ${text}`);
  return ms;
};
const from = time(values.from, -Infinity), to = time(values.to, Infinity);

async function* items(file) {
  for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) if (line) yield JSON.parse(line);
}

const copies = [], windows = {}, histories = {};
let without = 0;
for await (const { at, note } of items(scoresFile)) {
  if (!(at >= from && at < to)) continue;
  if (!note.inputs) { without++; continue; }
  copies.push({ at, call: note.call, band: note.band, kept: note.inputs });
  windows[note.inputs.window] = (windows[note.inputs.window] ?? 0) + 1;
  histories[note.inputs.history] = (histories[note.inputs.history] ?? 0) + 1;
}
const byCalled = new Map();
for await (const { at, record } of items(outcomesFile)) {
  if (record.kind !== "call") continue;
  const dx = base(record.dx);
  (byCalled.get(dx) ?? byCalled.set(dx, []).get(dx)).push({ at, record });
}

const part = (name) => ({ name, checked: 0, differ: 0, inputs: {} });
const spots = part("spots"), history = part("history");
function compare(into, names, want, got) {
  into.checked++;
  const off = names.filter((_, i) => want[i] !== got[i]);
  if (off.length) into.differ++;
  for (const n of off) into.inputs[n] = (into.inputs[n] ?? 0) + 1;
}

const files = readdirSync(captureDir).map((f) => Number(/^(\d+)\.gz$/.exec(f)?.[1])).filter(Boolean).sort((a, b) => a - b);
/** The first file after `at`. */
const after = (at) => {
  let lo = 0, hi = files.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (files[mid] > at) hi = mid;
    else lo = mid + 1;
  }
  return files[lo];
};
const rows = {
  insert: (at) => at, delete() {}, totalBytes: () => 0,
  oldest: () => (files.length ? { at: files[0], bytes: 0 } : undefined),
  after: (at) => {
    const f = after(at);
    return f === undefined ? undefined : { at: f, data: new Uint8Array(readFileSync(join(captureDir, `${f}.gz`))) };
  },
};
let now = 0, tooShort = 0;
const store = new BandStore({ now: () => now, rows, maxBytes: Infinity, onEvent() {} });
// By the row each was answered at: two copies may have been stored in another order.
for (const c of copies.filter((c) => c.kept.window === "ready").sort((a, b) => a.kept.row - b.kept.row || a.kept.at - b.kept.at)) {
  now = c.kept.at * 1000;
  await store.follow(c.kept.row);
  const targets = Object.keys(c.kept.of);
  const got = await store.windowInputs({ at: c.kept.at, call: c.call, band: c.band, targets });
  if (got.state !== "ready") { tooShort++; continue; }
  const { of } = keepInputs(targets, { at: c.kept.at, ...got }, { state: "ready" });
  for (const dx of targets) compare(spots, KEPT.slice(0, SPOTS), c.kept.of[dx], of[dx]);
}
for (const c of copies) {
  if (c.kept.history !== "ready") continue;
  for (const [dx, kept] of Object.entries(c.kept.of)) {
    const { n, ok, n10m } = calledBefore(byCalled.get(dx) ?? [], c.call, c.at);
    compare(history, KEPT.slice(SPOTS), kept.slice(SPOTS), [n, ok, n10m]);
  }
}

const listed = (o) => Object.entries(o).map(([k, n]) => `${k} ${n}`).join(", ") || "none";
console.log(`${copies.length} copies with inputs, ${without} without`);
console.log(`window: ${listed(windows)}; history: ${listed(histories)}`);
if (tooShort) console.log(`${tooShort} copies not checked: the capture given does not reach two hours back from them, or has a hole the server's did not`);
for (const p of [spots, history]) console.log(`${p.name}: ${p.checked} stations checked, ${p.differ} differ${p.differ ? `: ${listed(p.inputs)}` : ""}`);
process.exitCode = spots.differ || history.differ || tooShort || !(spots.checked + history.checked) ? 1 : 0;
