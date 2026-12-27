// The report card's unattended daily run, tools/cards-daily.mjs, and its workflow (train 3 of
// decision 170). The run is started as the workflow starts it, a separate process, against
// a stand-in for the bucket's S3-compatible API served here, which checks each request's
// signature. The capture is made up, with Q-prefixed calls; the key is made up too.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { META_KEY, TEXT, WITHHELD_KEY, cardRoute, frozenKey, shardKey, shardOf } from "../src/cards";
import { PROVISIONAL_KEY, STATE_KEY, readFrozen } from "../src/provisional";
import { authorization, r2Store } from "./r2.mjs";
import { KEEP_DAYS, fresh } from "./cards-daily.mjs";
import { rbnTsv } from "./rbn-summaries.mjs";

// Two buckets as the run sees them: the capture's, which its key may only read, and the
// cards' own. Each key is made up.
const CARDS_KEY = { id: "Q0CARDSKEYFORTESTS0", secret: "made-up-cards-secret-for-tests-0123456789" };
const CAPTURE_KEY = { id: "Q0CAPTUREKEYFORTEST", secret: "made-up-capture-secret-for-tests-987654" };
const CAP = "osn-capture", CRD = "osn-cards";
const DAY = "2026-12-05", DAY2 = "2026-12-06";
const START = Date.parse(`${DAY}T00:00:00Z`) / 1000, AS_OF = START + 86400, AS_OF2 = AS_OF + 86400;
const dayPlus = (k: number) => new Date((START + k * 86400) * 1000).toISOString().slice(0, 10);
const CALL = /Q[0-9][A-Z]/;
const work = mkdtempSync(join(tmpdir(), "cards-daily-"));

/** Each bucket: keys to bytes, served as path-style S3 with list pagination at 1,000 keys. */
const buckets: Record<string, Map<string, Buffer>> = { [CAP]: new Map(), [CRD]: new Map() };
const capHeld = buckets[CAP]!, held = buckets[CRD]!;
/** Every request: its bucket, method, key and the key id that signed it. */
const log: { bucket: string; method: string; key: string; keyId: string }[] = [];
/** Every PUT's body as sent, whether it was taken or refused. */
const attempted = new Map<string, Buffer>();
/** The last PUT's headers. */
let putHeaders: IncomingHttpHeaders = {};
let badSignatures = 0;
let failPut: (key: string) => boolean = () => false;
let server: Server, endpoint = "";
const xmlEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url!, "http://x");
      const body = Buffer.concat(chunks);
      const h = req.headers;
      const query = Object.fromEntries(url.searchParams);
      const keyId = /Credential=([^/]+)\//.exec(String(h.authorization))?.[1] ?? "";
      const k = [CARDS_KEY, CAPTURE_KEY].find((x) => x.id === keyId);
      const expected = k && authorization({
        method: req.method!, path: url.pathname, query, payloadHash: String(h["x-amz-content-sha256"]),
        headers: Object.fromEntries((/SignedHeaders=([^,]+)/.exec(String(h.authorization))?.[1] ?? "").split(";").map((n) => [n, String(h[n])])),
        accessKeyId: k.id, secretAccessKey: k.secret, region: "auto", service: "s3", amzDate: String(h["x-amz-date"]),
      });
      if (!k || h.authorization !== expected) {
        badSignatures++;
        return res.writeHead(403).end();
      }
      const name = url.pathname.split("/")[1]!;
      const store = buckets[name];
      const key = url.pathname.slice(name.length + 2).split("/").map(decodeURIComponent).join("/");
      log.push({ bucket: name, method: req.method!, key, keyId });
      // As the owner makes them: the capture key reads the capture bucket only; the cards key holds the cards' bucket only.
      const allowed = k === CAPTURE_KEY ? name === CAP && req.method === "GET" : name === CRD;
      if (!store || !allowed) return res.writeHead(403).end();
      if (req.method === "GET" && key === "" && query["list-type"] === "2") {
        const p = query.prefix ?? "", d = query.delimiter;
        const all = [...store.keys()].filter((x) => x.startsWith(p)).sort();
        const keys: string[] = [], prefixes = new Set<string>();
        for (const x of all) {
          const i = d ? x.indexOf(d, p.length) : -1;
          if (i >= 0) prefixes.add(x.slice(0, i + 1));
          else keys.push(x);
        }
        const from = Number(query["continuation-token"] ?? 0), page = keys.slice(from, from + 1000), more = from + 1000 < keys.length;
        const xml = `<?xml version="1.0"?><ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + 1000}</NextContinuationToken>` : ""}${page.map((x) => `<Contents><Key>${xmlEsc(x)}</Key></Contents>`).join("")}${from === 0 ? [...prefixes].map((x) => `<CommonPrefixes><Prefix>${xmlEsc(x)}</Prefix></CommonPrefixes>`).join("") : ""}</ListBucketResult>`;
        return res.writeHead(200, { "content-type": "application/xml" }).end(xml);
      }
      if (req.method === "GET") return store.has(key) ? res.writeHead(200).end(store.get(key)) : res.writeHead(404).end();
      if (req.method === "PUT") {
        attempted.set(key, body);
        putHeaders = h;
        if (failPut(key)) return res.writeHead(500).end();
        if (key === "locked-test") return res.writeHead(409).end("<?xml version=\"1.0\"?><Error><Code>ObjectLockedByBucketPolicy</Code><Message>x</Message></Error>");
        store.set(key, body);
        return res.writeHead(200).end();
      }
      if (req.method === "DELETE") return store.delete(key), res.writeHead(204).end();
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

const SECRETS = (): Record<string, string> => ({
  CARDS_R2_ENDPOINT: endpoint, CARDS_R2_ACCESS_KEY_ID: CARDS_KEY.id, CARDS_R2_SECRET_ACCESS_KEY: CARDS_KEY.secret,
  CAPTURE_R2_ACCESS_KEY_ID: CAPTURE_KEY.id, CAPTURE_R2_SECRET_ACCESS_KEY: CAPTURE_KEY.secret,
});
const NAMES = ["CARDS_R2_ENDPOINT", "CARDS_R2_ACCESS_KEY_ID", "CARDS_R2_SECRET_ACCESS_KEY", "CAPTURE_R2_ACCESS_KEY_ID", "CAPTURE_R2_SECRET_ACCESS_KEY"];
/** The run as the workflow starts it; everything it prints, both streams. */
function run(env: Record<string, string>, args: string[] = []): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    execFile(process.execPath, [resolve("tools/cards-daily.mjs"), ...args], { env: { PATH: process.env.PATH ?? "", CARDS_WORK: join(work, "run"), ...env } }, (e, stdout, stderr) =>
      done({ code: e ? Number((e as { code?: number }).code ?? 1) : 0, out: stdout + stderr }),
    );
  });
}
const noLeak = (out: string) => {
  expect(out).not.toMatch(CALL);
  for (const s of [CARDS_KEY.id, CARDS_KEY.secret, CAPTURE_KEY.id, CAPTURE_KEY.secret, endpoint, String((server.address() as { port: number }).port)]) expect(out).not.toContain(s);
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
    capHeld.set(`capture/${new Date(at).toISOString().slice(0, 10)}/${at}.gz`, gzipSync(rows.join("\n") + "\n"));
  }
}
const withheld = (list: string[]) => capHeld.set(WITHHELD_KEY, Buffer.from(JSON.stringify({ v: 1, at: START, calls: list })));
const metaSet = () => JSON.parse(held.get(META_KEY)!.toString()) as { asOf: number; set: string };
/** The shards of the set in force, by shard name. */
const shards = (set = metaSet().set) => new Map([...held].filter(([k]) => k.startsWith(`cards/v1/${set}/`)).map(([k, v]) => [k.slice(-11, -8), v]));
const stored = (call: string) => JSON.parse(gunzipSync(held.get(shardKey(metaSet().set, shardOf(call)))!).toString()).stations[call];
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
  it("any of the five secrets missing: exit 0, one line naming what is missing, not one request", async () => {
    for (const drop of [...NAMES, "all"]) {
      const env = drop === "all" ? {} : SECRETS();
      delete env[drop];
      const before = log.length;
      const { code, out } = await run(env);
      expect(code, drop).toBe(0);
      expect(out.trim(), drop).toMatch(/^cards: no bucket key \((CARDS|CAPTURE)_R2_[A-Z_, 0-9]+ not set\): nothing done$/);
      if (drop !== "all") expect(out, drop).toContain(drop);
      expect(log.length, drop).toBe(before);
    }
  });

  it("the workflow: daily after 00:15Z and by hand, main of the public repository only, in the cards environment, read-only token, actions pinned, never two at once, secrets only in steps' environments", () => {
    const yml = readFileSync(".github/workflows/cards.yml", "utf8");
    const code = yml.replace(/^\s*#.*$/gm, "");
    expect(code).toMatch(/schedule:\n\s+- cron: "25 0 \* \* \*"/);
    expect(code).toMatch(/workflow_dispatch:/);
    expect(code).not.toMatch(/pull_request|push:/);
    expect(code).toMatch(/permissions:\n\s+contents: read\n/);
    expect(code).not.toMatch(/write/);
    expect(code).toMatch(/concurrency:\n\s+group: cards\n\s+cancel-in-progress: false/);
    expect(code).toMatch(/if: github.repository == 'kd9taw\/open-spotting-network' && github.ref == 'refs\/heads\/main'/);
    // The owner's call (2026-12-13): the secrets are the cards environment's, which only main may use.
    expect(code).toMatch(/\n    environment: cards\n/);
    expect(code).toMatch(/persist-credentials: false/);
    // Every action at a full commit, its version beside it.
    const uses = [...yml.matchAll(/uses: (\S+)(.*)$/gm)];
    expect(uses.map((u) => u[1]!.split("@")[0])).toEqual(["actions/checkout", "actions/setup-node"]);
    for (const u of uses) {
      expect(u[1], u[0]).toMatch(/@[0-9a-f]{40}$/);
      expect(u[2], u[0]).toMatch(/^ # v\d/);
    }
    // The run's step gets all five, the alarm's the cards' three; each only as an environment variable, never on a command line.
    for (const s of NAMES) expect(code.match(new RegExp(`\\$\\{\\{ secrets\\.${s} \\}\\}`, "g")), s).toHaveLength(s.startsWith("CARDS_") ? 2 : 1);
    expect(code).not.toMatch(/run:.*\$\{\{\s*(secrets|inputs)\./);
    expect(code).not.toMatch(/set -x|echo .*_R2/);
    // What the owner sets up, in the header: the environment, its branch rule and each secret.
    const header = yml.slice(0, yml.indexOf("\nname:"));
    expect(header).toMatch(/environment named `cards`/);
    expect(header).toMatch(/deployment branch.*`main`/s);
    for (const s of NAMES) expect(header, s).toContain(s);
    expect(header).toMatch(/osn-cards/);
    expect(header).toMatch(/read.only/i);
  });
});

describe("the run, end to end, against the two buckets", () => {
  let first = new Map<string, Buffer>();
  const PARTIAL = dayPlus(-2);

  it("promises 3 and 6: builds the day, prunes hour tables older than 5 weeks and old card sets, and prints no callsign, secret or endpoint", async () => {
    capture(START);
    // Something in each folder it reads or prunes.
    for (const [k, mode] of [[-(KEEP_DAYS - 1), "FT8"], [-KEEP_DAYS, "FT8"], [-40, "FT4"], [-(KEEP_DAYS - 1), "FT4"]] as const) held.set(`pairs/${mode}/${dayPlus(k)}/00.bin.gz`, Buffer.from("old"));
    for (const k of [2, 3, 4]) held.set(shardKey(AS_OF - k * 86400, "000"), Buffer.from("old"));
    // A day of the 7 before, stopped part way (no done marker) and with no capture left to build it from.
    held.set(`pairs/FT8/${PARTIAL}/05.bin.gz`, Buffer.from("partial"));
    withheld([]);
    // The cron's provisional figures as of the run (fix 2): three of the day's stations, newcomers to the run before.
    const prov = { v: 1, asOf: AS_OF + 600, stations: Object.fromEntries(calls.slice(0, 3).map((c) => [c, { FT8: { "20m": { db: 0, pairHours: 20, receivers: 30, early: { pm: 2.5, show: false } } } }])), run: START };
    held.set(PROVISIONAL_KEY, Buffer.from(JSON.stringify(prov)));
    held.set(STATE_KEY, Buffer.from("{}"));
    const { code, out } = await run({ ...SECRETS(), CARDS_DAY: DAY });
    expect(out).toMatch(/cards: 2026-12-05: in force/);
    expect(code).toBe(0);
    noLeak(out);
    expect(badSignatures).toBe(0);
    expect(metaSet().asOf).toBe(AS_OF);
    expect(metaSet().set).toMatch(new RegExp(`^${AS_OF}-\\d+$`));
    first = shards();
    expect(first.size).toBe(4096);
    expect(stored(calls[4]!).status).toMatch(/^(full|thin)$/);
    expect(held.has(`pairs/FT8/${DAY}/00.bin.gz`) && held.has(`pairs/runs/FT8/${DAY}.json`) && held.has(`pairs/figures/FT8/${DAY}.json.gz`) && held.has(`areas/v1/${DAY}.json`)).toBe(true);
    // The day's hour tables are marked whole, each mode.
    expect(held.has(`pairs/FT8/${DAY}/done.json`) && held.has(`pairs/FT4/${DAY}/done.json`)).toBe(true);
    // The partial day is missing: not read, and said so.
    expect(out).toContain(`${PARTIAL}: incomplete and no capture to build it from: left out`);
    expect(log.some((l) => l.method === "GET" && l.key === `pairs/FT8/${PARTIAL}/05.bin.gz`)).toBe(false);
    // Promise 3: kept 35 days ending with the day; older gone, nothing newer touched.
    expect(held.has(`pairs/FT8/${dayPlus(-(KEEP_DAYS - 1))}/00.bin.gz`)).toBe(true);
    expect(held.has(`pairs/FT4/${dayPlus(-(KEEP_DAYS - 1))}/00.bin.gz`)).toBe(true);
    expect(held.has(`pairs/FT8/${dayPlus(-KEEP_DAYS)}/00.bin.gz`)).toBe(false);
    expect(held.has(`pairs/FT4/${dayPlus(-40)}/00.bin.gz`)).toBe(false);
    // Card sets: those of the day in force and the two before it.
    expect(held.has(shardKey(AS_OF - 2 * 86400, "000"))).toBe(true);
    expect(held.has(shardKey(AS_OF - 3 * 86400, "000")) || held.has(shardKey(AS_OF - 4 * 86400, "000"))).toBe(false);
    // The capture is only read, and the run's outputs are in the cards' bucket alone.
    expect([...capHeld.keys()].filter((k) => k.startsWith("capture/"))).toHaveLength(8);
    expect([...capHeld.keys()].filter((k) => !k.startsWith("capture/"))).toEqual([WITHHELD_KEY]);
    // Fix 4 (a): each mode's frozen offsets at their fixed key, written after the meta file that puts the set in force.
    const puts = log.filter((l) => l.bucket === CRD && l.method === "PUT").map((l) => l.key);
    for (const mode of ["FT8", "FT4"]) {
      expect(puts.indexOf(frozenKey(mode)), mode).toBeGreaterThan(puts.indexOf(META_KEY));
      expect(readFrozen(new Uint8Array(held.get(frozenKey(mode))!)).header).toMatchObject({ mode, asOf: AS_OF });
    }
    // Fix 2: the provisional figures were read and judged against the day's figures, kept with the run's items.
    expect(log.some((l) => l.method === "GET" && l.key === PROVISIONAL_KEY && l.keyId === CARDS_KEY.id)).toBe(true);
    expect(JSON.parse(held.get(`pairs/runs/FT8/${DAY}.json`)!.toString()).provisional[1]).toMatchObject({ n: 3 });
    expect(readFrozen(new Uint8Array(held.get(frozenKey("FT8"))!)).header.provisionalHeld).toEqual([TEXT.tooFew, TEXT.tooFew]);
    // Early figures: the log gives counts, and those the cron held are kept for the run 7 days later.
    expect(out).toContain("cards: FT8 early figures: first day 15-29 none dB, none inside, of 0 (shown, by the study's cases); 30+ none dB, none inside, of 0 (shown, by the study's cases); daily 15-29 none dB, none inside, of 0 (shown, by the study's cases); 30+ none dB, none inside, of 0 (shown, by the study's cases)");
    expect(Object.keys(JSON.parse(gunzipSync(held.get(`pairs/figures/FT8/${DAY}.json.gz`)!).toString()).early).sort()).toEqual(calls.slice(0, 3).sort());
    // They cost no read of their own.
    expect(log.filter((l) => l.method === "GET" && /early/.test(l.key))).toEqual([]);
    // Fix 4 (c): the prune leaves the frozen offsets and the cron's files alone.
    expect(log.filter((l) => l.method === "DELETE" && /^cards\/v1\/(frozen\/|provisional)/.test(l.key))).toEqual([]);
    expect(held.has(PROVISIONAL_KEY) && held.has(STATE_KEY) && held.has(frozenKey("FT8")) && held.has(frozenKey("FT4"))).toBe(true);
  }, 120_000);

  it("a day already in force is not built again unless forced", async () => {
    const before = log.length;
    const { code, out } = await run({ ...SECRETS(), CARDS_DAY: DAY, RBN_CHECK: "on" });
    expect(code).toBe(0);
    expect(out).toMatch(/2026-12-05: its cards are already in force; nothing to do/);
    expect(log.length - before).toBe(1);
  });

  it("already in force with the RBN switch off: the run still takes the RBN check away, and touches nothing else", async () => {
    const RBN = "cards/v1/rbn-check.json";
    for (const RBN_CHECK of [undefined, "off", "ON"]) {
      held.set(RBN, Buffer.from("{}"));
      const keep = new Map(held);
      const before = log.length;
      const { code, out } = await run({ ...SECRETS(), CARDS_DAY: DAY, ...(RBN_CHECK === undefined ? {} : { RBN_CHECK }) });
      expect(code, out).toBe(0);
      expect(out).toMatch(/2026-12-05: its cards are already in force; nothing to do/);
      expect(out).toMatch(/the RBN check is off/);
      const writes = log.slice(before).filter((l) => l.method !== "GET");
      expect(writes.map((l) => [l.bucket, l.method, l.key]), RBN_CHECK).toEqual([[CRD, "DELETE", RBN]]);
      keep.delete(RBN);
      expect(held).toEqual(keep);
    }
  });

  it("promise 2, and a forced build: a new folder, never the one served; every shard byte for byte the same", async () => {
    const served = metaSet().set;
    const before = log.length;
    await new Promise((r) => setTimeout(r, 1100)); // the new folder is named by the second it was built
    const { code, out } = await run({ ...SECRETS(), CARDS_DAY: DAY, CARDS_FORCE: "1" });
    expect(code, out).toBe(0);
    expect(log.slice(before).filter((l) => l.method !== "GET" && l.key.startsWith(`cards/v1/${served}/`))).toEqual([]);
    expect(metaSet().set).not.toBe(served);
    expect(shards(served)).toEqual(first);
    const again = shards();
    expect(again.size).toBe(4096);
    for (const [k, v] of first) expect(again.get(k)!.equals(v), k).toBe(true);
  }, 120_000);

  it("promise 4: a station on the withheld list holds no figures after the next run, and is served withheld", async () => {
    expect((await served(calls[4]!)).bands.length).toBeGreaterThan(0);
    withheld([calls[4]!.toLowerCase() + "/P"]);
    await new Promise((r) => setTimeout(r, 1100));
    const { code, out } = await run({ ...SECRETS(), CARDS_DAY: DAY, CARDS_FORCE: "1" });
    expect(code, out).toBe(0);
    noLeak(out);
    expect(stored(calls[4]!)).toEqual({ status: "withheld" });
    expect(await served(calls[4]!)).toMatchObject({ status: "withheld", bands: [] });
    expect(stored(calls[5]!).status).toMatch(/^(full|thin)$/);
  }, 120_000);

  it("without the withheld list nothing is built: it fails, and the cards in force stay", async () => {
    const list = capHeld.get(WITHHELD_KEY)!;
    capHeld.delete(WITHHELD_KEY);
    capture(START + 86400);
    const { code, out } = await run({ ...SECRETS(), CARDS_DAY: DAY2 });
    capHeld.set(WITHHELD_KEY, list);
    expect(code).toBe(1);
    expect(out).toMatch(/FAILED at withheld list: no withheld list in the bucket/);
    expect(metaSet().asOf).toBe(AS_OF);
  });

  it("promise 7: an upload that fails part way leaves the day before served, whole; the next run puts the new day in force", async () => {
    const before = metaSet().set;
    let n = 0;
    failPut = (key) => /^cards\/v1\/\d+-\d+\/[0-9a-f]{3}\.json\.gz$/.test(key) && key.includes(`/${AS_OF2}-`) && ++n > 2000;
    const { code, out } = await run({ ...SECRETS(), CARDS_DAY: DAY2 });
    failPut = () => false;
    expect(code).toBe(1);
    expect(out).toMatch(/FAILED at upload: bucket PUT cards\/v1\/\d+-\d+\/[0-9a-f]{3}\.json\.gz: HTTP 500/);
    noLeak(out);
    const partial = [...held.keys()].filter((k) => k.startsWith(`cards/v1/${AS_OF2}-`));
    expect(partial.length).toBeGreaterThan(0);
    expect(partial.length).toBeLessThan(4096);
    expect(metaSet().set).toBe(before);
    expect(await served(calls[5]!)).toMatchObject({ asOf: AS_OF });
    expect(await served(calls[4]!)).toMatchObject({ asOf: AS_OF, status: "withheld" });

    await new Promise((r) => setTimeout(r, 1100));
    const again = await run({ ...SECRETS(), CARDS_DAY: DAY2 });
    expect(again.code, again.out).toBe(0);
    expect(shards().size).toBe(4096);
    expect(await served(calls[5]!)).toMatchObject({ asOf: AS_OF2 });
    expect(await served(calls[4]!)).toMatchObject({ asOf: AS_OF2, status: "withheld" });
  }, 120_000);

  it("hour tables half written: the day has no done marker, and the next run builds it again from the capture before using it", async () => {
    const DAY3 = dayPlus(2), DAY4 = dayPlus(3);
    capture(START + 2 * 86400);
    capture(START + 3 * 86400);
    let n = 0;
    failPut = (key) => key.startsWith(`pairs/FT8/${DAY3}/`) && ++n > 3;
    const failed = await run({ ...SECRETS(), CARDS_DAY: DAY3 });
    failPut = () => false;
    expect(failed.code).toBe(1);
    expect(failed.out).toMatch(/FAILED at upload: bucket PUT pairs\/FT8\/2026-12-07\/\d{2}\.bin\.gz: HTTP 500/);
    const tables = [...held.keys()].filter((k) => k.startsWith(`pairs/FT8/${DAY3}/`));
    expect(tables.length).toBeGreaterThan(0);
    expect(tables.length).toBeLessThan(8);
    expect(held.has(`pairs/FT8/${DAY3}/done.json`)).toBe(false);
    expect(metaSet().asOf).toBe(AS_OF2);
    // What the run that failed meant to write: every hour table of the day.
    const meant = new Map([...attempted].filter(([k]) => /^pairs\/FT[48]\/2026-12-07\/\d{2}\.bin\.gz$/.test(k)));
    expect([...meant.keys()].filter((k) => k.includes("/FT8/"))).toHaveLength(8);

    const { code, out } = await run({ ...SECRETS(), CARDS_DAY: DAY4 });
    expect(code, out).toBe(0);
    noLeak(out);
    expect(out).toMatch(/2026-12-07: incomplete, built again: \d+ files/);
    for (const [k, v] of meant) expect(held.get(k)?.equals(v), k).toBe(true);
    expect(held.has(`pairs/FT8/${DAY3}/done.json`) && held.has(`pairs/FT4/${DAY3}/done.json`)).toBe(true);
    expect(metaSet().asOf).toBe(AS_OF2 + 2 * 86400);
  }, 240_000);

  it("never builds a day older than the one in force", async () => {
    const { code, out } = await run({ ...SECRETS(), CARDS_DAY: DAY, CARDS_FORCE: "1" });
    expect(code).toBe(1);
    expect(out).toMatch(/2026-12-05 is older than the cards in force: not built/);
  });

  it("a withheld list that cannot be read: it fails, printing no part of it", async () => {
    capHeld.set(WITHHELD_KEY, Buffer.from(`{"calls": ["${calls[6]}"`));
    const { code, out } = await run({ ...SECRETS(), CARDS_DAY: dayPlus(4), CARDS_FORCE: "1" });
    expect(code).toBe(1);
    expect(out).toMatch(/FAILED at withheld list: the withheld list cannot be read/);
    noLeak(out);
  });

  it("the owner's call (2026-12-13): across every run above, nothing was written to or deleted from the capture bucket, and every write used the cards' key", () => {
    const writes = log.filter((l) => l.method !== "GET");
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.filter((l) => l.bucket !== CRD || l.keyId !== CARDS_KEY.id)).toEqual([]);
    // Reads of the capture bucket used its read-only key.
    expect(log.filter((l) => l.bucket === CAP && l.keyId !== CAPTURE_KEY.id)).toEqual([]);
  });
});

describe("promise 5 (the alarm): the workflow fails loudly when the cards served are stale, or gone once served", () => {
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
  const SERVED = "cards/v1/served.json";
  const keep = new Map<string, Buffer>();
  beforeAll(() => {
    for (const [k, v] of held) keep.set(k, v);
    held.clear();
  });
  afterAll(() => {
    for (const [k, v] of keep) held.set(k, v);
  });

  it("before cards were first served: no cards (route not deployed, or no run) passes, and says so; nothing is marked", async () => {
    for (const status of [404, 503]) {
      reply = { status };
      expect(await fresh(origin, NOW, SECRETS())).toBe(0);
      expect(await fresh(origin, NOW, {})).toBe(0);
    }
    expect(held.has(SERVED)).toBe(false);
  });
  it("served fresh: passes, and marks that cards have been served", async () => {
    held.set(META_KEY, Buffer.from(JSON.stringify({ v: 1, asOf: AS_OF, set: `${AS_OF}-1` })));
    reply = { status: 200, body: { v: 1, asOf: AS_OF, stale: false } };
    expect(await fresh(origin, NOW, SECRETS())).toBe(0);
    expect(held.has(SERVED)).toBe(true);
  });
  it("once cards have been served: none served (503 or 404) fails, and a meta file gone from the bucket fails", async () => {
    for (const status of [503, 404]) {
      reply = { status };
      expect(await fresh(origin, NOW, SECRETS()), String(status)).toBe(1);
    }
    reply = { status: 200, body: { v: 1, asOf: AS_OF, stale: false } };
    expect(await fresh(origin, NOW, SECRETS())).toBe(0);
    held.delete(META_KEY);
    expect(await fresh(origin, NOW, SECRETS())).toBe(1);
  });
  it("served stale, or older than 36 hours by its asOf: fails", async () => {
    reply = { status: 200, body: { v: 1, asOf: AS_OF, stale: true } };
    expect(await fresh(origin, NOW, {})).toBe(1);
    reply = { status: 200, body: { v: 1, asOf: AS_OF, stale: false } };
    expect(await fresh(origin, (AS_OF + 36 * 3600 + 1) * 1000, {})).toBe(1);
  });
  it("an unreadable proof or no answer at all: fails", async () => {
    reply = { status: 500 };
    expect(await fresh(origin, NOW, {})).toBe(1);
    expect(await fresh("http://127.0.0.1:9", NOW, {})).toBe(1);
  });
});

// The RBN station check (decision 176: RBN's data are for private testing until RBN says yes):
// made only on a month's last day, only when RBN_CHECK is on (the workflow's env, off there)
// and only when the bucket holds the summaries. Off, the run takes any earlier one away.
describe("the RBN station check: off unless switched on, and never without its summaries", () => {
  const LAST = "2026-11-30", LAST_START = Date.parse(`${LAST}T00:00:00Z`) / 1000;
  const RBN = "cards/v1/rbn-check.json";
  const week = Array.from({ length: 7 }, (_, k) => new Date((LAST_START + (k - 6) * 86400) * 1000).toISOString().slice(0, 10));
  const summaries = () => {
    for (const d of week)
      for (const side of ["receivers", "senders"] as const) {
        const rows = calls.slice(0, 12).map((c, i) => ({ day: d, band: "20m", call: c, pfx: "K", otherPfx: "DL", n: 20, others: 3, dbMed: 10 + (i % 4) }));
        held.set(`rbn/stations/${d.slice(0, 7)}/${d}.${side}.tsv.gz`, gzipSync(rbnTsv(side, rows)));
      }
  };
  /** GET /v0/cards/check as the Worker serves it from the bucket as it stands. */
  async function checkReply() {
    const bucket = {
      async get(key: string) {
        const v = held.get(key);
        return v ? { arrayBuffer: async () => Uint8Array.from(v).buffer, json: async <T>() => JSON.parse(v.toString()) as T } : null;
      },
    };
    const url = new URL("https://api.example/v0/cards/check");
    const cache = { match: async () => undefined, put: async () => {} };
    return (await (await cardRoute(new Request(url), url, { bucket, cache, now: (LAST_START + 86400 + 3600) * 1000, rbnCheck: "on" })).json()) as { rbn: unknown; wspr: unknown };
  }
  const env = (o: Record<string, string> = {}) => ({ ...SECRETS(), CARDS_DAY: LAST, CARDS_FORCE: "1", ...o });

  it("switch off (unset, or anything but on): the summaries are not read, no check is made, and the reply has none", async () => {
    held.clear();
    capHeld.clear();
    capture(LAST_START);
    withheld([]);
    summaries();
    for (const RBN_CHECK of [undefined, "off", "ON", "yes"]) {
      const from = log.length;
      const { code, out } = await run(env(RBN_CHECK === undefined ? {} : { RBN_CHECK }));
      expect(out, RBN_CHECK).toMatch(/cards: 2026-11-30: in force/);
      expect(code).toBe(0);
      expect(out).toMatch(/the RBN check is off/);
      noLeak(out);
      expect(log.slice(from).some((l) => l.key.startsWith("rbn/")), RBN_CHECK).toBe(false);
      expect(held.has(RBN)).toBe(false);
      expect((await checkReply()).rbn).toBeNull();
    }
  }, 240_000);

  it("switch on, but no summaries in the bucket: not run, and said so", async () => {
    for (const k of [...held.keys()]) if (k.startsWith("rbn/")) held.delete(k);
    const { code, out } = await run(env({ RBN_CHECK: "on" }));
    expect(code).toBe(0);
    expect(out).toMatch(/no RBN summaries in the bucket: the monthly RBN check is not run/);
    expect(held.has(RBN)).toBe(false);
  }, 120_000);

  it("switch on and the summaries there: the check is made, served beside the WSPR check, with no callsign anywhere", async () => {
    summaries();
    const { code, out } = await run(env({ RBN_CHECK: "on" }));
    expect(code).toBe(0);
    noLeak(out);
    expect(out).toMatch(/RBN check: hearing \d+ matched, sending \d+ matched/);
    const file = held.get(RBN)!.toString();
    expect(file).not.toMatch(CALL);
    const reply = await checkReply();
    expect(reply.rbn).toMatchObject({ v: 1, credit: "CW spots from the Reverse Beacon Network (reversebeacon.net).", mode: "FT8", days: [week[0], LAST] });
    const made = reply.rbn as { hearing: { matched: number }; sending: { matched: number } };
    expect(made.hearing.matched).toBeGreaterThan(0);
    expect(made.sending.matched).toBeGreaterThan(0);
    expect(JSON.stringify(reply)).not.toMatch(CALL);
    // Never on a card.
    for (const v of shards().values()) expect(gunzipSync(v).toString()).not.toMatch(/reverse beacon|rbn/i);
  }, 120_000);

  it("switched off again: the next run takes the check away, and the reply has none", async () => {
    const { code } = await run(env({ RBN_CHECK: "off" }));
    expect(code).toBe(0);
    expect(held.has(RBN)).toBe(false);
    expect((await checkReply()).rbn).toBeNull();
  }, 120_000);

  it("the workflow: RBN_CHECK is set in the build step's environment, off", () => {
    const code = readFileSync(".github/workflows/cards.yml", "utf8").replace(/^\s*#.*$/gm, "");
    expect(code).toMatch(/\n          RBN_CHECK: "off"\n/);
    expect(code.match(/RBN_CHECK/g)).toHaveLength(1);
  });
});

describe("the bucket client", () => {
  it("sends and signs the headers a put is given", async () => {
    const store = r2Store({ endpoint, bucket: CRD, accessKeyId: CARDS_KEY.id, secretAccessKey: CARDS_KEY.secret });
    await store.put("headers-test", "x", { "content-type": "text/csv", "cache-control": "public, max-age=300" });
    expect(putHeaders).toMatchObject({ "content-type": "text/csv", "cache-control": "public, max-age=300" });
    expect(String(putHeaders.authorization)).toContain("SignedHeaders=cache-control;content-type;host;");
    held.delete("headers-test");
  });

  it("gives the status and the store's error code of a refused put, and prints neither the body nor the key id", async () => {
    const store = r2Store({ endpoint, bucket: CRD, accessKeyId: CARDS_KEY.id, secretAccessKey: CARDS_KEY.secret });
    const refused = await store.put("locked-test", "x").catch((e: unknown) => e);
    expect(refused).toMatchObject({ status: 409, code: "ObjectLockedByBucketPolicy", said: true, message: "bucket PUT locked-test: HTTP 409" });
  });
});
