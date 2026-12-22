// The count lines of a version's read, for tools/verify-read.mjs and tools/grade-version.mjs. At
// each midnight UTC from the 14th after the version's start the server writes what it counted into
// the hourly chain, and the version is read at the first midnight whose line meets decision 151's
// size. The line is {calls, midnight, operators, version} (src/fingerprints.ts midnightLine).
// Here, and not in either tool, since the grader's worker may load neither's command line.
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The read's conditions (decision 151): src/gate0.ts MIN_ATTEMPTS and MIN_USERS, src/versions.ts READ_FROM_MS. */
export const SIZE = { calls: 3000, operators: 150, days: 14 };
/** The latest read, in days after the start: src/versions.ts READ_BY_MS. */
const LATEST_DAYS = 56;
/** Fewer operators than this are written as null: src/stats.ts FLOOR. */
export const FLOOR = 5;
const name = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const isCount = (n) => Number.isInteger(n) && n >= 0;

/**
 * The lines of the read's version, one for each midnight from the 14th day to the read, oldest
 * first, each with the hour it was committed in (`hour`). Throws unless there is exactly one for
 * each and none other, and the read is at the first that meets `size`. The lines themselves are
 * proved against the chain by tools/verify-read.mjs.
 */
export function midnightLines(read, size = SIZE) {
  const from = Date.parse(read.from), to = Date.parse(read.to);
  const lines = new Map();
  for (const e of [...read.graded, ...read.after]) {
    for (const text of e.lines) {
      const l = JSON.parse(text);
      if (l.midnight === undefined) continue;
      if (Object.keys(l).join() !== "calls,midnight,operators,version" || !Number.isInteger(l.version) || !isCount(l.calls)
        || !(l.operators === null || (isCount(l.operators) && l.operators >= FLOOR)) || name(Math.floor(Date.parse(l.midnight) / DAY_MS) * DAY_MS) !== l.midnight) {
        throw new Error(`hour ${e.hour}: a malformed count line: ${text}`);
      }
      // Another version's, running when this read was made: checked at its own read.
      if (l.version !== read.version) continue;
      if (lines.has(l.midnight)) throw new Error(`two count lines for the midnight ${l.midnight}`);
      // The server looks at a midnight once the hour two before it is in the chain.
      if (Date.parse(e.hour) < Date.parse(l.midnight) - HOUR_MS) throw new Error(`the count line for the midnight ${l.midnight} was committed before it, in hour ${e.hour}`);
      lines.set(l.midnight, { ...l, hour: e.hour });
    }
  }
  const days = (to - from) / DAY_MS;
  if (!Number.isInteger(days) || days < size.days || days > LATEST_DAYS) throw new Error(`the read at ${read.to} is not at a midnight from ${size.days} to ${LATEST_DAYS} days after the start, ${read.from}`);
  const wanted = [];
  for (let m = from + size.days * DAY_MS; m <= to; m += DAY_MS) wanted.push(name(m));
  for (const m of wanted) if (!lines.has(m)) throw new Error(`there is no count line for the midnight ${m}`);
  for (const m of lines.keys()) if (!wanted.includes(m)) throw new Error(`a count line for the midnight ${m}, which is not one from ${wanted[0]} to the read`);
  const inOrder = wanted.map((m) => lines.get(m));
  const met = (l) => l.calls >= size.calls && l.operators !== null && l.operators >= size.operators;
  const first = inOrder.find(met);
  if (first?.midnight !== wanted.at(-1)) {
    throw new Error(first ? `the size was already met at the midnight ${first.midnight}, by its count line, not first at the read, ${read.to}` : `the size is not met at the read, ${read.to}, by its count line`);
  }
  return inOrder;
}
