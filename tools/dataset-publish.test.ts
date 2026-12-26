// Publishing one version of the open dataset (tools/dataset-publish.mjs, decision 246), against a
// bucket in memory whose public address answers from what it holds.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { publish, withdraw } from "./dataset-publish.mjs";

const BASE = "https://data.openspotting.org/";
const NOW = Date.parse("2027-01-08T15:00:00Z");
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
    files: [{ name, table: "coverage", rule: 1, rows: 1, bytes: table.length, sha256: sha(table) }], ...extra,
  };
  const files: Record<string, Buffer | string> = { "README.md": "read me\n", "manifest.json": JSON.stringify(manifest), [name]: table };
  for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, f), body);
  writeFileSync(join(dir, "SHA256SUMS"), Object.keys(files).sort().map((f) => `${sha(files[f]!)}  ${f}\n`).join(""));
  return dir;
}

const EMPTY = Buffer.from('{"v":1,"months":[]}');
let held: Map<string, Buffer>, puts: { key: string; headers: Record<string, string> }[], said: string[];
let failIndex = false;
/** What was asked of the owner, and the months in the index when it was; the answer. */
let asked: { text: string; months: number }[] = [], locked = true;
let answer: (key: string) => Buffer | undefined;
beforeEach(() => {
  held = new Map(); puts = []; said = []; failIndex = false; asked = []; locked = true;
  answer = (key) => held.get(key);
});
const store = {
  async get(key: string) { return held.get(key) ?? null; },
  // Locked, as the bucket is (decision 248): what is under a month's folder is never written again.
  async put(key: string, body: Buffer | string, headers: Record<string, string> = {}) {
    if (key.startsWith("20") && held.has(key)) throw new Error(`locked: ${key}`);
    if (key === "index.json" && failIndex && String(body).includes('"month"')) throw new Error("index not taken");
    puts.push({ key, headers }); held.set(key, Buffer.from(body));
  },
  async list(prefix: string) { return { keys: [...held.keys()].filter((k) => k.startsWith(prefix)), prefixes: [] }; },
};
const web = async (url: string) => {
  const got = answer(url.slice(BASE.length));
  return new Response(got ? new Uint8Array(got) : null, { status: got ? 200 : 404 });
};
const at = { store, fetch: web, now: NOW, log: (s: string) => void said.push(s), confirm: async (text: string) => (asked.push({ text, months: index().months.length }), locked) };
const index = () => JSON.parse(held.get("index.json")!.toString());

describe("publishing a version", () => {
  it("writes nothing without --publish, with or without a store, and says what it would send", async () => {
    const dir = folder("2026-12", 1);
    await publish(dir, { ...at, really: false });
    await publish(folder("2026-12", 2), { ...at, store: undefined, really: false });
    await expect(publish(dir, { ...at, store: undefined, really: true })).rejects.toThrow(/DATASET_R2/);
    expect(puts).toEqual([]);
    expect(said.join("\n")).toContain("2026-12/v1/coverage_2026-12.csv");
  });

  it("sends the files, reads each back, has their folder locked, and only then changes the index", async () => {
    const dir = folder("2026-12", 1);
    await publish(dir, { ...at, really: true });
    expect(puts.map((p) => p.key)).toEqual(["index.json", "2026-12/v1/README.md", "2026-12/v1/coverage_2026-12.csv", "2026-12/v1/manifest.json", "2026-12/v1/SHA256SUMS", "index.json"]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ text: expect.stringContaining("2026-12/v1/"), months: 0 });
    expect(puts[2]!.headers).toEqual({ "content-type": "text/csv; charset=utf-8", "cache-control": "public, max-age=31536000, immutable" });
    expect(puts.at(-1)!.headers).toEqual({ "content-type": "application/json", "cache-control": "public, max-age=300" });
    const sums = sha(readFileSync(join(dir, "SHA256SUMS")));
    expect(index()).toMatchObject({
      v: 1, updated: "2027-01-08T15:00:00Z", licence: "CC-BY-4.0", page: "https://openspotting.org/data",
      months: [{
        month: "2026-12", label: "from 5 December", current: 1,
        versions: [{
          version: 1, status: "current", published: "2027-01-08", base: `${BASE}2026-12/v1/`, sha256sums: sums, note: "",
          cite: `Open Spotting Network, Open dataset, 2026-12 (from 5 December), version 1, published 2027-01-08. ${BASE}2026-12/v1/ . SHA-256 of SHA256SUMS: ${sums}.`,
          files: [{ name: "coverage_2026-12.csv", table: "coverage", rows: 1 }],
        }],
      }],
    });
  });

  it("refuses a version folder that already holds anything", async () => {
    held.set("index.json", EMPTY);
    held.set("2026-12/v1/README.md", Buffer.from("other"));
    await expect(publish(folder("2026-12", 1), { ...at, really: true })).rejects.toThrow(/already holds/);
    expect(puts).toEqual([]);
  });

  it("goes on after a stopped upload with resume, but never over a file that differs", async () => {
    const dir = folder("2026-12", 1);
    held.set("index.json", EMPTY);
    held.set("2026-12/v1/README.md", readFileSync(join(dir, "README.md")));
    await publish(dir, { ...at, really: true, resume: true });
    expect(puts.map((p) => p.key)).not.toContain("2026-12/v1/README.md");
    expect(index().months[0].current).toBe(1);
    held = new Map([["index.json", EMPTY], ["2026-12/v1/README.md", Buffer.from("other")]]);
    puts = [];
    await expect(publish(dir, { ...at, really: true, resume: true })).rejects.toThrow(/differs/);
    expect(puts).toEqual([]);
  });

  it("stops before the index when a file read back differs or is missing", async () => {
    answer = (key) => (key.endsWith(".csv") ? Buffer.from("cut short") : held.get(key));
    await expect(publish(folder("2026-12", 1), { ...at, really: true })).rejects.toThrow(/read back/);
    expect(index().months).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("stops when the public address answers for a private bucket's key", async () => {
    answer = (key) => (key === "issued/v1/chain.json" ? Buffer.from("{}") : held.get(key));
    await expect(publish(folder("2026-12", 1), { ...at, really: true })).rejects.toThrow(/private/);
    expect(puts).toEqual([]);
  });

  it("refuses a folder changed since it was built, one with a file the list lacks, and a rehearsal", async () => {
    const changed = folder("2026-12", 1);
    writeFileSync(join(changed, "README.md"), "changed\n");
    await expect(publish(changed, { ...at, really: true })).rejects.toThrow(/README.md/);
    const more = folder("2026-12", 1);
    writeFileSync(join(more, "notes.txt"), "x");
    await expect(publish(more, { ...at, really: true })).rejects.toThrow(/notes.txt/);
    await expect(publish(folder("2026-12", 1, { base: `${BASE}2026-12/v2/` }), { ...at, really: true })).rejects.toThrow(/address/);
    const table = { name: "coverage_2026-12.csv", table: "coverage", rule: 1, rows: 1, bytes: 9, sha256: sha("another") };
    await expect(publish(folder("2026-12", 1, { files: [table] }), { ...at, really: true })).rejects.toThrow(/manifest.json and SHA256SUMS differ/);
    await expect(publish(folder("2026-12", 1, { rehearsal: true }), { ...at, really: true })).rejects.toThrow(/rehearsal/);
    expect(puts).toEqual([]);
  });

  it("keeps earlier months, and marks the version a new one replaces, with the reason", async () => {
    await publish(folder("2027-01", 1), { ...at, really: true });
    await publish(folder("2026-12", 1), { ...at, really: true });
    const v2 = folder("2026-12", 2);
    await expect(publish(v2, { ...at, really: true })).rejects.toThrow(/--note/);
    await expect(publish(folder("2026-12", 3), { ...at, really: true, note: "x" })).rejects.toThrow(/version 2/);
    await publish(v2, { ...at, really: true, note: "hour 14 of 9 December was counted twice; see CHANGES in v2" });
    expect(index().months.map((m: { month: string; current: number }) => [m.month, m.current])).toEqual([["2026-12", 2], ["2027-01", 1]]);
    const [one, two] = index().months[0].versions;
    expect([one.status, one.note, two.status, two.note]).toEqual(["superseded", "hour 14 of 9 December was counted twice; see CHANGES in v2", "current", ""]);
  });
});

describe("a stopped, damaged or lost upload", () => {
  it("waits for the lock: without it the index does not change, and resume asks again", async () => {
    const dir = folder("2026-12", 1);
    locked = false;
    await expect(publish(dir, { ...at, really: true })).rejects.toThrow(/lock[^]*--resume/);
    expect(index().months).toEqual([]);
    locked = true;
    await publish(dir, { ...at, really: true, resume: true });
    expect([asked.length, index().months[0].current]).toEqual([2, 1]);
  });

  it("leaves a damaged version behind: the next number is published, and the index says so", async () => {
    answer = (key) => (key.endsWith(".csv") ? Buffer.from("cut short") : held.get(key));
    await expect(publish(folder("2026-12", 1), { ...at, really: true })).rejects.toThrow(/read back/);
    answer = (key) => held.get(key);
    await expect(publish(folder("2026-12", 3), { ...at, really: true })).rejects.toThrow(/version 2/);
    await publish(folder("2026-12", 2), { ...at, really: true });
    const m = index().months[0];
    expect(m.current).toBe(2);
    expect(m.versions.map((v: { version: number; status: string }) => [v.version, v.status])).toEqual([[1, "abandoned"], [2, "current"]]);
    expect(m.versions[0].base).toBeUndefined();
    expect(m.versions[0].files).toEqual([]);
    await expect(publish(folder("2026-12", 1), { ...at, really: true, resume: true })).rejects.toThrow(/version 3/);
    await publish(folder("2026-12", 3), { ...at, really: true, note: "a fix" });
    expect(index().months[0].versions.map((v: { status: string }) => v.status)).toEqual(["abandoned", "superseded", "current"]);
  });

  it("does not take a lost index for a new bucket", async () => {
    await publish(folder("2026-12", 1), { ...at, really: true });
    held.delete("index.json");
    puts = [];
    for (const resume of [false, true]) await expect(publish(folder("2027-01", 1), { ...at, really: true, resume })).rejects.toThrow(/index.json is missing/);
    await expect(withdraw({ ...at, month: "2026-12", version: 1, reason: "x", really: true })).rejects.toThrow(/index.json is missing/);
    expect(puts).toEqual([]);
  });

  it("refuses a file in the version's folder that is not this one's, even with resume", async () => {
    held.set("index.json", EMPTY);
    held.set("2026-12/v1/notes.txt", Buffer.from("x"));
    await expect(publish(folder("2026-12", 1), { ...at, really: true, resume: true })).rejects.toThrow(/notes.txt/);
    expect(puts).toEqual([]);
  });
});

describe("a locked bucket", () => {
  it("lets an upload that stopped at the index be finished with resume", async () => {
    const dir = folder("2026-12", 1);
    failIndex = true;
    await expect(publish(dir, { ...at, really: true })).rejects.toThrow(/index not taken/);
    failIndex = false;
    await publish(dir, { ...at, really: true, resume: true });
    expect(index().months[0].current).toBe(1);
  });
});

describe("withdrawing a version", () => {
  const why = { month: "2026-12", version: 1, reason: "it held a column that should not be public" };
  beforeEach(async () => {
    await publish(folder("2026-12", 1), { ...at, really: true });
    puts = [];
  });

  it("waits until the owner has deleted the files, and names them", async () => {
    await expect(withdraw({ ...at, ...why, really: true })).rejects.toThrow(/2026-12\/v1\/README.md/);
    expect(puts).toEqual([]);
  });

  it("keeps the entry and its checksums, says when and why, and gives no address", async () => {
    const before = index().months[0].versions[0];
    for (const k of [...held.keys()]) if (k.startsWith("2026-12/")) held.delete(k);
    await withdraw({ ...at, ...why, really: false });
    expect(puts).toEqual([]);
    await withdraw({ ...at, ...why, really: true });
    expect(held.get("2026-12/v1/WITHDRAWN.txt")!.toString()).toMatch(/2027-01-08[^]*should not be public/);
    const m = index().months[0], v = m.versions[0];
    expect(m.current).toBeNull();
    expect(v).toMatchObject({ status: "withdrawn", withdrawn: "2027-01-08", note: why.reason, sha256sums: before.sha256sums, files: before.files });
    expect(v.base).toBeUndefined();
  });

  it("can be run again after it stopped at the index, though the notice is locked by then", async () => {
    for (const k of [...held.keys()]) if (k.startsWith("2026-12/")) held.delete(k);
    failIndex = true;
    await expect(withdraw({ ...at, ...why, really: true })).rejects.toThrow(/index not taken/);
    failIndex = false;
    await withdraw({ ...at, ...why, really: true });
    expect(index().months[0].versions[0].status).toBe("withdrawn");
  });
});
