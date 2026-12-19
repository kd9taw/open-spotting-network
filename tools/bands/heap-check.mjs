// Runs the bands-now cron's runs one after another in workerd under a JS heap cap, from a
// fresh bucket, against capture rows on disk, and fails if a run runs out of memory. The
// bound is V8's old-space cap (--max-old-space-size); Workers give an isolate 128 MB in
// all, so the bound is set well under it.
//   node tools/bands/heap-check.mjs <repo> <capture dir> <first run, ISO> <runs> <bound MB> [cards dir]
// Each run is the Worker's own scheduled handler (src/index.ts), loaded as the Worker is, so
// whatever the Worker holds from load is held here too. A run that stores GET /v0/reach's inputs
// (src/reach.ts) has their size printed.
// With HOLD_MODELS=1 every model the Worker loads on use (GET /v0/reach's trees and the DXCC
// trees) is loaded before the first run and held, as in an isolate that has served /v0/reach
// and run the DXCC step.
// With STEADY=1 each run starts as on a server that has run all along: before it, every window
// it reads (src/bands-now.ts's windowEnds) is put in the bucket, if not there yet, as the window
// the run itself makes from its own hour, and the quarters the run before it kept (the run's
// own hour's first three) likewise. So no window is built, the model gives every cell a next
// figure, and only the newest quarters are read from the capture.
// With PUT_LOG=<file> every write and deletion is a line there, in order (what was written by its
// SHA-256 and length), so two trees' runs can be compared with cmp.
// The capture dir holds <at>.gz rows as tools/fetch-capture.mjs writes them. With a cards dir
// (files named by their key, URI-encoded: the frozen offsets, and a provisional state if any),
// the provisional figures that follow the bands run have offsets to work from; without one they
// find none and stop at once, as on a server before its first daily run. Each run's
// peak is the most heap in use, all spaces, before any of its garbage collections (V8's
// --trace-gc; "no GC" when it had none): it includes the young generation, which the
// old-space cap does not. CPU is workerd's own, from /proc where there is one.
// Nothing here reaches a server: the capture and the bucket are served from this process.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { default as workerdPath } from "workerd";
const workerd = typeof workerdPath === "string" ? workerdPath : workerdPath.default;

const [repo, dir, firstIso, runsS, boundS, cardsDir] = process.argv.slice(2);
const runs = Number(runsS), bound = Number(boundS), Q = 900_000;
if (!repo || !dir || !Number.isFinite(Date.parse(firstIso)) || !(runs > 0) || !(bound > 0)) {
  console.error("usage: node tools/bands/heap-check.mjs <repo> <capture dir> <first run, ISO> <runs> <bound MB>");
  process.exit(2);
}
const ats = readdirSync(dir).filter((f) => /^\d+\.gz$/.test(f)).map((f) => Number(f.slice(0, -3))).sort((a, b) => a - b);
const bucket = new Map();
if (cardsDir) for (const f of readdirSync(cardsDir)) bucket.set(decodeURIComponent(f), readFileSync(join(cardsDir, f)));
const STATE = "cards/v1/provisional-state.json";

/** The server's own functions under Node, bundled, for STEADY=1. */
async function serverFns() {
  const out = mkdtempSync(join(tmpdir(), "heap-check-seed-"));
  writeFileSync(join(out, "seed.ts"), `export { windowEnds } from ${JSON.stringify(resolve(repo, "src/bands-now.ts"))};
export { newQuarter, addRow, rowSpots, windowOf, windowToJson, quarterToJson } from ${JSON.stringify(resolve(repo, "src/bands.ts"))};`);
  await build({ entryPoints: [join(out, "seed.ts")], bundle: true, format: "esm", platform: "node", outfile: join(out, "seed.mjs"), logLevel: "error" });
  const fns = await import(join(out, "seed.mjs"));
  rmSync(out, { recursive: true, force: true });
  return fns;
}
const S = process.env.STEADY === "1" ? await serverFns() : null;
const quarters = new Map();
/** The quarter ending at `end` from the capture on disk, as the server tallies it. */
async function quarterAt(end) {
  if (!quarters.has(end)) {
    const q = S.newQuarter(end);
    for (const at of ats.filter((a) => a >= end - Q && a < end)) S.addRow(q, at, await S.rowSpots(readFileSync(join(dir, `${at}.gz`))));
    quarters.set(end, S.quarterToJson(q));
  }
  return quarters.get(end);
}
/** Before the run at `now`: the windows it reads and the quarters the last run kept, where missing. */
async function seed(now) {
  for (const end of [now - 4 * Q, now - 3 * Q, now - 2 * Q]) {
    const key = `bands/q/${end}.json`;
    if (!bucket.has(key)) bucket.set(key, Buffer.from(JSON.stringify(await quarterAt(end))));
  }
  const own = JSON.stringify(S.windowToJson(S.windowOf(now, await Promise.all([3, 2, 1, 0].map((k) => quarterAt(now - k * Q))))));
  const rest = own.slice(own.indexOf(","));
  if (!own.startsWith(`{"end":${now},`)) throw new Error("seed: a window's JSON no longer starts with its end");
  for (const end of S.windowEnds(now)) {
    const key = `bands/w/${end}.json`;
    if (end !== now && !bucket.has(key)) bucket.set(key, Buffer.from(`{"end":${end}${rest}`));
  }
  for (const end of [...quarters.keys()]) if (end < now - 4 * Q) quarters.delete(end);
}

const log = (line) => process.env.PUT_LOG && appendFileSync(process.env.PUT_LOG, `${line}\n`);
const server = createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  const send = (code, body = "") => res.writeHead(code, { "content-length": Buffer.byteLength(body) }).end(body);
  if (u.pathname === "/list") {
    const after = Number(u.searchParams.get("after")), limit = Number(u.searchParams.get("limit"));
    let lo = 0, hi = ats.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (ats[m] <= after) lo = m + 1; else hi = m; }
    return send(200, JSON.stringify(ats.slice(lo, lo + limit).map((at) => ({ at }))));
  }
  if (u.pathname.startsWith("/c/")) return send(200, readFileSync(join(dir, `${u.pathname.slice(3)}.gz`)));
  const key = decodeURIComponent(u.pathname.slice(3));
  if (req.method === "PUT") {
    const parts = [];
    for await (const p of req) parts.push(p);
    const body = Buffer.concat(parts);
    bucket.set(key, body);
    log(`put ${key} ${createHash("sha256").update(body).digest("hex")} ${body.length}`);
    return send(200);
  }
  if (req.method === "DELETE") return log(`delete ${key}`), bucket.delete(key), send(200);
  return bucket.has(key) ? send(200, bucket.get(key)) : send(404);
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const B = `http://127.0.0.1:${server.address().port}`;

const tmp = mkdtempSync(join(tmpdir(), "heap-check-"));
const src = resolve(repo, "src");
// The Worker itself (src/index.ts), so that whatever it loads at load is held here as in every
// isolate, and its own scheduled handler: the bands run, then the provisional figures.
writeFileSync(join(tmp, "entry.ts"), `
import worker from ${JSON.stringify(join(src, "index.ts"))};
const held: unknown[] = [];
const B = ${JSON.stringify(B)};
const capture = {
  async captureList(after: number, limit: number) { return (await fetch(B + "/list?after=" + after + "&limit=" + limit)).json(); },
  async captureGet(at: number) { const r = await fetch(B + "/c/" + at); return r.ok ? new Uint8Array(await r.arrayBuffer()) : null; },
};
const k = (key: string) => B + "/b/" + encodeURIComponent(key);
const bucket = {
  async get(key: string) { const r = await fetch(k(key)); if (!r.ok) return null; return { json: <T>() => r.json() as Promise<T>, arrayBuffer: () => r.arrayBuffer() }; },
  async put(key: string, v: string) { await fetch(k(key), { method: "PUT", body: v }); },
  async delete(key: string) { await fetch(k(key), { method: "DELETE" }); },
};
const env = { ARCHIVE: bucket, CARDS: bucket, BRIDGE: { getByName: () => capture }, OUTCOMES: { getByName: () => ({ writeCardsWithheld: async () => {} }) } };
export default {
  async fetch(req: Request) {
    const t = Number(new URL(req.url).searchParams.get("t"));
${process.env.HOLD_MODELS === "1" ? `    if (!held.length) held.push(...(await Promise.all((await Promise.all([${["dxcc-model.json", "reach-model.json", "reach-offset-model.json", "bands-reduced-model.json.gz", "dxcc-reduced-model.json.gz", "reach-reduced-model.json.gz", "reach-offset-reduced-model.json.gz"].map((f) => `import(${JSON.stringify(join(src, f))})`).join(", ")}])).map((m: any) => (m.default instanceof ArrayBuffer ? new Response(new Blob([m.default]).stream().pipeThrough(new DecompressionStream("gzip"))).json() : typeof m.default === "string" ? JSON.parse(m.default) : m)))));` : ""}
    await worker.scheduled({ scheduledTime: t, cron: "*/15 * * * *" } as any, env as any, {} as any);
    return new Response("ok");
  },
};
`);
// As wrangler ships them: each file wrangler.jsonc's rules make a Text module (the DXCC trees) or a
// Data module (the reduced forecasts') is a module of its own here too, not part of the script.
const config = JSON.parse(readFileSync(resolve(repo, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
const named = (type) => (config.rules ?? []).filter((r) => r.type === type).flatMap((r) => r.globs.map((g) => g.replace(/^\*\*\//, "")));
const texts = named("Text"), datas = named("Data");
const asModule = { name: "own-modules", setup(b) { b.onResolve({ filter: /\.json(\.gz)?$/ }, (a) => ([...texts, ...datas].includes(a.path.split("/").pop()) ? { path: `./${a.path.split("/").pop()}`, external: true } : undefined)); } };
for (const f of [...texts, ...datas]) copyFileSync(join(src, f), join(tmp, f));
// The call rules' .wasm (src/past-calls.ts) is imported only when past calls are worked out,
// which this check never does: left out of the bundle.
await build({ entryPoints: [join(tmp, "entry.ts")], bundle: true, format: "esm", external: ["cloudflare:*", "*.wasm"], plugins: [asModule], outfile: join(tmp, "worker.mjs"), logLevel: "error" });
writeFileSync(join(tmp, "config.capnp"), `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [ (name = "main", worker = (modules = [(name = "worker.mjs", esModule = embed "worker.mjs")${texts.map((f) => `, (name = "${f}", text = embed "${f}")`).join("")}${datas.map((f) => `, (name = "${f}", data = embed "${f}")`).join("")}], compatibilityDate = "2025-01-01", globalOutbound = "net")),
               (name = "net", network = (allow = ["private", "local"])) ],
  v8Flags = ["--max-old-space-size=${bound}", "--trace-gc"],
  sockets = [ (name = "http", address = "127.0.0.1:0", http = (), service = "main") ]
);
`);

// Port 0: workerd reports the port it was given on its control fd.
const wd = spawn(workerd, ["serve", join(tmp, "config.capnp"), "--control-fd=3"], { stdio: ["ignore", "pipe", "pipe", "pipe"] });
let gcPeak = 0, out = "";
const onGc = (chunk) => {
  out += chunk;
  for (const m of String(chunk).matchAll(/(?:Scavenge|Mark-Compact|Mark-sweep)[^\n]*? ([\d.]+) \([\d.]+\) -> ([\d.]+)/g)) gcPeak = Math.max(gcPeak, Number(m[1]));
};
wd.stdout.on("data", onGc);
wd.stderr.on("data", onGc);
const port = await new Promise((ok, fail) => {
  let buf = "";
  wd.stdio[3].on("data", (c) => {
    buf += c;
    const m = buf.match(/"port":(\d+)/);
    if (m) ok(Number(m[1]));
  });
  wd.on("exit", (code) => fail(new Error(`workerd exited ${code} before listening:\n${out.slice(-2000)}`)));
});

/** workerd's user and system CPU so far, in ticks of 10 ms (Linux), or null. */
function cpuTicks() {
  try {
    const f = readFileSync(`/proc/${wd.pid}/stat`, "utf8").split(") ")[1].split(" ");
    return Number(f[11]) + Number(f[12]);
  } catch {
    return null;
  }
}

let failed = false, t = Date.parse(firstIso) + 1_000;
for (let i = 1; i <= runs; i++, t += Q) {
  if (S) await seed(Math.floor(t / Q) * Q);
  gcPeak = 0;
  const started = Date.now(), cpu0 = cpuTicks();
  let result;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/?t=${t}`);
    // What the run stored: bands/now.json's cells, and how many have a next-hour figure.
    const cells = r.ok && (await r.text(), JSON.parse(bucket.get("bands/now.json") ?? "{}").cells);
    result = cells ? JSON.stringify({ cells: cells.length, next: cells.filter((c) => c[2] !== null).length }) : `HTTP ${r.status}`;
    if (!r.ok) failed = true;
  } catch (e) {
    result = `no reply (${e.cause?.code ?? e.message}): out of memory?`;
    failed = true;
  }
  const cpu1 = cpuTicks();
  const cpu = cpu0 !== null && cpu1 !== null ? `cpu ${((cpu1 - cpu0) / 100).toFixed(1)} s` : "cpu ?";
  const state = cardsDir ? ` state ${((bucket.get(STATE)?.length ?? 0) / 1e6).toFixed(2)} MB` : "";
  // The reach step's inputs (src/reach.ts), stored by the same run after bands/now.json.
  const reach = bucket.get(`reach/in/${Math.floor(t / Q) * Q / 1000}.json`);
  console.log(`run ${i} ${new Date(t).toISOString()} peak ${gcPeak ? `${gcPeak.toFixed(1)} MB` : "no GC"} ${cpu} wall ${((Date.now() - started) / 1000).toFixed(1)} s reach ${reach ? `${(reach.length / 1e3).toFixed(0)} KB` : "none"}${state} ${result}`);
  if (wd.exitCode !== null) break;
}
wd.kill();
server.close();
rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `FAIL: a run failed under a ${bound} MB heap` : `PASS: every run under a ${bound} MB heap`);
process.exit(failed ? 1 : 0);
