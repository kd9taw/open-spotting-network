// Checks a version's published read (decisions 118 and 119) against the outside copy of
// the hourly chain: recomputes each hour's commitment from its salts, rows and lines, and
// checks that every row shown as removed was removed by a line committed after its hour,
// and not undone. Then checks the read's midnight by the count lines in those hours: one for each
// midnight from the 14th day after the version's start, the read being at the first that meets
// decision 151's size (tools/midnight-lines.mjs). Exits non-zero on any mismatch. The rule is in
// src/fingerprints.ts.
//
// It prints each count beside what the read shows of that midnight, so that one resting on rows
// removed since is seen, and lists the lines committed late (countsSaid): neither is a mismatch.
//
// It also lists the removals and undos committed in the 48 hours of the chain before the read, as
// the hour and the number of call rows, since one of those can have moved the read a day.
//
//   node tools/verify-read.mjs <read.json> <fingerprints/v0.jsonl>
//
// The read file: {v: 1, version, from, to, until, at, graded: [...], after: [...]}, where
// each graded hour is {hour, salt, rows, others, gone, line_salt, lines} (rows and lines as
// the exact strings hashed, others as {version, row: SHA-256 of the row} for each row of
// another version, which the read does not open, gone as the leaves of rows removed since or
// set aside by a removal when hashed;
// a row's leaf is SHA-256(version + "\n" + SHA-256(row))) and each later hour is
// {hour, rows_part, line_salt, lines}, which shows its lines without its rows. The graded
// hours are exactly from to the hour before `to`, the later ones exactly `to` to `until`,
// and `until` is the newest hour hashed at `at`, the read's time: two hours before the
// hour `at` falls in. Anyone checks `from` and `to` against the announced versions, and
// `at` against when the read was published; this script prints all four.
// It does not work any p out again: a row carries its p, not the h, basis, dB or kept inputs
// it came from. tools/grade-version.mjs does that from the owner's export, for a contact step
// or a form (decision 153) alike; here a form's read is checked as any other.
//
// The owner's read, as POST /v0/versions/read gives it, also holds `owner_only`: the blind
// salts of the graded hours, for the owner's grader (tools/grade-version.mjs; D3). They are
// never published. `--publish out.json` checks the read and writes it without them, the
// copy to publish; this script refuses to check a read holding them otherwise.
//
//   node tools/verify-read.mjs <owner's read.json> <fingerprints/v0.jsonl> --publish <out.json>
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { appendable } from "./fingerprints.mjs";
import { midnightLines, countsSaid } from "./midnight-lines.mjs";

const HOUR_MS = 3_600_000;
const PUBLIC = "band,called,contact,db,hour,mode,op,p,version";
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const digest = (leaves) => sha256([...leaves].sort().join("\n"));
const part = (salt, d) => sha256(`${salt}\n${d}`);
const leaf = (version, rowHash) => sha256(`${version}\n${rowHash}`);

/** The read as published: everything but the owner's blind salts (D3). */
export const publishable = ({ owner_only: _owner, ...read }) => read;

/**
 * The whole check of a version's read: verifyHours, then its count lines (midnightLines; `size` is
 * decision 151's unless given: the tests give a smaller one). Throws on any mismatch. Beside
 * verifyHours' figures it returns the number of midnights counted, their lines (`counts`) and, for
 * the last 48 graded hours, those with removals or undos committed in them, and how many rows each took out or put back.
 */
export async function verifyRead(read, chain, size) {
  const hours = await verifyHours(read, chain);
  const counts = midnightLines(read, size);
  const changes = read.graded.slice(-48).flatMap((e) => {
    const lines = e.lines.map((l) => JSON.parse(l));
    const removed = lines.filter((l) => l.removed !== undefined).length, restored = lines.filter((l) => l.restored !== undefined).length;
    return removed + restored ? [{ hour: e.hour, removed, restored }] : [];
  });
  return { ...hours, midnights: counts.length, counts, changes };
}

/** The read's hours against the chain. Throws on any mismatch; returns the number of graded hours, rows shown and rows removed. */
export async function verifyHours(read, chain) {
  await appendable(chain, []);
  const byHour = new Map(chain.map((e) => [e.hour, e]));
  /** The names of the hours from `a` to `b` (ms), both included. */
  const hoursFrom = (a, b) => {
    const names = [];
    for (let t = a; t <= b; t += HOUR_MS) names.push(new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z"));
    return names.join();
  };
  // A version is a whole number: "1" hashes to the same leaf as 1, so a string would slip
  // a row of the read's own version past the checks below.
  if (!Number.isInteger(read.version)) throw new Error(`the read's version ${JSON.stringify(read.version)} is not a whole number`);
  const newest = Math.floor(Date.parse(read.at) / HOUR_MS) * HOUR_MS - 2 * HOUR_MS;
  if (!(Date.parse(read.until) === newest)) throw new Error(`the read stops at ${read.until}, not at the newest hour hashed at ${read.at}`);
  if (!(Date.parse(read.from) < Date.parse(read.to) && Date.parse(read.to) <= newest + HOUR_MS)) throw new Error(`the read's hours from ${read.from} to ${read.to} are not all hashed by its newest hour, ${read.until}`);
  if (read.graded.map((e) => e.hour).join() !== hoursFrom(Date.parse(read.from), Date.parse(read.to) - HOUR_MS)) throw new Error(`the graded hours are not exactly ${read.from} to the hour before ${read.to}`);
  if (read.after.map((e) => e.hour).join() !== hoursFrom(Date.parse(read.to), Date.parse(read.until))) throw new Error(`the later hours are not exactly ${read.to} to ${read.until}`);
  const entries = [...read.graded, ...read.after];
  const leaves = new Map(); // graded hour -> { rows: Set, gone: Set }
  const lines = []; // { at, hour, leaf, removed }
  let rows = 0, removed = 0;
  for (const [i, e] of entries.entries()) {
    const kept = byHour.get(e.hour);
    if (!kept) throw new Error(`hour ${e.hour} is not in the chain`);
    let rowsPart = e.rows_part;
    if (i < read.graded.length) {
      for (const r of e.rows) {
        const o = JSON.parse(r);
        if (Object.keys(o).sort().join() !== "blind,pub" || Object.keys(o.pub).sort().join() !== PUBLIC) throw new Error(`hour ${e.hour}: a row has other fields than decision 119's: ${r}`);
        if (!Number.isInteger(o.pub.version)) throw new Error(`hour ${e.hour}: a row's version ${JSON.stringify(o.pub.version)} is not a whole number`);
        if (o.pub.version !== read.version) throw new Error(`hour ${e.hour}: a row of version ${o.pub.version} in the read of version ${read.version}`);
      }
      for (const o of e.others) {
        if (!Number.isInteger(o.version)) throw new Error(`hour ${e.hour}: a held-back row's version ${JSON.stringify(o.version)} is not a whole number`);
        if (o.version === read.version) throw new Error(`hour ${e.hour}: a row of version ${o.version} is held back from its own read`);
      }
      const shown = e.rows.map((r) => leaf(JSON.parse(r).pub.version, sha256(r)));
      const others = e.others.map((o) => leaf(o.version, o.row));
      leaves.set(e.hour, { rows: new Set(shown), others: new Set(others), gone: new Set(e.gone) });
      rowsPart = part(e.salt, digest([...shown, ...others, ...e.gone]));
      rows += e.rows.length;
      removed += e.gone.length;
    }
    const c = sha256(`${e.hour}\n${rowsPart}\n${part(e.line_salt, digest(e.lines.map(sha256)))}`);
    if (c !== kept.commitment) throw new Error(`hour ${e.hour}: the commitment does not match the chain`);
    for (const l of e.lines) {
      const o = JSON.parse(l);
      if (o.midnight !== undefined) continue; // a count line: midnightLines
      const leaf = o.removed ?? o.restored;
      if (Date.parse(o.hour) >= Date.parse(e.hour)) throw new Error(`hour ${e.hour}: a line about ${o.hour} was committed before that hour was hashed`);
      lines.push({ at: Date.parse(e.hour), hour: o.hour, leaf, removed: o.removed !== undefined });
    }
  }
  // The last line about each graded row decides: removed rows are gone, restored ones shown.
  const last = new Map();
  for (const l of lines) {
    const h = leaves.get(l.hour);
    if (!h) continue; // about an hour this read does not open
    if (!h.rows.has(l.leaf) && !h.others.has(l.leaf) && !h.gone.has(l.leaf)) throw new Error(`hour ${l.hour}: a line names ${l.leaf}, which is not a row of that hour`);
    const key = `${l.hour} ${l.leaf}`;
    if (last.get(key)?.at === l.at) throw new Error(`hour ${l.hour}: two lines about one row in one hour`);
    last.set(key, l);
  }
  for (const [hour, h] of leaves) {
    for (const leaf of h.gone) {
      const l = last.get(`${hour} ${leaf}`);
      if (!l) throw new Error(`hour ${hour}: row ${leaf} is shown as removed, but no removal of it was committed`);
      if (!l.removed) throw new Error(`hour ${hour}: row ${leaf} is shown as removed, but its removal was restored`);
    }
    for (const leaf of h.rows) {
      const l = last.get(`${hour} ${leaf}`);
      if (l?.removed) throw new Error(`hour ${hour}: row ${leaf} is shown, but it was removed`);
    }
  }
  return { hours: read.graded.length, rows, removed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const i = args.indexOf("--publish");
  const out = i < 0 ? undefined : args.splice(i, 2)[1];
  const [readFile, chainFile] = args;
  if (!readFile || !chainFile || args.length !== 2 || (i >= 0 && !out)) {
    console.error("usage: node tools/verify-read.mjs <read.json> <fingerprints/v0.jsonl> [--publish <out.json>]");
    process.exit(2);
  }
  try {
    const given = JSON.parse(readFileSync(readFile, "utf8"));
    if (given.owner_only !== undefined && !out) throw new Error("this read holds the owner's blind salts (owner_only), which are never published: check it with --publish <out.json>, and publish that file");
    const read = publishable(given);
    const chain = readFileSync(chainFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const r = await verifyRead(read, chain);
    console.log(`ok: ${r.hours} graded hour(s), ${r.rows} row(s) shown, ${r.removed} removed`);
    console.log(`version ${read.version}: graded ${read.from} to before ${read.to}, lines to ${read.until}, read at ${read.at}`);
    console.log(`${r.midnights} midnight(s) counted from the 14th day, the read at the first that meets the size`);
    for (const l of countsSaid(r.counts)) console.log(l);
    console.log(`removals and undos committed in the 48 hours before the read: ${r.changes.length ? "" : "none"}`);
    for (const c of r.changes) console.log(`  ${c.hour}: ${c.removed} row(s) removed, ${c.restored} put back`);
    if (out) {
      writeFileSync(out, `${JSON.stringify(read)}\n`);
      console.log(`wrote ${out}: the read to publish, without the owner's blind salts`);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
