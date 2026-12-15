// What rows.mjs and request-check.mjs share: the server's code, loaded from a worktree, and the
// inputs document the cron would have stored at T, from replay.mjs's output.
import { existsSync, readFileSync } from "node:fs";
import { register } from "node:module";

register(
  "data:text/javascript," +
    encodeURIComponent(`export async function resolve(s, c, next) {
      if (/^\\.\\.?\\//.test(s) && !/\\.[a-z]+$/.test(s)) return next(s + ".ts", c);
      return next(s, c);
    }`),
);

export async function server(tree) {
  return { B: await import(`${tree}/src/bands.ts`), R: await import(`${tree}/src/reach.ts`) };
}

const jsonOf = (p) => (existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : undefined);

/** reachDoc at T as the cron makes it: yesterday's window only when stored, and it is stored only when a measure. */
export function docAt({ B, R }, rep, T) {
  const w = jsonOf(`${rep}/w/${T}.json`), y = jsonOf(`${rep}/w/${T - 23 * B.HOUR_MS}.json`), s = jsonOf(`${rep}/s/${T}.json`), c = jsonOf(`${rep}/c/${T}.json`);
  if (!w || !c) return undefined;
  const sides = new Map();
  for (let i = 0; i < (s?.length ?? 0); i += 2) sides.set(s[i], [s[i + 1], 0]);
  const yw = y && y.measured ? B.windowFromJson(y) : undefined;
  return R.reachDoc(T, B.windowFromJson(w), yw, sides, c);
}
