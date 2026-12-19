// Runs the DXCC cron's runs (src/dxcc-next.ts) one after another in workerd under a JS heap
// cap, against capture rows on disk, and fails if a run runs out of memory. The bound is V8's
// old-space cap (--max-old-space-size); Workers give an isolate 128 MB in all, so the bound is
// set well under it. Runs are 7 minutes after each quarter, as the trigger is. Each run is the
// Worker's own scheduled handler (src/index.ts) given the DXCC trigger, loaded as the Worker is,
// so whatever the Worker holds from load is held here too. With HOLD_MODELS=1 every model the
// Worker loads on use (the DXCC trees and GET /v0/reach's) is loaded before the first run and
// held, as in an isolate that has already served /v0/reach and run the DXCC step.
//   node tools/dxcc/heap-check.mjs <repo> <capture dir> <first quarter, ISO> <runs> <bound MB> [hours dir]
// The capture dir holds <at>.gz rows as tools/fetch-capture.mjs writes them. From a fresh
// bucket, or, with an hours dir (<end>.json as tools/dxcc/replay.mjs writes them), from a
// bucket holding those hours, ending at or before the first run, as a server that ran all
// along holds them: then a run on the clock hour is the whole hourly step over 7 days of
// hours. Each run's peak is the most heap in use, all spaces, before any of its garbage
// collections (V8's --trace-gc; "no GC" when it had none). CPU is workerd's own, from /proc.
// With STEADY=1 instead (no hours dir), the bucket starts as on a server that has run all
// along: every hour the first run's hourly step reads (inputHours and usualHours of its clock
// hour, src/dxcc.ts) held, each the hour the first run makes itself from the capture, and the
// three quarters before its own kept; so the first run, on the clock hour, makes its hour and
// gives the hour's figures. With STEADY_VARIANTS=<n> the held hours take turns among n
// copies of that hour whose entities are renumbered, so more cells are known (heard in the last
// 7 days) than one hour gives, as on a server whose hours differ.
// The bucket holds an empty removals list; with REMOVE_AT=<run> a made-up station is put on it
// before that run, so the runs from there are the rebuild a removal starts.
// With REBUILD=1 the hourly rebuild runs too, 5 minutes after each run on the clock hour, as its
// trigger has it, under the same bound; with REBUILD=together it runs at the same time as the
// quarter's run after it, in the same isolate, the most the two can hold between them.
// Nothing here reaches a server: the capture and the bucket are served from this process.
import { spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { default as workerdPath } from "workerd";
const workerd = typeof workerdPath === "string" ? workerdPath : workerdPath.default;

const [repo, dir, firstIso, runsS, boundS, hoursDir] = process.argv.slice(2);
const runs = Number(runsS), bound = Number(boundS), Q = 900_000;
if (!repo || !dir || !Number.isFinite(Date.parse(firstIso)) || !(runs > 0) || !(bound > 0)) {
  console.error("usage: node tools/dxcc/heap-check.mjs <repo> <capture dir> <first quarter, ISO> <runs> <bound MB> [hours dir]");
  process.exit(2);
}
const ats = readdirSync(dir).filter((f) => /^\d+\.gz$/.test(f)).map((f) => Number(f.slice(0, -3))).sort((a, b) => a - b);
const bucket = new Map([["removals/v1/cards-withheld.json", Buffer.from(JSON.stringify({ v: 1, at: 0, calls: [] }))]]);
const removeAt = Number(process.env.REMOVE_AT ?? 0);
if (hoursDir) {
  // As the runs would have left them: the hourly files, and the record of them and of the cells heard.
  const D = await loadTs(resolve(repo, "src/dxcc.ts"));
  const first = Date.parse(firstIso);
  const known = new Map(), hours = [];
  for (const f of readdirSync(hoursDir).filter((f) => /^\d+\.json$/.test(f)).sort()) {
    const end = Number(f.slice(0, -5));
    if (end > first || end <= first - 35 * 86_400_000) continue;
    const text = readFileSync(join(hoursDir, f));
    bucket.set(`dxcc/h/${end}.json`, text);
    hours.push(end);
    D.updateKnown(known, D.hourFromJson(JSON.parse(text)));
  }
  D.knownKeys(known, Math.floor(first / 3_600_000) * 3_600_000);
  bucket.set("dxcc/state.json", Buffer.from(JSON.stringify({ v: 1, hours, known: [...known].flat() })));
  console.log(`seeded ${hours.length} hours, ${known.size} known cells`);
}
if (process.env.STEADY === "1" && !hoursDir) {
  const D = await loadTs(resolve(repo, "src/dxcc.ts")), Bn = await loadTs(resolve(repo, "src/bands.ts"));
  const H = 3_600_000, end = Math.floor(Date.parse(firstIso) / H) * H;
  const qs = [];
  for (const qEnd of [end - 3 * Q, end - 2 * Q, end - Q, end]) {
    const q = D.newDxQuarter(qEnd);
    for (const at of ats.filter((a) => a >= qEnd - Q && a < qEnd)) D.addDxRow(q, at, await Bn.rowSpots(readFileSync(join(dir, `${at}.gz`))), new Set());
    qs.push(D.dxQuarterToJson(q));
  }
  for (const q of qs.slice(0, 3)) bucket.set(`dxcc/q/${q.end}.json`, Buffer.from(JSON.stringify(q)));
  const maker = D.hourMaker(end, new Set());
  for (const q of qs) maker.add(q);
  const hour = D.hourToJson(maker.done());
  if (!hour.measured) throw new Error("seed: the first run's hour is not a measure");
  const hours = [...new Set([...D.inputHours(end), ...D.usualHours(end)])].filter((e) => e !== end).sort((a, b) => a - b);
  // Every count but r is keyed by something times 1024 plus the sender's entity, 1 to 1023.
  const renumber = (flat, m) => flat.map((x, i) => (i % 2 ? x : x - (x % 1024) + ((x % 1024) - 1 + m * 211) % 1023 + 1));
  const variants = Math.max(1, Number(process.env.STEADY_VARIANTS ?? 1));
  const known = new Map();
  hours.forEach((e, i) => {
    const m = i % variants, h = m ? { ...hour, end: e, n: renumber(hour.n, m), g: renumber(hour.g, m), ga: renumber(hour.ga, m), fa: renumber(hour.fa, m) } : { ...hour, end: e };
    bucket.set(`dxcc/h/${e}.json`, Buffer.from(JSON.stringify(h)));
    D.updateKnown(known, D.hourFromJson(h));
  });
  D.knownKeys(known, end);
  bucket.set("dxcc/state.json", Buffer.from(JSON.stringify({ v: 1, hours, known: [...known].flat() })));
  console.log(`seeded ${hours.length} hours, ${known.size} known cells`);
}
/** A TypeScript module of the repo under plain Node: its relative imports get their .ts. */
async function loadTs(path) {
  const { register } = await import("node:module");
  register("data:text/javascript," + encodeURIComponent(`export async function resolve(s, c, next) {
    if (/^\\.\\.?\\//.test(s) && !/\\.[a-z]+$/.test(s)) return next(s + ".ts", c);
    return next(s, c);
  }`));
  return import(path);
}

/** The keys the current run stored: what it did, since the scheduled handler returns nothing. */
let puts = [];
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
  if (u.pathname === "/blist") {
    const prefix = u.searchParams.get("prefix"), limit = Number(u.searchParams.get("limit")), cursor = u.searchParams.get("cursor") ?? "";
    const keys = [...bucket.keys()].filter((k) => k.startsWith(prefix) && k > cursor).sort();
    const page = keys.slice(0, Math.min(limit, 1000));
    const truncated = keys.length > page.length;
    return send(200, JSON.stringify({ objects: page.map((key) => ({ key })), truncated, ...(truncated ? { cursor: page.at(-1) } : {}) }));
  }
  if (u.pathname === "/bdel") {
    const parts = [];
    for await (const p of req) parts.push(p);
    for (const key of JSON.parse(Buffer.concat(parts).toString())) bucket.delete(key);
    return send(200);
  }
  const key = decodeURIComponent(u.pathname.slice(3));
  if (req.method === "PUT") {
    const parts = [];
    for await (const p of req) parts.push(p);
    bucket.set(key, Buffer.concat(parts));
    puts.push(key);
    return send(200);
  }
  if (req.method === "DELETE") return bucket.delete(key), send(200);
  return bucket.has(key) ? send(200, bucket.get(key)) : send(404);
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const B = `http://127.0.0.1:${server.address().port}`;

const tmp = mkdtempSync(join(tmpdir(), "dxcc-heap-check-"));
const src = resolve(repo, "src");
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
  async delete(key: string | string[]) { await fetch(B + "/bdel", { method: "POST", body: JSON.stringify([key].flat()) }); },
  async list(o: { prefix: string; limit: number; cursor?: string }) {
    return (await fetch(B + "/blist?prefix=" + encodeURIComponent(o.prefix) + "&limit=" + o.limit + (o.cursor ? "&cursor=" + encodeURIComponent(o.cursor) : ""))).json();
  },
};
const env = { ARCHIVE: bucket, CARDS: bucket, BRIDGE: { getByName: () => capture }, OUTCOMES: { getByName: () => ({ writeCardsWithheld: async () => {} }) } };
export default {
  async fetch(req: Request) {
    const q = new URL(req.url).searchParams, t = Number(q.get("t"));
    if (q.get("rebuild")) return await worker.scheduled({ scheduledTime: t, cron: "12 * * * *" } as any, env as any, {} as any), new Response("ok");
${process.env.HOLD_MODELS === "1" ? `    if (!held.length) held.push(...(await Promise.all((await Promise.all([${["dxcc-model.json", "reach-model.json", "reach-offset-model.json", "bands-reduced-model.json.gz", "dxcc-reduced-model.json.gz", "reach-reduced-model.json.gz", "reach-offset-reduced-model.json.gz"].map((f) => `import(${JSON.stringify(join(src, f))})`).join(", ")}])).map((m: any) => (m.default instanceof ArrayBuffer ? new Response(new Blob([m.default]).stream().pipeThrough(new DecompressionStream("gzip"))).json() : typeof m.default === "string" ? JSON.parse(m.default) : m)))));` : ""}
    await worker.scheduled({ scheduledTime: t, cron: "7,22,37,52 * * * *" } as any, env as any, {} as any);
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

/** The rebuild of the clock hour before `t`: what it made, its time and its most heap. */
async function rebuild(t) {
  const hour = Math.floor(t / 3_600_000) * 3_600_000, started = Date.now(), cpu0 = cpuTicks();
  const before = puts.length;
  const ok = await fetch(`http://127.0.0.1:${port}/?rebuild=1&t=${hour + 12 * 60_000}`).then(async (r) => (r.ok ? true : (console.log(await r.text()), false)), () => false);
  if (!ok) failed = true;
  console.log(`rebuild ${new Date(hour + 12 * 60_000).toISOString()} peak ${gcPeak ? `${gcPeak.toFixed(1)} MB` : "no GC"} cpu ${((cpuTicks() - cpu0) / 100).toFixed(1)} s wall ${((Date.now() - started) / 1000).toFixed(1)} s made ${puts.slice(before).filter((k) => k.startsWith("dxcc/b/")).length} ${ok ? "ok" : "FAILED"}`);
}

let failed = false, t = Date.parse(firstIso) + 7 * 60_000;
for (let i = 1; i <= runs; i++, t += Q) {
  if (i === removeAt) bucket.set("removals/v1/cards-withheld.json", Buffer.from(JSON.stringify({ v: 1, at: 1, calls: ["Q0ZZ"] })));
  gcPeak = 0;
  puts = [];
  const started = Date.now(), cpu0 = cpuTicks();
  const beside = process.env.REBUILD === "together" && Math.floor(t / Q) % 4 === 1 ? rebuild(t) : null;
  let result;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/?t=${t}`);
    // Quarters tallied (each is stored, empty or not), hours made, and the hour's figures if made.
    const last = puts.includes("dxcc/last.json") ? JSON.parse(bucket.get("dxcc/last.json")) : null;
    const asOf = puts.includes("dxcc/next.json") ? JSON.parse(bucket.get("dxcc/next.json")).asOf : null;
    const n = (p) => puts.filter((k) => k.startsWith(p)).length;
    result = r.ok ? JSON.stringify({ quarters: n("dxcc/q/"), made: n("dxcc/h/"), asOf, chances: last?.p.length ?? 0 }) : `HTTP ${r.status} ${await r.text()}`;
    if (!r.ok) failed = true;
  } catch (e) {
    result = `no reply (${e.cause?.code ?? e.message}): out of memory?`;
    failed = true;
  }
  const cpu1 = cpuTicks();
  const cpu = cpu0 !== null && cpu1 !== null ? `cpu ${((cpu1 - cpu0) / 100).toFixed(1)} s` : "cpu ?";
  const sizes = (p) => [...bucket].filter(([k]) => k.startsWith(p)).reduce((n, [, v]) => n + v.length, 0) / 1e6;
  const docs = [...bucket].filter(([k]) => k.startsWith("dxcc/next/"));
  const biggest = docs.reduce((n, [, v]) => Math.max(n, v.length), 0) / 1e3;
  const state = ` state ${sizes("dxcc/state").toFixed(2)} MB, quarters ${sizes("dxcc/q/").toFixed(2)} MB, hours ${sizes("dxcc/h/").toFixed(1)} MB, docs ${docs.length} ${sizes("dxcc/next").toFixed(2)} MB (largest ${biggest.toFixed(0)} kB)`;
  console.log(`run ${i} ${new Date(t).toISOString()} peak ${gcPeak ? `${gcPeak.toFixed(1)} MB` : "no GC"} ${cpu} wall ${((Date.now() - started) / 1000).toFixed(1)} s${state} ${result}`);
  await beside;
  if (process.env.REBUILD === "1" && Math.floor(t / Q) % 4 === 0) gcPeak = 0, puts = [], await rebuild(t);
  if (wd.exitCode !== null) break;
}
wd.kill();
server.close();
rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `FAIL: a run failed under a ${bound} MB heap` : `PASS: every run under a ${bound} MB heap`);
process.exit(failed ? 1 : 0);
