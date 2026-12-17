// Decision 210 on the server: the OSN Companion's rule for what was sent (osn_wsjtx::cut_locators
// in crates/osn-wsjtx/src/heard.rs), ported line for line, so a transmitting slot's `msg` is
// stored with no locator finer than four characters whichever program sent it. Both are held to
// the same rows, crates/osn-wsjtx/tests/cut-locators.json (test/locator-cut.test.ts and the Rust
// test). A port rather than the osn-replay WebAssembly: a new export there would change the
// call rules' version (RULES), and every stored history day would be worked out again.

import { base } from "./gate0";

/** How long before my transmission a station decoded sending is still the one my message calls (WORKED_HEARD_S). */
export const WORKED_HEARD_S = 600;

/** osn_outcome::base_call: trimmed, without <>, in capitals, then the base. */
export const baseCall = (call: string) => base(call.trim().replace(/^[<>]+|[<>]+$/g, "").toUpperCase());

/**
 * `message` with every Maidenhead locator of 6 characters or more in it cut to 4, unless the run
 * is the base call of `me` or of `worked`, or the word is a hashed `<call>`.
 */
export function cutLocators(message: string, me: string, worked: string): string {
  const kept = [baseCall(me), baseCall(worked)].filter((c) => c !== "");
  return message
    .split(" ")
    .map((w) => (w.startsWith("<") && w.endsWith(">") ? w : cutWord(w, kept)))
    .join(" ");
}

function cutWord(w: string, kept: string[]): string {
  let out = "";
  let rest = w;
  while (rest !== "") {
    const end = upTo(rest, /[^A-Za-z0-9]/);
    const [run, tail] = [rest.slice(0, end), rest.slice(end)];
    const cut = locator(run) && !kept.includes(run.toUpperCase());
    out += cut ? run.slice(0, 4) : run;
    const next = upTo(tail, /[A-Za-z0-9]/);
    out += tail.slice(0, next);
    rest = tail.slice(next);
  }
  return out;
}

/** Where `pattern` first matches in `s`, or its length. */
const upTo = (s: string, pattern: RegExp) => {
  const i = s.search(pattern);
  return i < 0 ? s.length : i;
};

/** Two letters A-R, two digits, then one or more pairs, two letters A-X and two digits in turn. */
export function locator(run: string): boolean {
  const b = run.toUpperCase();
  if (b.length < 6 || b.length % 2 !== 0 || !/^[A-R]{2}[0-9]{2}/.test(b)) return false;
  for (let i = 4; i < b.length; i += 2) if (!(((i - 4) / 2) % 2 === 0 ? /^[A-X]{2}$/ : /^[0-9]{2}$/).test(b.slice(i, i + 2))) return false;
  return true;
}

/** osn_wsjtx's callsign(): 3 to 11 letters, digits or '/', with a letter and a digit, in capitals. */
function callsign(token: string): string | undefined {
  const t = token.replace(/^[<>]+|[<>]+$/g, "");
  return /^[A-Za-z0-9/]{3,11}$/.test(t) && /[A-Za-z]/.test(t) && /[0-9]/.test(t) ? t.toUpperCase() : undefined;
}

/** osn_wsjtx's parse_text, the two parts used here. */
function parseText(message: string): { to?: string; from?: string } {
  const tokens = message.split(/\s+/).filter((t) => t !== "");
  if (tokens[0] === "CQ") return { from: tokens.slice(1).map(callsign).find((c) => c !== undefined) };
  if (tokens.length < 2) return {};
  const [to, from] = [callsign(tokens[0]!), callsign(tokens[1]!)];
  return to && from ? { to, from } : {};
}

/** The base call of the station my `message` calls (word 2 my callsign); heard.rs's called(). */
export function called(message: string, me: string): string | undefined {
  const { to, from } = parseText(message);
  return to && from && baseCall(from) === baseCall(me) ? baseCall(to) : undefined;
}

/** The base call of the station that sent a decoded `message`, when it names one; heard.rs's decoded_sender(). */
export function decodedSender(message: string): string | undefined {
  const { from } = parseText(message);
  return from ? baseCall(from) : undefined;
}
