// The count lines of a version's read, for tools/verify-read.mjs and tools/grade-version.mjs. At
// each midnight UTC from the 14th after the version's start the server writes what it counted into
// the hourly chain, and the version is read at the first midnight whose line meets decision 151's
// size. The line is {calls, midnight, operators, version} (src/fingerprints.ts midnightLine).
// Here, and not in either tool, since the grader's worker may load neither's command line.
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const CAP = 100; // src/gate0.ts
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
  return beside(read, inOrder);
}

/**
 * Adds to each line what the read shows of its midnight, for countsSaid: `shown`, the scored calls of
 * the version stored before it that still stand (at most 100 an operator) and their operators,
 * which no count without a removal can pass. Among them can be calls that never count (`init` "cq",
 * an old program): a published row holds neither field, so they cannot be left out here. `gone`, the
 * rows shown as removed; and `goneBefore`, those whose removal the chain held before the hour two
 * before the midnight. On time,
 * those were out at the midnight and are not in its count; they can be only if they were removed
 * while the chain stood still past the midnight, which the read cannot show.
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
 * put back, from two days before the 14th midnight to the newest hour the read holds: any of them can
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
    `removals and undos committed in the chain from two days before the 14th midnight to the pull, rows of any version${changes.length ? ". An hour here is a place in the chain, not the time of the act: that usually came one to two hours after the hour began, so an act just after a midnight can stand under 22:00 the day before:" : ": none"}`,
    ...changes.map((c) => `  ${c.hour}: ${c.removed} row(s) removed, ${c.restored} put back`),
  ];
}

/**
 * The count lines (midnightLines, or grade-version's with `recount`) in words: what each count rests
 * on, whether one below `size` could have been met or, by the recount, one that meets it may not have
 * been, and those late. An honest line can have any of these remarks but one: a count above what the
 * read's rows can give, which the verdict refuses and the public check only says.
 */
export function countsSaid(lines, size = SIZE) {
  const late = lines.filter((l) => l.late > 0);
  const met = (c, o) => c >= size.calls && o >= size.operators;
  return [
    `the count at each midnight from the 14th day, beside the scored calls the read shows as received before it (at most ${CAP} an operator). Those can include calls that never count, such as an answer to the operator's CQ, a call from an old program, or two records of one call that disagree; the read alone cannot tell them apart:`,
    ...lines.flatMap((l) => {
      const r = l.recount, most = r?.high ?? l.shown, after = l.gone - l.goneBefore;
      const calls = Math.max(0, l.calls - most.calls), operators = Math.max(0, (l.operators ?? 0) - most.operators), rows = Math.max(calls, operators);
      const said = [`  ${l.midnight}: ${l.calls} calls from ${l.operators ?? `under ${FLOOR}`} operators; scored calls shown ${l.shown.calls} from ${l.shown.operators}; removed rows ${l.gone}${l.gone ? ` (removal in the chain well before the midnight ${l.goneBefore}, around it or after ${after})` : ""}${r ? `; by the export ${r.low.calls} to ${r.high.calls} from ${r.low.operators} to ${r.high.operators}, removed rows aside; the grader's own count ${r.own.calls} from ${r.own.operators}` : ""}`];
      if (rows > l.gone) {
        said.push(`    the read does not support this count: with every removed row it gives at most ${most.calls + l.gone} calls from ${most.operators + l.gone} operators. This check does not refuse the line for that`);
      } else if (rows) {
        said.push(`    at least ${calls} call(s) and ${operators} operator(s) of this count can come only from removed rows, ${rows > after ? `${rows - after} or more of them with the removal in the chain well before the midnight: those can count only if the chain was running behind then` : "as when they were removed after the midnight"}`);
      }
      // A row removed well before the midnight was out at it, unless the chain was behind: no reason to think the size was met.
      if (!met(l.calls, l.operators ?? 0) && met(most.calls + after, most.operators + after)) {
        const rest = `the ${after} row(s) with the removal in the chain around the midnight or after`;
        said.push(`    below the size, but ${r ? `by the export it could have been met: up to ${most.calls} calls from ${most.operators} operators${after ? `, and ${rest}` : ""}` : `it could be met if all the shown calls counted${after ? ` and so did ${rest}` : ""}, which the read cannot tell`}. An honest line can look like this: a call may have been removed before the midnight, even if it is shown now, or have two records that disagree${r && !after ? "" : ", or be of a kind that never counts"}`);
      }
      if (r && met(l.calls, l.operators ?? 0) && !met(r.low.calls, r.low.operators)) {
        said.push(`    meets the size, but the export can vouch for only ${r.low.calls} calls from ${r.low.operators} operators. An honest line can look like this: the other calls may since have been removed, put back or sent again, or be from an operator new shortly before the midnight`);
      }
      return said;
    }),
    `count lines late in the chain (one on time is in the hour before its midnight): ${late.length || "none"}`,
    ...late.map((l) => `  ${l.midnight}: ${l.late} hour(s) late, in hour ${l.hour}`),
  ];
}
