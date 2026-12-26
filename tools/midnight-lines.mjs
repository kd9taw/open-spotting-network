// The count lines of a version's read, for tools/verify-read.mjs and tools/grade-version.mjs. At
// each midnight UTC from the 3rd after the version's start the server writes what it counted into
// the hourly chain, and the version is read at the first midnight whose line meets decision 151's
// size. The line is {calls, midnight, operators, version} (src/fingerprints.ts midnightLine),
// both counts null where fewer than FLOOR operators were counted.
// Here, and not in either tool, since the grader's worker may load neither's command line.
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const CAP = 100; // src/gate0.ts
/** The read's conditions (decision 151, its days by decision 242): src/gate0.ts MIN_ATTEMPTS and MIN_USERS, src/versions.ts READ_FROM_MS. */
export const SIZE = { calls: 3000, operators: 150, days: 3 };
/** The latest read, in days after the start: src/versions.ts READ_BY_MS. */
const LATEST_DAYS = 56;
/** With fewer operators than this a line gives neither count, both null: src/stats.ts FLOOR. */
export const FLOOR = 5;
const name = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const isCount = (n) => Number.isInteger(n) && n >= 0;
/** A line's counts in words. */
export const countSaid = (l) => l.operators === null ? `fewer than ${FLOOR} operators were counted, so the count of their calls is not shown` : `${l.calls} calls from ${l.operators} operators`;

/**
 * The lines of the read's version, one for each midnight from the 3rd day to the read, oldest
 * first, each with the hour it was committed in (`hour`), how many hours after its midnight's own
 * hour that is (`late`), and what the read shows of that midnight (beside). Throws unless there is
 * exactly one for each and none other, and the read is at the first that meets `size`. The lines
 * themselves are proved against the chain by tools/verify-read.mjs.
 */
export function midnightLines(read, size = SIZE) {
  const from = Date.parse(read.from), to = Date.parse(read.to);
  const lines = new Map();
  for (const e of [...read.graded, ...read.after]) {
    for (const text of e.lines) {
      const l = JSON.parse(text);
      if (l.midnight === undefined) continue;
      if (Object.keys(l).join() !== "calls,midnight,operators,version" || !Number.isInteger(l.version)
        || !((l.calls === null && l.operators === null) || (isCount(l.calls) && isCount(l.operators) && l.operators >= FLOOR)) || name(Math.floor(Date.parse(l.midnight) / DAY_MS) * DAY_MS) !== l.midnight) {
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
  const met = (l) => l.operators !== null && l.calls >= size.calls && l.operators >= size.operators;
  const first = inOrder.find(met);
  if (first?.midnight !== wanted.at(-1)) {
    throw new Error(first ? `the size was already met at the midnight ${first.midnight}, by its count line, not first at the read, ${read.to}` : `the size is not met at the read, ${read.to}, by its count line`);
  }
  return beside(read, inOrder);
}

/**
 * Adds to each line what the read shows of its midnight, for countsSaid: `shown`, the scored calls of
 * the version stored before it that still stand (at most 100 an operator) and their operators,
 * which no count without a removal can pass. Among them can be calls that never count (`init` "cq",
 * an old program): a published row holds neither field, so they cannot be left out here. `gone`, the
 * rows shown as removed; and `goneBefore`, those whose removal the chain has in an hour that began
 * more than two hours before the midnight, which does not say when they were removed: a chain that
 * is behind puts a removal in an earlier hour.
 */
function beside(read, lines) {
  const last = new Map();
  for (const e of [...read.graded, ...read.after]) for (const text of e.lines) {
    const l = JSON.parse(text);
    if (l.removed !== undefined) last.set(l.removed, Date.parse(e.hour));
  }
  const hours = read.graded.map((e) => ({ at: Date.parse(e.hour), ops: e.rows.map((r) => JSON.parse(r).pub).filter((p) => p.p !== null).map((p) => p.op), gone: e.gone }));
  return lines.map((l) => {
    const m = Date.parse(l.midnight), before = hours.filter((h) => h.at < m), per = new Map();
    for (const h of before) for (const op of h.ops) per.set(op, (per.get(op) ?? 0) + 1);
    const gone = before.flatMap((h) => h.gone);
    return {
      ...l, late: (Date.parse(l.hour) - (m - HOUR_MS)) / HOUR_MS, gone: gone.length, goneBefore: gone.filter((x) => last.get(x) < m - 2 * HOUR_MS).length,
      shown: { calls: [...per.values()].reduce((n, k) => n + Math.min(CAP, k), 0), operators: per.size },
    };
  });
}

/**
 * The hours of the chain with removals or undos committed in them, and how many rows each took out or
 * put back, from two days before the 3rd midnight to the newest hour the read holds: any of them can
 * have moved the read, and one made after it can explain a line before it.
 */
export function changesOf(read) {
  const from = Date.parse(read.from) + (SIZE.days - 2) * DAY_MS;
  return [...read.graded, ...read.after].filter((e) => Date.parse(e.hour) >= from).flatMap((e) => {
    const lines = e.lines.map((l) => JSON.parse(l));
    const removed = lines.filter((l) => l.removed !== undefined).length, restored = lines.filter((l) => l.restored !== undefined).length;
    return removed + restored ? [{ hour: e.hour, removed, restored }] : [];
  });
}

/** changesOf in words: rows and hours only, no operator. */
export function changesSaid(read) {
  const changes = changesOf(read);
  return [
    `removals and undos committed in the chain from two days before the 3rd midnight to the pull, rows of any version${changes.length ? ". An hour here is a place in the chain, not the time of the act: that usually came one to two hours after the hour began, so an act just after a midnight can stand under 22:00 the day before:" : ": none"}`,
    ...changes.map((c) => `  ${c.hour}: ${c.removed} row(s) removed, ${c.restored} put back`),
  ];
}

/**
 * The count lines (midnightLines, or grade-version's with `recount`) in words: each count beside the
 * figures it can be held against, a remark where those leave open which side of `size` it was on, and
 * the late lines. A remark gives a limit and no reason, since the figures cannot tell one. A count
 * above what the read's rows can give is refused by the verdict; the public check only says so.
 * Of a line that hides its counts the verdict checked the operators alone, and says that. Its output
 * is published, so there it gives none of the export's figures, nor one they could be worked out from.
 */
export function countsSaid(lines, size = SIZE) {
  const late = lines.filter((l) => l.late > 0);
  const met = (n) => n.operators !== null && n.calls >= size.calls && n.operators >= size.operators;
  return [
    `the count at each midnight from the 3rd day, beside the scored calls the read shows as received before it (at most ${CAP} an operator). Those can include calls that never count, such as an answer to the operator's CQ, a call from an old program, or two records of one call that disagree; the read alone cannot tell them apart:`,
    `  a remark that this check "cannot rule out" something can come after removals, and is not by itself a sign of a fault`,
    ...lines.flatMap((l) => {
      const r = l.recount, high = r?.high ?? l.shown, most = { calls: high.calls + l.gone, operators: high.operators + l.gone }, least = r?.low ?? l.shown;
      const from = r ? "the export" : "the scored calls shown", rows = `the ${l.gone} removed row(s)`;
      const limit = `That is a limit: it does not say what counted${l.gone ? `. The chain has the last removal of ${l.goneBefore} of the removed rows in an hour that began more than two hours before the midnight` : ""}`;
      const said = [`  ${l.midnight}: ${countSaid(l)}; scored calls shown ${l.shown.calls} from ${l.shown.operators}; removed rows ${l.gone}${!r ? "" : l.operators === null ? `; only "fewer than ${FLOOR} operators" was checked against the export, not the calls, and the export's figures are not shown` : `; by the export ${r.low.calls} to ${r.high.calls} from ${r.low.operators} to ${r.high.operators}, removed rows aside; the grader's own count ${r.own.calls} from ${r.own.operators}`}`];
      if (l.operators !== null && (l.calls > most.calls || l.operators > most.operators)) {
        said.push(`    the read does not support this count: with every removed row it gives at most ${most.calls} calls from ${most.operators} operators. This check does not refuse the line for that`);
      } else if (met(l) && !met(least)) {
        said.push(`    meets the size, but this check cannot rule out that it was not met: ${l.gone ? `without ${rows}, ` : ""}${from} can give ${r ? "as few as" : "at most"} ${least.calls} calls from ${least.operators} operators. ${limit}`);
      }
      if (!met(l) && met(most)) {
        said.push(`    below the size, but this check cannot rule out that it was met: ${from}${l.gone ? ` with ${rows}, each taken as one more call from one more operator,` : ""} can give ${r && l.operators === null ? "a count that meets it; its figures are not shown" : `at most ${most.calls} calls from ${most.operators} operators`}. ${limit}`);
      }
      return said;
    }),
    `count lines late in the chain (one on time is in the hour before its midnight): ${late.length || "none"}`,
    ...late.map((l) => `  ${l.midnight}: ${l.late} hour(s) late, in hour ${l.hour}`),
  ];
}
