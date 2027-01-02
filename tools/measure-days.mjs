// Size and cost of the last seven days (src/bands-days.ts) on real openings, with the server's own
// functions in Node.
//   node tools/measure-days.mjs <folder of a dataset month>
// Takes the last seven days and one hour of the month's hourly openings (hourly_<month>.csv.gz, with
// coverage_<month>.csv for the hours that are no measure) and makes of each hour a window as the
// server stores it. The dataset has only the FT8 links that are open; a stored window has the others
// heard as well, about three for each open one, so three closed cells are put beside each: they cost
// reading, and never reach the reply. Then, as on a server with an empty document, seven runs of 24
// windows, and after the next hour one run that rolls by one. Each run is a process of its own, and
// its bucket is a folder, so that only what the run holds itself counts as its memory.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

const HOUR = 3_600_000, MB = 1e6;
const file = (dir, key) => join(dir, encodeURIComponent(key));
const say = (o) => process.stdout.write(JSON.stringify(o));

if (process.argv[2] === "--run") await oneRun(process.argv[3], Number(process.argv[4]));
else await main(process.argv[2]);

/** One run of the job: its time, and its memory over what the process had before it. */
async function oneRun(dir, at) {
  const { refreshDays } = await import(join(dir, "server.mjs"));
  let windows = 0, heap = 0;
  const look = () => (heap = Math.max(heap, process.memoryUsage().heapUsed));
  const bucket = {
    async get(key) {
      look();
      if (!existsSync(file(dir, key))) return null;
      if (key.startsWith("bands/w/")) windows++;
      const text = readFileSync(file(dir, key), "utf8");
      return { json: async () => { const v = JSON.parse(text); look(); return v; } };
    },
    async put(key, text) {
      look();
      writeFileSync(file(dir, key), text);
    },
  };
  global.gc();
  const rss = process.memoryUsage().rss, cpu = process.cpuUsage(), t = performance.now();
  await refreshDays(at, { bucket });
  const ms = performance.now() - t, { user, system } = process.cpuUsage(cpu);
  // The process's own highest (Linux): resourceUsage's maxRSS starts at its parent's, which held the month.
  const highest = Number(/VmHWM:\s+(\d+) kB/.exec(readFileSync("/proc/self/status", "utf8"))[1]) * 1024;
  say({ windows, ms, cpu: (user + system) / 1000, heap, grown: highest - rss });
}

async function main(month) {
  const named = (start) => readdirSync(month).find((f) => f.startsWith(start));
  if (!month || !named("hourly_")) {
    console.error("usage: node tools/measure-days.mjs <folder of a dataset month>");
    process.exit(2);
  }
  const { build } = await import("esbuild");
  const src = resolve(fileURLToPath(import.meta.url), "../../src");
  const dir = mkdtempSync(join(tmpdir(), "measure-days-"));
  try {
    writeFileSync(join(dir, "server.ts"), `export { refreshDays, bandsDays, unpackHour } from ${JSON.stringify(join(src, "bands-days.ts"))};
export { wKey } from ${JSON.stringify(join(src, "bands-now.ts"))};
export { NOW_BANDS, cellOf, fieldIndex } from ${JSON.stringify(join(src, "bands.ts"))};`);
    await build({ entryPoints: [join(dir, "server.ts")], bundle: true, format: "esm", platform: "node", outfile: join(dir, "server.mjs"), logLevel: "error" });
    const S = await import(join(dir, "server.mjs"));

    // `hour` is the start of an hour in Unix seconds.
    const full = new Map(readFileSync(join(month, named("coverage_")), "utf8").trim().split("\n").slice(1).map((l) => l.split(",")).map((c) => [Number(c[0]), c.at(-1) === "1"]));
    const hours = [...full.keys()].sort((a, b) => a - b).slice(-169);
    if (hours.length < 169 || hours[168] - hours[0] !== 168 * 3600) throw new Error("the month has no seven days and an hour in a row at its end");
    const open = new Map(hours.map((h) => [h, []]));
    for (const line of gunzipSync(readFileSync(join(month, named("hourly_")))).toString("latin1").split("\n")) {
      const [, hour, band, mode, from, to, , senders, receivers] = line.split(",");
      const cells = open.get(Number(hour)), b = S.NOW_BANDS.indexOf(band);
      if (cells && b >= 0 && mode === "FT8" && from !== "*") cells.push([S.cellOf(b, S.fieldIndex(from), S.fieldIndex(to)), Number(senders), Number(receivers)]);
    }
    let windowBytes = 0;
    for (const [hour, cells] of open) {
      const end = hour * 1000 + HOUR, isOpen = new Set(cells.map(([c]) => c)), all = [];
      for (const [c, s, r] of cells) {
        all.push(c, s, r, 1);
        for (let k = 1, n = 0; n < 3; k++) if (!isOpen.has(c + k)) n++, all.push(c + k, 2, 1, 0);
      }
      const text = JSON.stringify({ end, measured: full.get(hour), cells: all });
      windowBytes = Math.max(windowBytes, text.length);
      writeFileSync(file(dir, S.wKey(end)), text);
    }

    const last = hours[168] * 1000 + HOUR, runs = [];
    for (let i = 0; i < 8; i++) {
      const at = (i < 7 ? last - HOUR : last) + 25 * 60_000;
      const r = JSON.parse(execFileSync(process.execPath, ["--expose-gc", fileURLToPath(import.meta.url), "--run", dir, String(at)], { encoding: "utf8" }));
      runs.push(r);
      console.log(`run ${i + 1}: ${r.windows} windows, ${Math.round(r.ms)} ms (${Math.round(r.cpu)} ms of processor time), heap at most ${(r.heap / MB).toFixed(1)} MB, process grown by ${(r.grown / MB).toFixed(1)} MB`);
    }

    // The reply, and that it holds exactly the openings put in.
    const bucket = { get: async (key) => ({ json: async () => JSON.parse(readFileSync(file(dir, key), "utf8")) }) };
    const cache = { match: async () => undefined, put: async () => {} };
    const t = performance.now();
    const text = await (await S.bandsDays(new URL("https://example.org/v0/bands/days"), { bucket, cache, now: last + 26 * 60_000 })).text();
    const ms = performance.now() - t, body = JSON.parse(text);
    let links = 0;
    hours.slice(1).forEach((h, i) => {
      const got = body.hours[i] === null ? null : JSON.stringify(S.unpackHour(body.hours[i]));
      const want = full.get(h) ? JSON.stringify(open.get(h).map(([c, s, r]) => [c, Math.min(255, s + r)]).sort((a, b) => a[0] - b[0])) : null;
      if (got !== want) throw new Error(`the hour from ${new Date(h * 1000).toISOString()} did not come back as it was put in`);
      links += open.get(h).length;
    });
    const day = (s) => new Date(s * 1000).toISOString().slice(0, 16) + "Z";
    console.log(`${day(body.start)} to ${day(body.asOf)}: ${links} openings, ${body.hours.filter((h) => h === null).length} hours without a measure; the largest window ${(windowBytes / MB).toFixed(2)} MB`);
    console.log(`reply: ${(text.length / MB).toFixed(3)} MB, gzip ${(gzipSync(text).length / MB).toFixed(3)} MB, made in ${Math.round(ms)} ms`);
    const top = (k) => Math.max(...runs.map((r) => r[k]));
    console.log(`one run at most: ${Math.round(top("ms"))} ms, heap ${(top("heap") / MB).toFixed(1)} MB, process grown by ${(top("grown") / MB).toFixed(1)} MB`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
