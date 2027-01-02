// What the three calls made for the website's front page share: src/bands-world.ts, src/space.ts
// and src/bands-days.ts.

import type { Bucket } from "./bands-now";

/** Their own trigger, apart from every other job: each run the space weather, the one at minute 25 the last seven days too. */
export const FRONT_CRON = "10,25,40,55 * * * *";

/** What is stored under `key`. Text that is not JSON counts as nothing stored, and is logged; any other error is the caller's. */
export async function readJson<T>(bucket: Bucket, key: string): Promise<T | null> {
  const o = await bucket.get(key);
  try {
    return o && (await o.json<T>());
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    console.error(`front page: ${key} cannot be read:`, e.message);
    return null;
  }
}

/** No figures, or only old ones, those of `asOf`. */
export const unavailable = (why: string, asOf: number | null) =>
  Response.json({ why, asOf }, { status: 503, headers: { "cache-control": "no-store", "retry-after": "60" } });

/** The figures, to be kept until a minute after the next are due at `due`, ms: 60 seconds at least, `most` at most. */
export const figures = (body: unknown, due: number, now: number, most: number) =>
  Response.json(body, { headers: { "cache-control": `public, max-age=${Math.min(most, Math.max(60, Math.round((due + 60_000 - now) / 1000)))}` } });
