// The server's one parser of a heard decode's message (tasks/heard-design.md, section 1: the
// whole message is sent as decoded and parsed here, in one place, so a better parser can be
// re-run over old records). Pure; nothing reads its output live yet.
//
// The forms are WSJT-X's FT8 and FT4 messages as it prints them: CQ (with a word or a
// three-digit frequency, or QRZ or DE in its place), one station calling another with a
// locator, a report, an R-report, R and a locator, RR73, RRR or 73; the DXpedition (Fox)
// message; and the contest exchanges of RTTY Roundup (with TU;), Field Day and EU VHF.
// A hashed callsign <Q0ABC> is taken without its brackets; one shown as <...> is not named.
// The clients take the a-priori and "?" marks out of the message into `ap` and `lowq`.
// Text that fits no form exactly is kept whole as free text: nothing is guessed from it.

/**
 * AMATEUR of ./gate0, copied so tools load this module under plain node (which cannot resolve
 * a relative import without its extension); test/heard-message.test.ts keeps the two equal.
 */
export const CALL_SHAPE = /^(?![0-9]{2})(?!.*[0-9]{6})[A-Z0-9]{1,3}[0-9][A-Z0-9]*[A-Z]$/;

export type ParsedMessage =
  | { kind: "cq"; word?: "QRZ" | "DE"; cq?: string; from?: string; grid?: string }
  | ({ kind: "directed"; tu?: true; to?: string; from?: string } & Rest)
  | { kind: "fox"; from?: string; fox: { to: string; report?: number; end?: "RR73" }[] }
  | { kind: "free"; text: string };

/** What follows the two callsigns of a directed message. */
interface Rest {
  roger?: true;
  grid?: string;
  report?: number;
  end?: "RR73" | "RRR" | "73";
  /** A contest exchange, as sent, without the R. */
  exchange?: string;
}

// RR73 has a locator's shape; WSJT-X never sends it as one.
const GRID = /^(?!RR73$)[A-R]{2}\d{2}$/;
const REPORT = /^[+-]\d{2}$/;
const CQ_WORD = /^([A-Z]{1,4}|\d{3})$/;

/** A callsign as shown: plain, or hashed. `null` for an unresolved hash, undefined for no callsign. */
function callsign(token: string): string | null | undefined {
  if (token === "<...>") return null;
  const t = /^<([^<>]+)>$/.exec(token)?.[1] ?? token;
  // As ownCall takes one: some part between slashes is shaped as an amateur callsign.
  return /^[A-Z0-9/]{3,11}$/.test(t) && t.split("/").some((p) => CALL_SHAPE.test(p)) ? t : undefined;
}
const hashed = (token: string) => token === "<...>" || /^<[^<>]+>$/.test(token);

/** The contest exchanges, each as its words after the callsigns and any R. */
const RTTY_ROUNDUP = [/^5\d9$/, /^([A-Z]{2,3}|\d{4})$/]; // report, then state or province, or serial
const EXCHANGES: RegExp[][] = [
  RTTY_ROUNDUP,
  [/^\d{1,2}[A-F]$/, /^[A-Z]{2,3}$/], // Field Day: class, then section
  [/^5\d{5}$/, /^[A-R]{2}\d{2}[A-X]{2}$/], // EU VHF: two-digit report and four-digit serial, then six-character locator
];

function rest(words: string[]): Rest | undefined {
  const [a, b, ...more] = words;
  if (a === undefined) return {};
  if (words.length === 1) {
    if (a === "RR73" || a === "RRR" || a === "73") return { end: a };
    if (GRID.test(a)) return { grid: a };
    if (REPORT.test(a)) return { report: Number(a) };
    if (a[0] === "R" && REPORT.test(a.slice(1))) return { roger: true, report: Number(a.slice(1)) };
    return undefined;
  }
  const roger = a === "R";
  const ex = roger ? [b, ...more] : words;
  if (roger && ex.length === 1 && GRID.test(b!)) return { roger: true, grid: b };
  if (ex.length === 2 && EXCHANGES.some((form) => form.every((re, i) => re.test(ex[i]!)))) return { ...(roger && { roger: true as const }), exchange: ex.join(" ") };
  return undefined;
}

/** Sets `key` to the callsign when it is named; an unresolved hash leaves it out. */
const named = <K extends string>(key: K, call: string | null) => (call ? ({ [key]: call } as Record<K, string>) : {});

export function parseMessage(msg: string): ParsedMessage {
  const free = { kind: "free" as const, text: msg };
  const words = msg.trim().split(/\s+/).filter(Boolean);
  const [first] = words;
  if (first === undefined) return free;

  if (first === "CQ" || first === "QRZ" || first === "DE") {
    let i = 1;
    const word = first === "CQ" ? undefined : first;
    const cq = first === "CQ" && words.length > 2 && CQ_WORD.test(words[1]!) && callsign(words[2]!) !== undefined ? words[i++] : undefined;
    const from = words[i] === undefined ? undefined : callsign(words[i]!);
    if (from === undefined) return free;
    const grid = words[i + 1];
    if (words.length > i + 2 || (grid !== undefined && !GRID.test(grid))) return free;
    return { kind: "cq", ...(word && { word }), ...(cq && { cq }), ...named("from", from), ...(grid && { grid }) };
  }

  // Fox: "Q0AAA RR73; Q0CCC <Q0FOX> -12".
  if (words.length === 5 && words[1] === "RR73;") {
    const [, , second, fox, report] = words as [string, string, string, string, string];
    const to1 = callsign(first), to2 = callsign(second), from = callsign(fox);
    if (!to1 || !to2 || from === undefined || !hashed(fox) || !REPORT.test(report)) return free;
    return { kind: "fox", ...named("from", from), fox: [{ to: to1, end: "RR73" }, { to: to2, report: Number(report) }] };
  }

  const tu = first === "TU;";
  const [toWord, fromWord, ...after] = tu ? words.slice(1) : words;
  if (toWord === undefined || fromWord === undefined) return free;
  const to = callsign(toWord), from = callsign(fromWord);
  if (to === undefined || from === undefined) return free;
  const r = rest(after);
  if (!r) return free;
  // TU; opens only an RTTY Roundup exchange.
  if (tu && !(r.exchange && r.exchange.split(" ").every((w, i) => RTTY_ROUNDUP[i]!.test(w)))) return free;
  return { kind: "directed", ...(tu && { tu: true as const }), ...named("to", to), ...named("from", from), ...r };
}
