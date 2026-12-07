// The public check of a version's read (decisions 118 and 119): from the published read
// file and the outside copy of the chain, anyone recomputes every graded hour's commitment
// and checks each removal. Built here from the server's own functions, then broken.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GENESIS, canonicalJson, commitment, digest, hourName, link, part, rowLeaf, sha256 } from "../src/fingerprints";
import { publishable, verifyRead } from "./verify-read.mjs";

const H0 = 1_800_000_000_000;
const name = (i: number) => hourName(H0 + i * 3_600_000);
const salt = (i: number, k: string) => `${k}${i}`.padStart(64, "0");
const row = (op: number, i: number, called = "K1ABC", version = 1) =>
  canonicalJson({ blind: salt(op * 100 + i, "b"), pub: { band: "20m", called, contact: true, db: -14, hour: name(i), mode: "FT8", op, p: 0.31, version } });
const removed = (i: number, leaf: string) => canonicalJson({ hour: name(i), removed: leaf });
const restored = (i: number, leaf: string) => canonicalJson({ hour: name(i), restored: leaf });

type Spec = { rows?: string[]; others?: string[]; gone?: string[]; lines?: string[] };
/** A row's leaf, by the version it names. */
const leafOf = (r: string) => rowLeaf(JSON.parse(r).pub.version, r);
/** The chain and the read file over hours 0.. with the given contents; the first `graded` are graded. */
async function build(specs: Spec[], graded: number) {
  const chain: { hour: string; commitment: string; hash: string }[] = [];
  // Made a minute into the second hour after the last one: that hour is the newest hashed by then.
  const at = new Date(H0 + (specs.length + 1) * 3_600_000 + 60_000).toISOString();
  const read = { v: 1, version: 1, from: name(0), to: name(graded), until: name(specs.length - 1), at, graded: [] as unknown[], after: [] as unknown[] };
  let prev = GENESIS;
  for (const [i, s] of specs.entries()) {
    const rows = s.rows ?? [], others = s.others ?? [], gone = s.gone ?? [], lines = s.lines ?? [];
    const rowsPart = await part(salt(i, "s"), await digest([...(await Promise.all([...rows, ...others].map(leafOf))), ...gone]));
    const linesPart = await part(salt(i, "l"), await digest(await Promise.all(lines.map(sha256))));
    const c = await commitment(name(i), rowsPart, linesPart);
    prev = await link(prev, name(i), c);
    chain.push({ hour: name(i), commitment: c, hash: prev });
    const held = await Promise.all(others.map(async (r) => ({ version: JSON.parse(r).pub.version as number, row: await sha256(r) })));
    if (i < graded) read.graded.push({ hour: name(i), salt: salt(i, "s"), rows, others: held, gone, line_salt: salt(i, "l"), lines });
    else read.after.push({ hour: name(i), rows_part: rowsPart, line_salt: salt(i, "l"), lines });
  }
  return { chain, read };
}

describe("the read verifier", () => {
  it("accepts a read whose rows, removals and undos all match the chain", async () => {
    const [a, b, c] = [row(1, 0), row(2, 0), row(1, 1, "JA1XYZ")];
    const [la, lb] = [await leafOf(a), await leafOf(b)];
    const { chain, read } = await build([
      { rows: [a], gone: [lb] },
      { rows: [c], lines: [removed(0, la), removed(0, lb)] },
      { lines: [restored(0, la)] }, // after the graded hours
    ], 2);
    expect(await verifyRead(read, chain)).toEqual({ hours: 2, rows: 2, removed: 1 });
  });

  it("rejects an edited row, a hidden row and a wrong salt", async () => {
    const { chain, read } = await build([{ rows: [row(1, 0), row(2, 0)] }], 1);
    const h = read.graded[0] as { rows: string[]; salt: string };
    const edit = (x: object) => verifyRead({ ...read, graded: [{ ...h, ...x }] }, chain);
    await expect(edit({ rows: [h.rows[0]!.replace("0.31", "0.32"), h.rows[1]] })).rejects.toThrow(/commitment/);
    await expect(edit({ rows: [h.rows[0]] })).rejects.toThrow(/commitment/);
    await expect(edit({ salt: salt(9, "s") })).rejects.toThrow(/commitment/);
  });

  it("rejects a row called removed with no removal committed, or one undone since", async () => {
    const a = row(1, 0);
    const la = await leafOf(a);
    const none = await build([{ gone: [la] }, {}], 1);
    await expect(verifyRead(none.read, none.chain)).rejects.toThrow(/no removal/);
    const undone = await build([{ gone: [la] }, { lines: [removed(0, la)] }, { lines: [restored(0, la)] }], 1);
    await expect(verifyRead(undone.read, undone.chain)).rejects.toThrow(/restored/);
    const live = await build([{ rows: [a] }, { lines: [removed(0, la)] }], 1);
    await expect(verifyRead(live.read, live.chain)).rejects.toThrow(/removed/);
  });

  it("rejects a removal committed no later than the hour it removes from, or of an unknown row", async () => {
    const la = await leafOf(row(1, 0));
    const same = await build([{ gone: [la], lines: [removed(0, la)] }], 1);
    await expect(verifyRead(same.read, same.chain)).rejects.toThrow(/before/);
    const unknown = await build([{ rows: [row(1, 0)] }, { lines: [removed(0, "f".repeat(64))] }], 1);
    await expect(verifyRead(unknown.read, unknown.chain)).rejects.toThrow(/not a row/);
  });

  it("rejects a row that publishes anything beyond decision 119's fields", async () => {
    const extra = canonicalJson({ blind: salt(1, "b"), pub: { ...JSON.parse(row(1, 0)).pub, call: "W9XYZ" } });
    const { chain, read } = await build([{ rows: [extra] }], 1);
    await expect(verifyRead(read, chain)).rejects.toThrow(/fields/);
  });

  it("rejects hours that are missing, out of order, or not in the chain", async () => {
    const { chain, read } = await build([{}, {}, {}], 2);
    const [h0, h1] = read.graded;
    await expect(verifyRead({ ...read, graded: [h1, h0] }, chain)).rejects.toThrow(/graded hours/);
    await expect(verifyRead({ ...read, graded: [h0], after: read.after }, chain)).rejects.toThrow(/graded hours/);
    await expect(verifyRead(read, chain.slice(0, 2))).rejects.toThrow(/not in the chain/);
  });

  it("rejects a read whose later hours stop short, which would hide an undo (the review's repro)", async () => {
    const la = await leafOf(row(1, 0));
    const { chain, read } = await build([{ gone: [la] }, { lines: [removed(0, la)] }, { lines: [restored(0, la)] }], 1);
    await expect(verifyRead(read, chain)).rejects.toThrow(/restored/);
    await expect(verifyRead({ ...read, after: read.after.slice(0, 1) }, chain)).rejects.toThrow(/later hours/);
  });

  it("rejects a read whose graded hours start after its version does, dropping their rows (the review's repro)", async () => {
    const { chain, read } = await build([{ rows: [row(1, 0)] }, { rows: [row(2, 1)] }, {}], 2);
    await expect(verifyRead({ ...read, graded: read.graded.slice(1) }, chain)).rejects.toThrow(/graded hours/);
  });

  it("rejects a read that stops before the newest hour hashed when it was made (the security scan's)", async () => {
    const { chain, read } = await build([{}, {}, {}, {}], 1);
    const short = { ...read, until: name(2), after: read.after.slice(0, 2) };
    await expect(verifyRead(short, chain)).rejects.toThrow(/newest hour/);
    // A read made before the graded hours were all hashed is refused too.
    await expect(verifyRead({ ...read, at: new Date(H0 + 60_000).toISOString() }, chain)).rejects.toThrow(/newest hour/);
  });

  it("rejects a row of another version", async () => {
    const { chain, read } = await build([{ rows: [row(1, 0)] }], 1);
    await expect(verifyRead({ ...read, version: 2 }, chain)).rejects.toThrow(/version/);
  });

  it("checks a row of another version by its version and hash alone, and refuses one of the read's own held back", async () => {
    const [a, early] = [row(1, 0), row(2, 0, "ZL3CC", 0)];
    const { chain, read } = await build([{ rows: [a], others: [early] }, { lines: [removed(0, await leafOf(early))] }], 1);
    expect(await verifyRead(read, chain)).toEqual({ hours: 1, rows: 1, removed: 0 });
    const h = read.graded[0] as { others: { version: number; row: string }[] };
    // Claiming the held-back row is of another version than it is breaks the commitment...
    await expect(verifyRead({ ...read, graded: [{ ...h, others: [{ ...h.others[0]!, version: 2 }] }] }, chain)).rejects.toThrow(/commitment/);
    // ...and a row of the read's own version cannot be held back.
    const own = await build([{ rows: [], others: [a] }], 1);
    await expect(verifyRead(own.read, own.chain)).rejects.toThrow(/held back/);
  });

  it("rejects a version that is not a whole number, so a read's own row cannot be held back as \"1\" (the security scan's)", async () => {
    const a = row(1, 0);
    const own = await build([{ rows: [], others: [a] }], 1);
    const h = own.read.graded[0] as { others: { version: unknown; row: string }[] };
    // "1" hashes to the same leaf as 1, so only the type check stops it.
    await expect(verifyRead({ ...own.read, graded: [{ ...h, others: [{ ...h.others[0]!, version: "1" }] }] }, own.chain)).rejects.toThrow(/whole number/);
    const { chain, read } = await build([{ rows: [a] }], 1);
    await expect(verifyRead({ ...read, version: "1" }, chain)).rejects.toThrow(/whole number/);
    const text = canonicalJson({ blind: salt(100, "b"), pub: { ...JSON.parse(a).pub, version: "1" } });
    const str = await build([{ rows: [text] }], 1);
    await expect(verifyRead({ ...str.read, version: "1" }, str.chain)).rejects.toThrow(/whole number/);
  });

  it("runs from the command line, exiting non-zero on a broken read", async () => {
    const { chain, read } = await build([{ rows: [row(1, 0)] }], 1);
    const dir = mkdtempSync(join(tmpdir(), "osn-read-"));
    writeFileSync(join(dir, "read.json"), JSON.stringify(read));
    writeFileSync(join(dir, "v0.jsonl"), chain.map((e) => JSON.stringify(e) + "\n").join(""));
    const run = () => execFileSync(process.execPath, ["tools/verify-read.mjs", join(dir, "read.json"), join(dir, "v0.jsonl")], { encoding: "utf8" });
    expect(run()).toMatch(/1 graded hour/);
    writeFileSync(join(dir, "read.json"), JSON.stringify({ ...read, graded: [{ ...(read.graded[0] as object), rows: [] }] }));
    expect(run).toThrow();
  });

  it("writes the owner's read without the blind salts for publication, and will not check it otherwise (D3)", async () => {
    const { chain, read } = await build([{ rows: [row(1, 0)] }], 1);
    const owners = { ...read, owner_only: { blind_salts: { [name(0)]: salt(0, "b") } } };
    expect(publishable(owners)).toEqual(read);
    expect(await verifyRead(owners, chain)).toEqual(await verifyRead(read, chain));
    const dir = mkdtempSync(join(tmpdir(), "osn-read-"));
    writeFileSync(join(dir, "read.json"), JSON.stringify(owners));
    writeFileSync(join(dir, "v0.jsonl"), chain.map((e) => JSON.stringify(e) + "\n").join(""));
    const args = ["tools/verify-read.mjs", join(dir, "read.json"), join(dir, "v0.jsonl")];
    expect(() => execFileSync(process.execPath, args, { encoding: "utf8", stdio: "pipe" })).toThrow(/owner_only/);
    expect(execFileSync(process.execPath, [...args, "--publish", join(dir, "out.json")], { encoding: "utf8" })).toMatch(/without the owner's blind salts/);
    const out = readFileSync(join(dir, "out.json"), "utf8");
    expect(JSON.parse(out)).toEqual(read);
    expect(out).not.toContain(salt(0, "b"));
  });
});
