// Decision 118's tamper evidence, with decision 119's rows: a hash chain over each UTC
// hour's grading rows, built on the hourly alarm and copied hour by hour into the public
// repository by a workflow there (tools/fingerprints.mjs checks each link before it
// commits). At a version's read the graded hours are opened, and tools/verify-read.mjs
// checks them against that copy.
//
// A grading row is one call record, with the kept-copy entry it is graded by:
//   row   = canonical {blind, pub}
//   pub   = decision 119's public part: {band, called, contact, db, hour, mode, op, p, version}
//   blind = SHA-256(blind salt + "\n" + canonical {copy, marker, record}), the record whole,
//           the copy entry whole (or null) and the address marker the record came with
//           (decision 34), so everything else enters the hash but stays private. (Rows
//           hashed before 2026-12-07's change hashed {copy, record} alone; no version's
//           rows did.)
// A line is canonical {hour, removed: leaf} or {hour, restored: leaf}: a removal or undo
// (decision 75) of a row of an hour already hashed, committed in a later hour. A call set
// aside when its hour is hashed has its row in the hour all the same, removed by a line of a
// later hour, so that an undo can restore it. A call that stands while a removal made before it
// came holds its copy back has two rows in the hour: without the copy, and with it, removed so.
// Or a line is canonical {calls, midnight, operators, version}: what the server counted for the
// version's read size at one UTC midnight, the counted calls and the operators who made them, both
// null under five operators, as GET /v0/stats hides them.
// From the 14th midnight after a version's start to its read there is one for each,
// and the read is at the first that meets the size. It is written once the server has counted that
// midnight, in small steps in the minutes after the hourly alarm that follows it, and committed in
// the hour before the midnight, or in a later one after missed alarms.
// For the hour starting at `hour` (written as 2027-01-15T08:00:00Z):
//   leaf       = SHA-256(version + "\n" + SHA-256(row)), `version` being the row's
//                pub.version, or SHA-256(line). A read shows a row of another version
//                than its own by {version, row: SHA-256(row)} alone, so the verifier can
//                tell it is not the version's without seeing it. (Rows hashed before
//                versions were built, with version null, have leaf SHA-256(row).)
//   digest(L)  = SHA-256 of the leaves L, sorted, joined by "\n" (of nothing when L is empty)
//   rows part  = SHA-256(salt + "\n" + digest(leaves of every row hashed in the hour))
//   lines part = SHA-256(line salt + "\n" + digest(leaves of the lines committed in it))
//   commitment = SHA-256(hour + "\n" + rows part + "\n" + lines part)
//   hash       = SHA-256(previous hash + "\n" + hour + "\n" + commitment)
// all as lowercase hex, the first hour's previous hash being GENESIS. The salts are 32
// random bytes each, fresh every hour, empty hours included. The salt and line salt are
// published at the read for the hours it opens; the blind salt never is: the owner alone
// is given it, for the graded hours, so the owner's grader can bind the private export to
// the rows (D3, 2026-12-07). "Canonical" is JSON with keys sorted at every depth (by
// UTF-16 code unit), no spaces, strings and numbers as ECMAScript JSON.stringify writes
// them (numbers in their shortest round-trip form, so 0.31, -14, 1e-7).
// Only type imports, so tools can load this file under plain Node.
import type { NoteScore } from "./gate0";
import type { CallOutcome } from "./intake";

export const GENESIS = "0".repeat(64);
const HOUR_MS = 3_600_000;

export async function sha256(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The name of the UTC hour starting at `ms`. */
export const hourName = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** Keys sorted at every depth, so a row is written one way only. */
const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted)
  : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)]))
  : v;

export const canonicalJson = (v: unknown) => JSON.stringify(sorted(v));

/**
 * Decision 119: what a row shows at the read. `op` numbers the operator (by base callsign)
 * within the version; `hour` is the UTC hour of the call; `p` the score the kept copy gave
 * (null where none); `contact` the record's `ok`; `db` the record's `snr`; `called` the
 * station called, as the record gives it; `version` the version the kept copy names
 * (decision 118; 0 for a copy kept before versions), or for a call no copy grades, the
 * version in force when it was made.
 */
export const publicPart = (op: number, version: number, r: CallOutcome, copy: NoteScore | null) => ({
  op, hour: hourName(Math.floor(r.t / 3600) * HOUR_MS), band: r.band, mode: r.mode, p: copy?.p ?? null, version, contact: r.ok, db: r.snr, called: r.dx,
});

export const blind = (blindSalt: string, record: CallOutcome, copy: NoteScore | null, marker: string) =>
  sha256(`${blindSalt}\n${canonicalJson({ record, copy, marker })}`);

export const gradingRow = (pub: ReturnType<typeof publicPart>, blindHex: string) => canonicalJson({ blind: blindHex, pub });

/** A row's leaf: its version, then its hash, so a read can show the version of a row it does not open. */
export const rowLeaf = async (version: number, row: string) => sha256(`${version}\n${await sha256(row)}`);

export const removalLine = (hour: string, leaf: string, undo = false) => canonicalJson(undo ? { hour, restored: leaf } : { hour, removed: leaf });

/** What was counted at the UTC midnight `midnight` (its hourName) for `version`'s read size; both counts, or both null. */
export const midnightLine = (version: number, midnight: string, calls: number | null, operators: number | null) => canonicalJson({ calls, midnight, operators, version });

export const digest = (leaves: string[]) => sha256([...leaves].sort().join("\n"));

export const part = (salt: string, digest: string) => sha256(`${salt}\n${digest}`);

export const commitment = (hour: string, rowsPart: string, linesPart: string) => sha256(`${hour}\n${rowsPart}\n${linesPart}`);

export const link = (prev: string, hour: string, commitment: string) => sha256(`${prev}\n${hour}\n${commitment}`);
