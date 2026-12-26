// The public check of a version's read (decisions 118 and 119): from the published read
// file and the outside copy of the chain, anyone recomputes every graded hour's commitment
// and checks each removal. Built here from the server's own functions, then broken.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GENESIS, canonicalJson, commitment, digest, hourName, link, part, rowLeaf, sha256 } from "../src/fingerprints";
import { SIZE, countsSaid } from "./midnight-lines.mjs";
import { publishable, verifyHours, verifyRead } from "./verify-read.mjs";

const H0 = Date.UTC(2027, 0, 23); // a version's start
const name = (i: number) => hourName(H0 + i * 3_600_000);
const salt = (i: number, k: string) => `${k}${i}`.padStart(64, "0");
const row = (op: number, i: number, called = "K1ABC", version = 1) =>
  canonicalJson({ blind: salt(op * 100 + i, "b"), pub: { band: "20m", called, contact: true, db: -14, hour: name(i), mode: "FT8", op, p: 0.31, version } });
const removed = (i: number, leaf: string) => canonicalJson({ hour: name(i), removed: leaf });
const restored = (i: number, leaf: string) => canonicalJson({ hour: name(i), restored: leaf });

const count = (day: number, calls: number | null, operators: number | null, version = 1) => canonicalJson({ version, midnight: name(24 * day), calls, operators });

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

/** A version's read at the midnight `days` after its start, two hours of lines after it: `lines` by the day whose last hour commits them, and other hours' contents. */
function version(lines: Record<number, string[]>, days: number, hours: Record<number, Spec> = {}) {
  const specs: Spec[] = Array.from({ length: days * 24 + 2 }, (_, i) => ({ ...hours[i] }));
  for (const [day, l] of Object.entries(lines)) {
    const s = specs[Number(day) * 24 - 1]!;
    s.lines = [...(s.lines ?? []), ...l];
  }
  return build(specs, days * 24);
}

describe("the count lines of a read", () => {
  const short = count(7, 2999, 150), few = count(8, 3000, 149), met = count(9, 3000, 150);
  const check = async (lines: Record<number, string[]>, days: number, hours?: Record<number, Spec>) => {
    const { chain, read } = await version(lines, days, hours);
    return verifyRead(read, chain);
  };

  it("accepts one line a midnight from the 7th day, the read at the first that meets decision 151's size", async () => {
    expect(SIZE).toEqual({ calls: 3000, operators: 150, days: 7 });
    const got = await check({ 7: [short], 8: [few], 9: [met] }, 9);
    expect(got).toMatchObject({ hours: 216, rows: 0, removed: 0, midnights: 3, changes: [] });
    expect(got.counts.map((l) => l.late)).toEqual([0, 0, 0]);
    expect(countsSaid(got.counts).at(-1)).toMatch(/count lines late in the chain .*: none$/);
    // A late one, after missed alarms, is still that midnight's, and is listed.
    const late = await check({ 7: [short], 9: [few, met] }, 9);
    expect(late.midnights).toBe(3);
    expect(countsSaid(late.counts).slice(-2)).toEqual([expect.stringMatching(/count lines late in the chain .*: 1$/), `  ${name(8 * 24)}: 24 hour(s) late, in hour ${name(9 * 24 - 1)}`]);
  });

  it("refuses a missing, doubled, stray, early or malformed line", async () => {
    await expect(check({ 7: [short], 9: [met] }, 9)).rejects.toThrow(/no count line for the midnight 2027-01-31/);
    await expect(check({}, 7)).rejects.toThrow(/no count line/);
    await expect(check({ 7: [short], 8: [few], 9: [met, few] }, 9)).rejects.toThrow(/two count lines for the midnight 2027-01-31/);
    await expect(check({ 6: [count(6, null, null)], 7: [count(7, 3000, 150)] }, 7)).rejects.toThrow(/not one from/);
    await expect(check({ 7: [count(7, 3000, 150)] }, 7, { 169: { lines: [count(8, 3000, 150)] } })).rejects.toThrow(/committed before it|not one from/);
    await expect(check({ 7: [count(7, 3000, 150)], 6: [] }, 7, { 166: { lines: [count(7, 3000, 150)] }, 167: {} })).rejects.toThrow(/committed before it/);
    for (const bad of [{ calls: 3000.5 }, { operators: 4 }, { operators: "150" }, { version: "1" }, { midnight: "2027-01-30T01:00:00Z" }, { note: 1 }]) {
      await expect(check({ 7: [canonicalJson({ ...JSON.parse(count(7, 3000, 150)), ...bad })] }, 7), JSON.stringify(bad)).rejects.toThrow(/malformed/);
    }
  }, 30_000);

  it("refuses a read not at the first midnight that meets the size, or not at a midnight it may be at", async () => {
    await expect(check({ 7: [count(7, 3000, 150)], 8: [count(8, 3000, 150)] }, 8)).rejects.toThrow(/already met at the midnight 2027-01-30/);
    await expect(check({ 7: [short] }, 7)).rejects.toThrow(/not met at the read/);
    await expect(check({ 7: [count(7, null, null)] }, 7)).rejects.toThrow(/not met at the read/);
    await expect(check({ 6: [count(6, 3000, 150)] }, 6)).rejects.toThrow(/not at a midnight from 7/);
  });

  it("refuses a line hiding one count alone, or a count under the floor", async () => {
    for (const half of [count(7, 3000, null), count(7, null, 150), count(7, null, 4)]) {
      await expect(check({ 7: [half] }, 7), half).rejects.toThrow(/malformed/);
    }
  });

  it("accepts a line hiding both counts, says so, and never takes it for one that meets the size", async () => {
    const got = await check({ 7: [count(7, null, null)], 8: [count(8, 3000, 150)] }, 8);
    expect(got.counts).toMatchObject([{ calls: null, operators: null }, { calls: 3000, operators: 150 }]);
    expect(countsSaid(got.counts)).toContain(`  ${name(7 * 24)}: fewer than 5 operators were counted, so the count of their calls is not shown; scored calls shown 0 from 0; removed rows 0`);
    // Not even a size of nothing, which 0 calls from 0 operators would meet.
    const none = { calls: 0, operators: 0, days: 7 }, { chain, read } = await version({ 7: [count(7, null, null)] }, 7);
    await expect(verifyRead(read, chain, none)).rejects.toThrow(/not met at the read/);
    expect(countsSaid(got.counts.slice(0, 1), none).join("\n")).toMatch(/\n    below the size, but/);
  });

  it("lists the removals and undos from the hour two days before the 7th midnight, and none of the hour before it", async () => {
    const gone = await Promise.all([row(1, 0), row(2, 0), row(3, 0)].map(leafOf));
    const got = await check({ 7: [count(7, 3000, 150)] }, 7, { 0: { gone }, 119: { lines: [removed(0, gone[0]!)] }, 120: { lines: [removed(0, gone[1]!)] }, 121: { lines: [removed(0, gone[2]!)] } });
    expect(got.changes).toEqual([{ hour: name(5 * 24), removed: 1, restored: 0 }, { hour: name(5 * 24 + 1), removed: 1, restored: 0 }]);
  });

  it("leaves another version's lines to that version's read", async () => {
    expect(await check({ 7: [count(7, 3000, 150), count(7, null, null, 2)] }, 7)).toMatchObject({ midnights: 1 });
    await expect(check({ 7: [count(7, 3000, 150, 2)] }, 7)).rejects.toThrow(/no count line/);
  });
});

describe("the read verifier", () => {
  it("accepts a read whose rows, removals and undos all match the chain", async () => {
    const [a, b, c] = [row(1, 0), row(2, 0), row(1, 1, "QA1XYZ")];
    const [la, lb] = [await leafOf(a), await leafOf(b)];
    const { chain, read } = await build([
      { rows: [a], gone: [lb] },
      { rows: [c], lines: [removed(0, la), removed(0, lb)] },
      { lines: [restored(0, la)] }, // after the graded hours
    ], 2);
    expect(await verifyHours(read, chain)).toEqual({ hours: 2, rows: 2, removed: 1 });
  });

  it("rejects an edited row, a hidden row and a wrong salt", async () => {
    const { chain, read } = await build([{ rows: [row(1, 0), row(2, 0)] }], 1);
    const h = read.graded[0] as { rows: string[]; salt: string };
    const edit = (x: object) => verifyHours({ ...read, graded: [{ ...h, ...x }] }, chain);
    await expect(edit({ rows: [h.rows[0]!.replace("0.31", "0.32"), h.rows[1]] })).rejects.toThrow(/commitment/);
    await expect(edit({ rows: [h.rows[0]] })).rejects.toThrow(/commitment/);
    await expect(edit({ salt: salt(9, "s") })).rejects.toThrow(/commitment/);
  });

  it("rejects a row called removed with no removal committed, or one undone since", async () => {
    const a = row(1, 0);
    const la = await leafOf(a);
    const none = await build([{ gone: [la] }, {}], 1);
    await expect(verifyHours(none.read, none.chain)).rejects.toThrow(/no removal/);
    const undone = await build([{ gone: [la] }, { lines: [removed(0, la)] }, { lines: [restored(0, la)] }], 1);
    await expect(verifyHours(undone.read, undone.chain)).rejects.toThrow(/restored/);
    const live = await build([{ rows: [a] }, { lines: [removed(0, la)] }], 1);
    await expect(verifyHours(live.read, live.chain)).rejects.toThrow(/removed/);
  });

  it("rejects a removal committed no later than the hour it removes from, or of an unknown row", async () => {
    const la = await leafOf(row(1, 0));
    const same = await build([{ gone: [la], lines: [removed(0, la)] }], 1);
    await expect(verifyHours(same.read, same.chain)).rejects.toThrow(/before/);
    const unknown = await build([{ rows: [row(1, 0)] }, { lines: [removed(0, "f".repeat(64))] }], 1);
    await expect(verifyHours(unknown.read, unknown.chain)).rejects.toThrow(/not a row/);
  });

  it("rejects a row that publishes anything beyond decision 119's fields", async () => {
    const extra = canonicalJson({ blind: salt(1, "b"), pub: { ...JSON.parse(row(1, 0)).pub, call: "W9XYZ" } });
    const { chain, read } = await build([{ rows: [extra] }], 1);
    await expect(verifyHours(read, chain)).rejects.toThrow(/fields/);
  });

  it("rejects hours that are missing, out of order, or not in the chain", async () => {
    const { chain, read } = await build([{}, {}, {}], 2);
    const [h0, h1] = read.graded;
    await expect(verifyHours({ ...read, graded: [h1, h0] }, chain)).rejects.toThrow(/graded hours/);
    await expect(verifyHours({ ...read, graded: [h0], after: read.after }, chain)).rejects.toThrow(/graded hours/);
    await expect(verifyHours(read, chain.slice(0, 2))).rejects.toThrow(/not in the chain/);
  });

  it("rejects a read whose later hours stop short, which would hide an undo (the review's repro)", async () => {
    const la = await leafOf(row(1, 0));
    const { chain, read } = await build([{ gone: [la] }, { lines: [removed(0, la)] }, { lines: [restored(0, la)] }], 1);
    await expect(verifyHours(read, chain)).rejects.toThrow(/restored/);
    await expect(verifyHours({ ...read, after: read.after.slice(0, 1) }, chain)).rejects.toThrow(/later hours/);
  });

  it("rejects a read whose graded hours start after its version does, dropping their rows (the review's repro)", async () => {
    const { chain, read } = await build([{ rows: [row(1, 0)] }, { rows: [row(2, 1)] }, {}], 2);
    await expect(verifyHours({ ...read, graded: read.graded.slice(1) }, chain)).rejects.toThrow(/graded hours/);
  });

  it("rejects a read that stops before the newest hour hashed when it was made (the security scan's)", async () => {
    const { chain, read } = await build([{}, {}, {}, {}], 1);
    const short = { ...read, until: name(2), after: read.after.slice(0, 2) };
    await expect(verifyHours(short, chain)).rejects.toThrow(/newest hour/);
    // A read made before the graded hours were all hashed is refused too.
    await expect(verifyHours({ ...read, at: new Date(H0 + 60_000).toISOString() }, chain)).rejects.toThrow(/newest hour/);
  });

  it("rejects a row of another version", async () => {
    const { chain, read } = await build([{ rows: [row(1, 0)] }], 1);
    await expect(verifyHours({ ...read, version: 2 }, chain)).rejects.toThrow(/version/);
  });

  it("checks a row of another version by its version and hash alone, and refuses one of the read's own held back", async () => {
    const [a, early] = [row(1, 0), row(2, 0, "QL3CC", 0)];
    const { chain, read } = await build([{ rows: [a], others: [early] }, { lines: [removed(0, await leafOf(early))] }], 1);
    expect(await verifyHours(read, chain)).toEqual({ hours: 1, rows: 1, removed: 0 });
    const h = read.graded[0] as { others: { version: number; row: string }[] };
    // Claiming the held-back row is of another version than it is breaks the commitment...
    await expect(verifyHours({ ...read, graded: [{ ...h, others: [{ ...h.others[0]!, version: 2 }] }] }, chain)).rejects.toThrow(/commitment/);
    // ...and a row of the read's own version cannot be held back.
    const own = await build([{ rows: [], others: [a] }], 1);
    await expect(verifyHours(own.read, own.chain)).rejects.toThrow(/held back/);
  });

  it("rejects a version that is not a whole number, so a read's own row cannot be held back as \"1\" (the security scan's)", async () => {
    const a = row(1, 0);
    const own = await build([{ rows: [], others: [a] }], 1);
    const h = own.read.graded[0] as { others: { version: unknown; row: string }[] };
    // "1" hashes to the same leaf as 1, so only the type check stops it.
    await expect(verifyHours({ ...own.read, graded: [{ ...h, others: [{ ...h.others[0]!, version: "1" }] }] }, own.chain)).rejects.toThrow(/whole number/);
    const { chain, read } = await build([{ rows: [a] }], 1);
    await expect(verifyHours({ ...read, version: "1" }, chain)).rejects.toThrow(/whole number/);
    const text = canonicalJson({ blind: salt(100, "b"), pub: { ...JSON.parse(a).pub, version: "1" } });
    const str = await build([{ rows: [text] }], 1);
    await expect(verifyHours({ ...str.read, version: "1" }, str.chain)).rejects.toThrow(/whole number/);
  });

  it("runs from the command line, exiting non-zero on a broken read", async () => {
    const la = await leafOf(row(2, 0));
    const { chain, read } = await version({ 7: [count(7, 3000, 150)] }, 7, { 0: { rows: [row(1, 0)], gone: [la] }, 130: { lines: [removed(0, la)] } });
    const dir = mkdtempSync(join(tmpdir(), "osn-read-"));
    writeFileSync(join(dir, "read.json"), JSON.stringify(read));
    writeFileSync(join(dir, "v0.jsonl"), chain.map((e) => JSON.stringify(e) + "\n").join(""));
    const run = () => execFileSync(process.execPath, ["tools/verify-read.mjs", join(dir, "read.json"), join(dir, "v0.jsonl")], { encoding: "utf8" });
    expect(run()).toMatch(/168 graded hour/);
    expect(run()).toMatch(/1 midnight\(s\) counted/);
    // One scored call shown, one row removed: accepted, and said to be more than the read supports.
    expect(run()).toMatch(/3000 calls from 150 operators; scored calls shown 1 from 1; removed rows 1\n    the read does not support this count: with every removed row it gives at most 2 calls from 2 operators\. This check does not refuse the line for that\n/);
    expect(run()).toMatch(/before its midnight\): none/);
    expect(run()).toMatch(new RegExp(`to the pull, rows of any version\\. An hour here .*:\\n  ${name(130)}: 1 row\\(s\\) removed, 0 put back\\n`));
    writeFileSync(join(dir, "read.json"), JSON.stringify({ ...read, graded: [{ ...(read.graded[0] as object), rows: [] }, ...read.graded.slice(1)] }));
    expect(run).toThrow();
  });

  it("writes the owner's read without the blind salts for publication, and will not check it otherwise (D3)", async () => {
    const { chain, read } = await version({ 7: [count(7, 3000, 150)] }, 7, { 0: { rows: [row(1, 0)] } });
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
