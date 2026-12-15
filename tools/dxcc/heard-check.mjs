// Measures the pass behind GET /v0/dxcc/heard (BandStore.dxccHeard, src/band-store.ts) in
// workerd, on the memory the feed bridge holds after 30 minutes of real capture: its CPU, its
// heap under an old-space cap, and what it does to score requests (BandStore.hearsYou) asked in
// the same isolate meanwhile. Fails if workerd runs out of memory or a request fails.
//   node tools/dxcc/heard-check.mjs <repo> <capture dir> <end of the 30 minutes, ISO> <bound MB>
// The capture dir holds <at>.gz rows as tools/fetch-capture.mjs writes them. Each row goes in
// through BandStore.add with the clock at its time, as the bridge hands one on. Score requests
// are then asked one every 5 ms for 20 s, three times: alone; with a pass every second (the
// bridge makes at most one a minute); and with a batch taken every second, which the bridge does
// every 30 s already. Nothing here reaches a server: the rows are served from this process.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { Agent, createServer, get } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { default as workerdPath } from "workerd";
const workerd = typeof workerdPath === "string" ? workerdPath : workerdPath.default;

const [repo, dir, endIso, boundS] = process.argv.slice(2);
const end = Date.parse(endIso), bound = Number(boundS);
if (!repo || !dir || !Number.isFinite(end) || !(bound > 0)) {
  console.error("usage: node tools/dxcc/heard-check.mjs <repo> <capture dir> <end, ISO> <bound MB>");
  process.exit(2);
}
const ats = readdirSync(dir).filter((f) => /^\d+\.gz$/.test(f)).map((f) => Number(f.slice(0, -3))).filter((at) => at > end - 1_800_000 && at <= end).sort((a, b) => a - b);
const rows = createServer((req, res) => res.end(readFileSync(join(dir, `${Number(req.url.slice(1))}.gz`))));
await new Promise((ok) => rows.listen(0, "127.0.0.1", ok));

const tmp = mkdtempSync(join(tmpdir(), "heard-check-"));
writeFileSync(join(tmp, "entry.ts"), `
import { BandStore, gunzipSpots } from ${JSON.stringify(resolve(repo, "src/band-store.ts"))};
import { CURVES } from ${JSON.stringify(resolve(repo, "src/score-curves.ts"))};
let now = 0;
let store: BandStore | undefined;
const rows = { insert: (at: number) => at, oldest: () => undefined, delete: () => {}, totalBytes: () => 0, after: () => undefined };
export default {
  async fetch(req: Request) {
    const u = new URL(req.url), at = Number(u.searchParams.get("at"));
    store ??= new BandStore({ now: () => now, rows, maxBytes: 1e12, onEvent: () => {} });
    if (u.pathname === "/add") {
      const spots = await gunzipSpots(new Uint8Array(await (await fetch("http://127.0.0.1:${rows.address().port}/" + at)).arrayBuffer()));
      now = Math.max(now, at);
      await store.add(spots);
      return Response.json(store.stats());
    }
    if (u.pathname === "/pass") {
      const t = await store.dxccHeard(new Set([1, 2, 3]));
      return Response.json(t.state === "ready" ? { fields: t.fields.size, cells: [...t.fields.values()].reduce((n, f) => n + f.length, 0) } : t);
    }
    return Response.json(await store.hearsYou(CURVES, { call: "Q0TEST", grid: "EN52" }, "20m", "FT8", Array.from({ length: 100 }, (_, i) => "Q" + (i % 10) + "DX")));
  },
};
`);
await build({ entryPoints: [join(tmp, "entry.ts")], bundle: true, format: "esm", outfile: join(tmp, "worker.mjs"), logLevel: "error" });
writeFileSync(join(tmp, "config.capnp"), `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [ (name = "main", worker = (modules = [(name = "worker.mjs", esModule = embed "worker.mjs")], compatibilityDate = "2025-01-01", globalOutbound = "net")),
               (name = "net", network = (allow = ["private", "local"])) ],
  v8Flags = ["--max-old-space-size=${bound}", "--trace-gc"],
  sockets = [ (name = "http", address = "127.0.0.1:0", http = (), service = "main") ]
);
`);
// Port 0: workerd reports the port it was given on its control fd.
const wd = spawn(workerd, ["serve", join(tmp, "config.capnp"), "--control-fd=3"], { stdio: ["ignore", "pipe", "pipe", "pipe"] });
let peak = 0, out = "";
const onGc = (chunk) => {
  out += chunk;
  for (const m of String(chunk).matchAll(/(?:Scavenge|Mark-Compact|Mark-sweep)[^\n]*? ([\d.]+) \([\d.]+\) -> ([\d.]+)/g)) peak = Math.max(peak, Number(m[1]));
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

const agent = new Agent({ keepAlive: true });
const ask = (path) => new Promise((ok, fail) => {
  const t0 = performance.now();
  get({ host: "127.0.0.1", port, path, agent }, (r) => {
    let body = "";
    r.on("data", (c) => (body += c)).on("end", () => (r.statusCode === 200 ? ok({ ms: performance.now() - t0, body }) : fail(new Error(`${path}: ${r.statusCode} ${body}`))));
  }).on("error", fail);
});
/** workerd's CPU so far in ms (Linux ticks of 10 ms), and its resident memory now in MB. */
const cpu = () => {
  const f = readFileSync(`/proc/${wd.pid}/stat`, "utf8").split(") ")[1].split(" ");
  return (Number(f[11]) + Number(f[12])) * 10;
};
const rss = () => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${wd.pid}/status`, "utf8"))[1]) / 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Score requests one every 5 ms for 20 s, with `beside` asked every second: the scores' waits. */
async function scores(name, beside) {
  const waits = [], asked = [], others = [];
  const t0 = performance.now();
  for (let i = 0; performance.now() - t0 < 20_000; i++) {
    asked.push(ask("/score").then((r) => waits.push(r.ms)));
    if (beside && i % 200 === 100) others.push(ask(beside()).then((r) => r.ms));
    await sleep(Math.max(0, t0 + (i + 1) * 5 - performance.now()));
  }
  await Promise.all(asked);
  const own = (await Promise.all(others)).sort((a, b) => a - b);
  waits.sort((a, b) => a - b);
  const at = (p) => waits[Math.min(waits.length - 1, Math.floor(p * waits.length))].toFixed(1);
  console.log(`scores ${name}: ${waits.length} asked, median ${at(0.5)} ms, 99% ${at(0.99)} ms, longest ${at(1)} ms${own.length ? `; ${own.length} beside, median ${own[own.length >> 1].toFixed(1)} ms` : ""}`);
}

let failed = false;
try {
  let held;
  for (const at of ats) held = JSON.parse((await ask(`/add?at=${at}`)).body);
  console.log(`${ats.length} rows to ${new Date(end).toISOString()}: ${held.ringSpots} spots and ${held.names} names held; heap peak while filling ${peak.toFixed(1)} MB`);
  const first = (await ask("/pass")).ms;
  for (let i = 0; i < 20; i++) await ask("/pass"); // compiled, as after some minutes
  peak = 0;
  const c0 = cpu(), r0 = rss(), n = 100;
  let made;
  for (let i = 0; i < n; i++) made = (await ask("/pass")).body;
  console.log(`pass: first ${first.toFixed(1)} ms; then ${((cpu() - c0) / n).toFixed(1)} ms of CPU each over ${n}, ${made}; heap peak ${peak ? `${peak.toFixed(1)} MB` : "no GC"}; resident ${r0.toFixed(0)} to ${rss().toFixed(0)} MB`);
  await scores("alone");
  await scores("with a pass every second", () => "/pass");
  await scores("with a batch every second", () => `/add?at=${ats.at(-1)}`);
} catch (e) {
  failed = true;
  console.error(`FAILED: ${e.message}\n${out.slice(-1500)}`);
}
wd.kill();
rows.close();
agent.destroy();
rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
