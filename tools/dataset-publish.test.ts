// Publishing one version of the open dataset (tools/dataset-publish.mjs, decisions 246 and 248),
// against a bucket in memory whose public address answers from what it holds, and which locks what
// its rules cover, as R2 does.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { finish, publish, withdraw } from "./dataset-publish.mjs";

const BASE = "https://data.openspotting.org/";
const NOW = Date.parse("2027-01-08T15:00:00Z"), NEXT_DAY = NOW + 86_400_000;
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const made: string[] = [];
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A version folder as tools/dataset-month.mjs leaves it, small. */
function folder(month: string, version: number, extra: object = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dataset-publish-"));
  made.push(dir);
  const table = Buffer.from(`v,hour\n1,${version}\n`);
  const name = `coverage_${month}.csv`;
  const manifest = {
    month, label: month === "2026-12" ? "from 5 December" : "", from: `${month}-05T00:00:00Z`, to: "2027-01-01T00:00:00Z", version, base: `${BASE}${month}/v${version}/`,
    files: [{ name, table: "coverage", licence: "CC BY 4.0", rule: 1, rows: 1, bytes: table.length, sha256: sha(table) }], ...extra,
  };
  const files: Record<string, Buffer | string> = { "CHANGES.md": "The first version.\n", "README.md": "read me\n", "manifest.json": JSON.stringify(manifest), [name]: table };
  for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, f), body);
  writeFileSync(join(dir, "SHA256SUMS"), Object.keys(files).sort().map((f) => `${sha(files[f]!)}  ${f}\n`).join(""));
  return dir;
}

let held: Map<string, Buffer>, puts: { key: string; headers: Record<string, string> }[], said: string[];
/** The bucket's lock rules: prefixes. */
let rules: string[];
/** What the public address answers for a key; what the bucket keeps of a put. */
let answer: (key: string) => Buffer | undefined, keep: (key: string, body: Buffer) => Buffer;
beforeEach(() => {
  held = new Map(); puts = []; said = []; rules = [];
  answer = (key) => held.get(key);
  keep = (_, body) => body;
});
const store = {
  async get(key: string) { return held.get(key) ?? null; },
  async put(key: string, body: Buffer | string, headers: Record<string, string> = {}) {
    if (held.has(key) && rules.some((r) => key.startsWith(r))) throw Object.assign(new Error("HTTP 409"), { status: 409, code: "ObjectLockedByBucketPolicy" });
    puts.push({ key, headers });
    held.set(key, keep(key, Buffer.from(body)));
  },
  async list(prefix: string) { return { keys: [...held.keys()].filter((k) => k.startsWith(prefix)), prefixes: [] }; },
};
const web = async (url: string) => {
  const got = answer(url.slice(BASE.length));
  return new Response(got ? new Uint8Array(got) : null, { status: got ? 200 : 404 });
};
const at = { store, fetch: web, now: NOW, log: (s: string) => void said.push(s) };
const go = { ...at, really: true };
const index = (key = "index.json") => JSON.parse(held.get(key)!.toString());
/** The whole of a publication, the owner's lock included. */
async function whole(dir: string, options: object = {}) {
  const { month, version } = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  await publish(dir, { ...go, ...options });
  rules.push(`${month}/v${version}/`);
  await finish(dir, { ...at, ...options });
}
/** The owner's deletion of a folder in the dashboard, its lock lifted. */
function ownerDeletes(prefix: string) {
  rules = rules.filter((r) => r !== prefix);
  for (const k of [...held.keys()]) if (k.startsWith(prefix)) held.delete(k);
}
const FILES = ["2026-12/v1/CHANGES.md", "2026-12/v1/README.md", "2026-12/v1/coverage_2026-12.csv", "2026-12/v1/manifest.json", "2026-12/v1/SHA256SUMS"];

describe("--publish", () => {
  it("is a dry run unless told: writes nothing, with or without a store, and says what it would send", async () => {
    const dir = folder("2026-12", 1);
    await publish(dir, at);
    await publish(folder("2026-12", 2), { ...at, store: undefined });
    await expect(publish(dir, { ...go, store: undefined })).rejects.toThrow(/DATASET_R2/);
    expect(puts).toEqual([]);
    expect(said.join("\n")).toContain("2026-12/v1/coverage_2026-12.csv");
  });

  it("sends the files, reads them back, prints the exact lock rule, and leaves the index alone", async () => {
    await publish(folder("2026-12", 1), go);
    expect(puts.map((p) => p.key)).toEqual(FILES);
    expect(puts[2]!.headers).toEqual({ "content-type": "text/csv; charset=utf-8", "cache-control": "public, max-age=31536000, immutable" });
    const last = said.at(-1)!;
    expect(last).toMatch(/osn-open-data/);
    expect(last).toMatch(/prefix +2026-12\/v1\/\n/);
    expect(last).toMatch(/indefinite/i);
    expect(last).toMatch(/Add rule/);
    expect(last).toMatch(/never "lock set"/i);
    expect(last).toMatch(/--finish/);
  });

  it("refuses a version folder that already holds anything; --resume adds what is missing", async () => {
    const dir = folder("2026-12", 1);
    held.set("2026-12/v1/CHANGES.md", readFileSync(join(dir, "CHANGES.md")));
    await expect(publish(dir, go)).rejects.toThrow(/already holds/);
    expect(puts).toEqual([]);
    await publish(dir, { ...go, resume: true });
    expect(puts.map((p) => p.key)).toEqual(FILES.slice(1));
  });

  it("never writes over a file that differs, nor goes on beside a stray one, even with --resume", async () => {
    held.set("2026-12/v1/README.md", Buffer.from("other"));
    await expect(publish(folder("2026-12", 1), { ...go, resume: true })).rejects.toThrow(/README.md[^]*delete/);
    held = new Map([["2026-12/v1/notes.txt", Buffer.from("x")]]);
    await expect(publish(folder("2026-12", 1), { ...go, resume: true })).rejects.toThrow(/notes.txt/);
    expect(puts).toEqual([]);
  });

  it("stops when the public address answers for a private bucket's key", async () => {
    answer = (key) => (key === "issued/v1/chain.json" ? Buffer.from("{}") : held.get(key));
    await expect(publish(folder("2026-12", 1), go)).rejects.toThrow(/private/);
    expect(puts).toEqual([]);
  });

  it("refuses a folder that is not whole and as it was built", async () => {
    const changed = folder("2026-12", 1);
    writeFileSync(join(changed, "README.md"), "changed\n");
    await expect(publish(changed, go)).rejects.toThrow(/README.md/);
    const more = folder("2026-12", 1);
    writeFileSync(join(more, "notes.txt"), "x");
    await expect(publish(more, go)).rejects.toThrow(/notes.txt/);
    await expect(publish(folder("2026-12", 1, { base: `${BASE}2026-12/v2/` }), go)).rejects.toThrow(/address/);
    await expect(publish(folder("capture", 1), go)).rejects.toThrow(/YYYY-MM/);
    const table = { name: "coverage_2026-12.csv", table: "coverage", rule: 1, rows: 1, bytes: 9, sha256: sha("another") };
    await expect(publish(folder("2026-12", 1, { files: [table] }), go)).rejects.toThrow(/manifest.json and SHA256SUMS differ/);
    const unnamed = { ...table, sha256: sha("v,hour\n1,1\n") };
    await expect(publish(folder("2026-12", 1, { files: [unnamed] }), go)).rejects.toThrow(/no licence/);
    await expect(publish(folder("2026-12", 1, { rehearsal: true }), go)).rejects.toThrow(/rehearsal/);
    expect(puts).toEqual([]);
  });
});

describe("a bad file", () => {
  it("in the bucket: says the owner deletes the folder, after which the same version is published", async () => {
    const dir = folder("2026-12", 1);
    keep = (key, body) => (key.endsWith(".csv") ? body.subarray(1) : body);
    const why = await publish(dir, go).catch((e: Error) => e.message);
    expect(why).toMatch(/coverage_2026-12.csv/);
    expect(why).toMatch(/not in index.json/);
    expect(why).toMatch(/delete[^]*2026-12\/v1\/[^]*purge/);
    expect(held.has("index.json")).toBe(false);
    keep = (_, body) => body;
    ownerDeletes("2026-12/v1/");
    await whole(dir);
    expect(index().months[0].versions.map((v: { version: number; status: string }) => [v.version, v.status])).toEqual([[1, "current"]]);
  });

  it("at the public address only: says to purge it", async () => {
    answer = (key) => (key.endsWith(".csv") ? Buffer.from("an old copy") : held.get(key));
    await expect(publish(folder("2026-12", 1), go)).rejects.toThrow(/purge this address: https:\/\/data.openspotting.org\/2026-12\/v1\/coverage_2026-12.csv/);
  });
});

describe("--finish", () => {
  it("writes the index once the version's folder is locked", async () => {
    const dir = folder("2026-12", 1);
    await whole(dir);
    expect(puts.map((p) => p.key)).toEqual([...FILES, "index.json"]);
    expect(puts.at(-1)!.headers).toEqual({ "content-type": "application/json", "cache-control": "public, max-age=300" });
    const sums = sha(readFileSync(join(dir, "SHA256SUMS")));
    expect(index()).toMatchObject({
      v: 1, updated: "2027-01-08T15:00:00Z", licence: expect.stringMatching(/^Each file.*spacewx is NOAA's, in the public domain\.$/), credit: expect.stringContaining("NOAA Space Weather Prediction Center"), page: "https://openspotting.org/data",
      months: [{
        month: "2026-12", label: "from 5 December", current: 1,
        versions: [{
          version: 1, status: "current", published: "2027-01-08", base: `${BASE}2026-12/v1/`, sha256sums: sums, note: "",
          cite: `Open Spotting Network, Open dataset, 2026-12 (from 5 December), version 1, published 2027-01-08. ${BASE}2026-12/v1/ . SHA-256 of SHA256SUMS: ${sums}.`,
          files: [{ name: "coverage_2026-12.csv", table: "coverage", licence: "CC BY 4.0", rows: 1 }],
        }],
      }],
    });
    expect(said.at(-1)).toMatch(/commit[^]*datasets\/2026-12\/v1\/SHA256SUMS/);
    expect(said.at(-1)).toMatch(/look over[^]*lock rules[^]*one rule for each/i);
  });

  it("refuses without a lock, and with one on another prefix", async () => {
    const dir = folder("2026-12", 1);
    await publish(dir, go);
    for (const wrong of [[], ["2026-12/v2/"], ["2026-12/v1/README"], ["2026-12/v1/SHA"], ["2026-12/v1/C"], ["2027-01/"]]) {
      rules = wrong;
      await expect(finish(dir, at), String(wrong)).rejects.toThrow(/not locked/);
    }
    expect(held.has("index.json")).toBe(false);
    expect(puts.at(-1)).toEqual({ key: "2026-12/v1/CHANGES.md", headers: puts[0]!.headers }); // the try: the same bytes and headers
  });

  it("does not take another refusal for the lock", async () => {
    const dir = folder("2026-12", 1);
    await publish(dir, go);
    for (const error of [{ status: 403, code: "AccessDenied" }, { status: 409, code: "OperationAborted" }, { status: 503, code: "ObjectLockedByBucketPolicy" }]) {
      const refusing = { ...store, put: async () => Promise.reject(Object.assign(new Error("refused"), error)) };
      await expect(finish(dir, { ...at, store: refusing }), error.code).rejects.toThrow(/could not be tried/);
    }
    expect(held.has("index.json")).toBe(false);
  });

  it("needs every file there and right, in the bucket and at the public address", async () => {
    const dir = folder("2026-12", 1);
    held.set("2026-12/v1/CHANGES.md", readFileSync(join(dir, "CHANGES.md")));
    // Half sent: the rest is to be sent, nothing is to be deleted.
    const half = await finish(dir, at).catch((e: Error) => e.message);
    expect(half).toMatch(/README.md is not in the bucket[^]*--publish --resume/);
    expect(half).not.toMatch(/delete/);
    await publish(dir, { ...go, resume: true });
    rules = ["2026-12/v1/"];
    const right = held.get("2026-12/v1/coverage_2026-12.csv")!;
    held.set("2026-12/v1/coverage_2026-12.csv", Buffer.from("damaged"));
    await expect(finish(dir, at)).rejects.toThrow(/coverage_2026-12.csv[^]*delete/);
    held.set("2026-12/v1/coverage_2026-12.csv", right);
    held.set("2026-12/v1/notes.txt", Buffer.from("x"));
    await expect(finish(dir, at)).rejects.toThrow(/notes.txt/);
    held.delete("2026-12/v1/notes.txt");
    answer = (key) => (key.endsWith(".csv") ? Buffer.from("an old copy") : held.get(key));
    await expect(finish(dir, at)).rejects.toThrow(/purge this address/);
    expect(held.has("index.json")).toBe(false);
  });

  it("keeps earlier months, and marks the version a new one replaces, with the reason", async () => {
    await whole(folder("2027-01", 1));
    await whole(folder("2026-12", 1));
    await expect(publish(folder("2026-12", 3), go)).rejects.toThrow(/version 2/);
    const v2 = folder("2026-12", 2);
    await publish(v2, go);
    rules.push("2026-12/v2/");
    await expect(finish(v2, at)).rejects.toThrow(/--note/);
    await finish(v2, { ...at, note: "hour 14 of 9 December was counted twice; see CHANGES in v2" });
    expect(index().months.map((m: { month: string; current: number }) => [m.month, m.current])).toEqual([["2026-12", 2], ["2027-01", 1]]);
    const [one, two] = index().months[0].versions;
    expect([one.status, one.note, two.status, two.note]).toEqual(["superseded", "hour 14 of 9 December was counted twice; see CHANGES in v2", "current", ""]);
  });

  it("does not take a lost index for a new bucket", async () => {
    await whole(folder("2026-12", 1));
    held.delete("index.json");
    puts = [];
    const dir = folder("2027-01", 1);
    for (const run of [() => publish(dir, go), () => publish(dir, { ...go, resume: true }), () => finish(dir, at), () => withdraw({ ...go, month: "2026-12", version: 1, reason: "x" })])
      await expect(run()).rejects.toThrow(/index.json is missing/);
    expect(puts).toEqual([]);
  });
});

describe("a rehearsal on the real bucket (--test)", () => {
  it("refuses real data, marked as a rehearsal or not, even in a dry run", async () => {
    for (const dir of [folder("2026-12", 1, { rehearsal: true }), folder("2026-12", 1)]) {
      await expect(publish(dir, { ...at, test: true })).rejects.toThrow(/2099/);
      await expect(publish(dir, { ...go, test: true })).rejects.toThrow(/2099/);
      await expect(finish(dir, { ...at, test: true })).rejects.toThrow(/2099/);
    }
    expect(puts).toEqual([]);
  });

  it("goes under test/ with an index of its own, and takes only a folder marked as a rehearsal", async () => {
    await whole(folder("2026-12", 1));
    const real = held.get("index.json")!, dir = folder("2099-01", 1, { rehearsal: true });
    puts = [];
    await expect(publish(folder("2099-01", 1), { ...go, test: true })).rejects.toThrow(/rehearsal/);
    await publish(dir, { ...go, test: true });
    expect(said.at(-1)).toMatch(/prefix +test\/v1\/\n/);
    await expect(finish(dir, { ...at, test: true })).rejects.toThrow(/not locked/);
    rules.push("test/v1/");
    await finish(dir, { ...at, test: true });
    expect(puts.every((p) => p.key.startsWith("test/"))).toBe(true);
    expect(index("test/index.json").months[0].versions[0].base).toBe(`${BASE}test/v1/`);
    expect(held.get("index.json")).toBe(real);
  });
});

describe("withdrawing a version", () => {
  const why = { month: "2026-12", version: 1, reason: "it held a column that should not be public" };
  beforeEach(async () => {
    await whole(folder("2026-12", 1));
    puts = [];
  });

  it("waits until the owner has deleted the files, and names them", async () => {
    await expect(withdraw({ ...go, ...why })).rejects.toThrow(/2026-12\/v1\/README.md/);
    expect(puts).toEqual([]);
  });

  it("keeps the entry and its checksums, says when and why, and gives no address", async () => {
    const before = index().months[0].versions[0];
    ownerDeletes("2026-12/v1/");
    await withdraw({ ...at, ...why });
    expect(puts).toEqual([]);
    await withdraw({ ...go, ...why });
    expect(held.get("2026-12/v1/WITHDRAWN.txt")!.toString()).toMatch(/2027-01-08[^]*should not be public/);
    const m = index().months[0], v = m.versions[0];
    expect(m.current).toBeNull();
    expect(v).toMatchObject({ status: "withdrawn", withdrawn: "2027-01-08", note: why.reason, sha256sums: before.sha256sums, files: before.files });
    expect(v.base).toBeUndefined();
  });

  it("run again after it stopped at the index: keeps the notice and its date, and refuses another reason", async () => {
    ownerDeletes("2026-12/v1/");
    const stops = { ...store, put: async (key: string, body: Buffer | string, h: Record<string, string>) => (key === "index.json" ? Promise.reject(new Error("index not taken")) : store.put(key, body, h)) };
    await expect(withdraw({ ...go, ...why, store: stops })).rejects.toThrow(/index not taken/);
    const notice = held.get("2026-12/v1/WITHDRAWN.txt")!;
    rules.push("2026-12/v1/");
    await expect(withdraw({ ...go, ...why, now: NEXT_DAY, reason: "another" })).rejects.toThrow(/reason/);
    expect(index().months[0].versions[0].status).toBe("current");
    await withdraw({ ...go, ...why, now: NEXT_DAY });
    expect(held.get("2026-12/v1/WITHDRAWN.txt")).toBe(notice);
    expect(index().months[0].versions[0]).toMatchObject({ status: "withdrawn", withdrawn: "2027-01-08", note: why.reason });
  });
});
