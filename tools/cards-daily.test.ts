// The report card's unattended daily run, tools/cards-daily.mjs, and its workflow (train 3 of
// decision 170). The run is started as the workflow starts it, a separate process, against
// a stand-in for the bucket's S3-compatible API served here, which checks each request's
// signature. The capture is made up, with Q-prefixed calls; the key is made up too.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { META_KEY, WITHHELD_KEY, cardRoute, shardKey, shardOf } from "../src/cards";
import { authorization } from "./r2.mjs";
import { KEEP_DAYS, fresh } from "./cards-daily.mjs";

const KEY_ID = "Q0KEYIDFORTESTS0000";
const SECRET = "made-up-secret-for-tests-0123456789abcdef";
const BUCKET = "osn-test";
const DAY = "2026-12-05", DAY2 = "2026-12-06";
const START = Date.parse(`${DAY}T00:00:00Z`) / 1000, AS_OF = START + 86400, AS_OF2 = AS_OF + 86400;
const dayPlus = (k: number) => new Date((START + k * 86400) * 1000).toISOString().slice(0, 10);
const CALL = /Q[0-9][A-Z]/;
const work = mkdtempSync(join(tmpdir(), "cards-daily-"));

/** The bucket: keys to bytes, served as path-style S3 with list pagination at 1,000 keys. */
const held = new Map<string, Buffer>();
let requests = 0, badSignatures = 0;
let failPut: (key: string) => boolean = () => false;
let server: Server, endpoint = "";
const xmlEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      requests++;
      const url = new URL(req.url!, "http://x");
      const body = Buffer.concat(chunks);
      const h = req.headers;
      const query = Object.fromEntries(url.searchParams);
      const expected = authorization({
        method: req.method!, path: url.pathname, query, payloadHash: String(h["x-amz-content-sha256"]),
        headers: { host: String(h.host), "x-amz-content-sha256": String(h["x-amz-content-sha256"]), "x-amz-date": String(h["x-amz-date"]) },
        accessKeyId: KEY_ID, secretAccessKey: SECRET, region: "auto", service: "s3", amzDate: String(h["x-amz-date"]),
      });
      if (h.authorization !== expected) {
        badSignatures++;
        return res.writeHead(403).end();
      }
      const prefix = `/${BUCKET}/`;
      if (!url.pathname.startsWith(prefix)) return res.writeHead(404).end();
      const key = url.pathname.slice(prefix.length).split("/").map(decodeURIComponent).join("/");
      if (req.method === "GET" && key === "" && query["list-type"] === "2") {
        const p = query.prefix ?? "", d = query.delimiter;
        const all = [...held.keys()].filter((k) => k.startsWith(p)).sort();
        const keys: string[] = [], prefixes = new Set<string>();
        for (const k of all) {
          const i = d ? k.indexOf(d, p.length) : -1;
          if (i >= 0) prefixes.add(k.slice(0, i + 1));
          else keys.push(k);
        }
        const from = Number(query["continuation-token"] ?? 0), page = keys.slice(from, from + 1000), more = from + 1000 < keys.length;
        const xml = `<?xml version="1.0"?><ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + 1000}</NextContinuationToken>` : ""}${page.map((k) => `<Contents><Key>${xmlEsc(k)}</Key></Contents>`).join("")}${from === 0 ? [...prefixes].map((x) => `<CommonPrefixes><Prefix>${xmlEsc(x)}</Prefix></CommonPrefixes>`).join("") : ""}</ListBucketResult>`;
        return res.writeHead(200, { "content-type": "application/xml" }).end(xml);
      }
      if (req.method === "GET") return held.has(key) ? res.writeHead(200).end(held.get(key)) : res.writeHead(404).end();
      if (req.method === "PUT") {
        if (failPut(key)) return res.writeHead(500).end();
        held.set(key, body);
        return res.writeHead(200).end();
      }
      if (req.method === "DELETE") return held.delete(key), res.writeHead(204).end();
      res.writeHead(405).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => {
  server.close();
  rmSync(work, { recursive: true, force: true });
});

const SECRETS = () => ({ CARDS_R2_ENDPOINT: endpoint, CARDS_R2_ACCESS_KEY_ID: KEY_ID, CARDS_R2_SECRET_ACCESS_KEY: SECRET });
/** The run as the workflow starts it; everything it prints, both streams. */
function run(env: Record<string, string>, args: string[] = []): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    execFile(process.execPath, [resolve("tools/cards-daily.mjs"), ...args], { env: { PATH: process.env.PATH ?? "", CARDS_R2_BUCKET: BUCKET, CARDS_WORK: join(work, "run"), ...env } }, (e, stdout, stderr) =>
      done({ code: e ? Number((e as { code?: number }).code ?? 1) : 0, out: stdout + stderr }),
    );
  });
}
const noLeak = (out: string) => {
  expect(out).not.toMatch(CALL);
  for (const s of [SECRET, KEY_ID, endpoint, String((server.address() as { port: number }).port)]) expect(out).not.toContain(s);
};

// The capture of a day: 30 stations hearing each other, 8 hours, stored under the day it was stored.
const GRIDS = ["FN42", "JO31", "EM12"];
const calls = Array.from({ length: 30 }, (_, i) => `Q${i % 10}${String.fromCharCode(65 + Math.floor(i / 10))}X`);
function capture(start: number) {
  let seed = 3;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let h = 0; h < 8; h++) {
    const rows: string[] = [];
    for (let s = 0; s < calls.length; s++)
      for (let r = 0; r < calls.length; r++)
        if (s !== r && rnd() < 0.5)
          rows.push(JSON.stringify({ sq: 1, freqHz: 14074000, band: "20m", mode: "FT8", snrDb: -10 + (s % 7) - (r % 5), rxTime: start + h * 3600 + 60, senderCall: calls[s], senderGrid: GRIDS[s % 3], senderDxcc: 0, receiverCall: calls[r], receiverGrid: GRIDS[r % 3], receiverDxcc: 0 }));
    const at = (start + h * 3600 + 120) * 1000;
    held.set(`capture/${new Date(at).toISOString().slice(0, 10)}/${at}.gz`, gzipSync(rows.join("\n") + "\n"));
  }
}
const withheld = (list: string[]) => held.set(WITHHELD_KEY, Buffer.from(JSON.stringify({ v: 1, at: START, calls: list })));
const shards = (asOf: number) => new Map([...held].filter(([k]) => k.startsWith(`cards/v1/${asOf}/`)));
const stored = (asOf: number, call: string) => JSON.parse(gunzipSync(held.get(shardKey(asOf, shardOf(call)))!).toString()).stations[call];
/** What the Worker serves from the bucket as it stands. */
async function served(call: string) {
  const bucket = {
    async get(key: string) {
      const v = held.get(key);
      return v ? { arrayBuffer: async () => Uint8Array.from(v).buffer, json: async <T>() => JSON.parse(v.toString()) as T } : null;
    },
  };
  const cache = { match: async () => undefined, put: async () => {} };
  const url = new URL(`https://api.example/v0/stations/${call}/card?band=20m`);
  return (await (await cardRoute(new Request(url), url, { bucket, cache, now: (AS_OF2 + 3600) * 1000 })).json()) as { status: string; asOf: number; bands: unknown[] };
}

describe("promise 1: with no bucket key the run does nothing and says so", () => {
  it("any of the three secrets missing: exit 0, one line naming what is missing, not one request", async () => {
    for (const drop of ["CARDS_R2_ENDPOINT", "CARDS_R2_ACCESS_KEY_ID", "CARDS_R2_SECRET_ACCESS_KEY", "all"]) {
      const env: Record<string, string> = drop === "all" ? {} : SECRETS();
      delete env[drop];
      const before = requests;
      const { code, out } = await run(env);
      expect(code, drop).toBe(0);
      expect(out.trim(), drop).toMatch(/^cards: no bucket key \(CARDS_R2_[A-Z_, 0-9]+ not set\): nothing done$/);
      expect(requests, drop).toBe(before);
    }
  });

  it("the workflow: daily after 00:15Z and by hand, main of the public repository only, read-only token, never two at once, secrets only in the run's step", () => {
    const yml = readFileSync(".github/workflows/cards.yml", "utf8");
    const code = yml.replace(/^\s*#.*$/gm, "");
    expect(code).toMatch(/schedule:\n\s+- cron: "25 0 \* \* \*"/);
    expect(code).toMatch(/workflow_dispatch:/);
    expect(code).not.toMatch(/pull_request|push:/);
    expect(code).toMatch(/permissions:\n\s+contents: read\n/);
    expect(code).not.toMatch(/write/);
    expect(code).toMatch(/concurrency:\n\s+group: cards\n\s+cancel-in-progress: false/);
    expect(code).toMatch(/if: github.repository == 'kd9taw\/open-spotting-network' && github.ref == 'refs\/heads\/main'/);
    expect(code).toMatch(/persist-credentials: false/);
    // Each secret is handed to the run's own step as an environment variable, never put on a command line.
    for (const s of ["CARDS_R2_ENDPOINT", "CARDS_R2_ACCESS_KEY_ID", "CARDS_R2_SECRET_ACCESS_KEY"]) expect(code.match(new RegExp(`secrets\\.${s}\\b`, "g"))).toHaveLength(1);
    expect(code).not.toMatch(/run:.*\$\{\{\s*(secrets|inputs)\./);
    expect(code).not.toMatch(/set -x|echo .*CARDS_R2/);
  });
});

describe("the run, end to end, against the bucket", () => {
  let first = new Map<string, Buffer>();

  it("promises 3 and 6: builds the day, prunes hour tables older than 5 weeks and old card sets, and prints no callsign, secret or endpoint", async () => {
    capture(START);
    // Something in each folder it reads or prunes.
    for (const [k, mode] of [[-(KEEP_DAYS - 1), "FT8"], [-KEEP_DAYS, "FT8"], [-40, "FT4"], [-(KEEP_DAYS - 1), "FT4"]] as const) held.set(`pairs/${mode}/${dayPlus(k)}/00.bin.gz`, Buffer.from("old"));
    for (const k of [2, 3, 4]) held.set(shardKey(AS_OF - k * 86400, "000"), Buffer.from("old"));
    withheld([]);
    const { code, out } = await run({ ...SECRETS(), CARDS_DAY: DAY });
    expect(out).toMatch(/cards: 2026-12-05: in force/);
    expect(code).toBe(0);
    noLeak(out);
    expect(badSignatures).toBe(0);
    expect(JSON.parse(held.get(META_KEY)!.toString()).asOf).toBe(AS_OF);
    first = shards(AS_OF);
    expect(first.size).toBe(4096);
    expect(stored(AS_OF, calls[4]!).status).toMatch(/^(full|thin)$/);
    expect(held.has(`pairs/FT8/${DAY}/00.bin.gz`) && held.has(`pairs/runs/FT8/${DAY}.json`) && held.has(`pairs/figures/FT8/${DAY}.json.gz`) && held.has(`areas/v1/${DAY}.json`)).toBe(true);
    // Promise 3: kept 35 days ending with the day; older gone, nothing newer touched.
    expect(held.has(`pairs/FT8/${dayPlus(-(KEEP_DAYS - 1))}/00.bin.gz`)).toBe(true);
    expect(held.has(`pairs/FT4/${dayPlus(-(KEEP_DAYS - 1))}/00.bin.gz`)).toBe(true);
    expect(held.has(`pairs/FT8/${dayPlus(-KEEP_DAYS)}/00.bin.gz`)).toBe(false);
    expect(held.has(`pairs/FT4/${dayPlus(-40)}/00.bin.gz`)).toBe(false);
    // Card sets: the one in force and the two before it.
    expect(held.has(shardKey(AS_OF - 2 * 86400, "000"))).toBe(true);
    expect(held.has(shardKey(AS_OF - 3 * 86400, "000")) || held.has(shardKey(AS_OF - 4 * 86400, "000"))).toBe(false);
    // The capture is only read.
    expect([...held.keys()].filter((k) => k.startsWith("capture/"))).toHaveLength(8);
  }, 120_000);

  it("a day already in force is not built again unless forced", async () => {
    const before = requests;
    const { code, out } = await run({ ...SECRETS(), CARDS_DAY: DAY });
    expect(code).toBe(0);
    expect(out).toMatch(/2026-12-05: its cards are already in force; nothing to do/);
    expect(requests - before).toBe(1);
  });

  it("promise 2: run again for the same day, every shard is byte for byte the same", async () => {
    const { code, out } = await run({ ...SECRETS(), CARDS_DAY: DAY, CARDS_FORCE: "1" });
    expect(code, out).toBe(0);
    const again = shards(AS_OF);
    expect(again.size).toBe(4096);
    for (const [k, v] of first) expect(again.get(k)!.equals(v), k).toBe(true);
  }, 120_000);

  it("promise 4: a station on the withheld list holds no figures after the next run, and is served withheld", async () => {
    expect((await served(calls[4]!)).bands.length).toBeGreaterThan(0);
    withheld([calls[4]!.toLowerCase() + "/P"]);
    const { code, out } = await run({ ...SECRETS(), CARDS_DAY: DAY, CARDS_FORCE: "1" });
    expect(code, out).toBe(0);
    noLeak(out);
    expect(stored(AS_OF, calls[4]!)).toEqual({ status: "withheld" });
    expect(await served(calls[4]!)).toMatchObject({ status: "withheld", bands: [] });
    expect(stored(AS_OF, calls[5]!).status).toMatch(/^(full|thin)$/);
  }, 120_000);

  it("without the withheld list nothing is built: it fails, and the cards in force stay", async () => {
    const list = held.get(WITHHELD_KEY)!;
    held.delete(WITHHELD_KEY);
    capture(START + 86400);
    const { code, out } = await run({ ...SECRETS(), CARDS_DAY: DAY2 });
    held.set(WITHHELD_KEY, list);
    expect(code).toBe(1);
    expect(out).toMatch(/FAILED at withheld list: no withheld list in the bucket/);
    expect(JSON.parse(held.get(META_KEY)!.toString()).asOf).toBe(AS_OF);
  });

  it("promise 7: an upload that fails part way leaves the day before served, whole; the next run puts the new day in force", async () => {
    let n = 0;
    failPut = (key) => key.startsWith(`cards/v1/${AS_OF2}/`) && ++n > 2000;
    const { code, out } = await run({ ...SECRETS(), CARDS_DAY: DAY2 });
    failPut = () => false;
    expect(code).toBe(1);
    expect(out).toMatch(/FAILED at upload: bucket PUT cards\/v1\/\d+\/[0-9a-f]{3}\.json\.gz: HTTP 500/);
    noLeak(out);
    expect(shards(AS_OF2).size).toBeGreaterThan(0);
    expect(shards(AS_OF2).size).toBeLessThan(4096);
    expect(JSON.parse(held.get(META_KEY)!.toString()).asOf).toBe(AS_OF);
    expect(await served(calls[5]!)).toMatchObject({ asOf: AS_OF });
    expect(await served(calls[4]!)).toMatchObject({ asOf: AS_OF, status: "withheld" });

    const again = await run({ ...SECRETS(), CARDS_DAY: DAY2 });
    expect(again.code, again.out).toBe(0);
    expect(shards(AS_OF2).size).toBe(4096);
    expect(await served(calls[5]!)).toMatchObject({ asOf: AS_OF2 });
    expect(await served(calls[4]!)).toMatchObject({ asOf: AS_OF2, status: "withheld" });
  }, 120_000);

  it("never builds a day older than the one in force", async () => {
    const { code, out } = await run({ ...SECRETS(), CARDS_DAY: DAY, CARDS_FORCE: "1" });
    expect(code).toBe(1);
    expect(out).toMatch(/2026-12-05 is older than the cards in force: not built/);
    expect(JSON.parse(held.get(META_KEY)!.toString()).asOf).toBe(AS_OF2);
  });

  it("a withheld list that cannot be read: it fails, printing no part of it", async () => {
    held.set(WITHHELD_KEY, Buffer.from(`{"calls": ["${calls[6]}"`));
    const { code, out } = await run({ ...SECRETS(), CARDS_DAY: dayPlus(2), CARDS_FORCE: "1" });
    expect(code).toBe(1);
    expect(out).toMatch(/FAILED at withheld list: the withheld list cannot be read/);
    noLeak(out);
  });
});

describe("promise 5 (the alarm): the workflow fails loudly when the cards served are stale", () => {
  let api: Server, origin = "", reply: { status: number; body?: unknown } = { status: 200 };
  beforeAll(async () => {
    api = createServer((req, res) => {
      if (req.url !== "/v0/cards/check") return res.writeHead(404).end();
      res.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify(reply.body ?? {}));
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
  });
  afterAll(() => void api.close());
  const NOW = (AS_OF + 3600) * 1000;

  it("served fresh: passes", async () => {
    reply = { status: 200, body: { v: 1, asOf: AS_OF, stale: false } };
    expect(await fresh(origin, NOW)).toBe(0);
  });
  it("served stale, or older than 36 hours by its asOf: fails", async () => {
    reply = { status: 200, body: { v: 1, asOf: AS_OF, stale: true } };
    expect(await fresh(origin, NOW)).toBe(1);
    reply = { status: 200, body: { v: 1, asOf: AS_OF, stale: false } };
    expect(await fresh(origin, (AS_OF + 36 * 3600 + 1) * 1000)).toBe(1);
  });
  it("no cards served yet (route not deployed, or no run): passes, and says so", async () => {
    for (const status of [404, 503]) {
      reply = { status };
      expect(await fresh(origin, NOW)).toBe(0);
    }
  });
  it("an unreadable proof or no answer at all: fails", async () => {
    reply = { status: 500 };
    expect(await fresh(origin, NOW)).toBe(1);
    expect(await fresh("http://127.0.0.1:9", NOW)).toBe(1);
  });
});
