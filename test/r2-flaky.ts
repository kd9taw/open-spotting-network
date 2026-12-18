// A bucket that refuses the first put of each key with R2's passing internal error (10001), as R2
// did on 2026-12-18, and a way to run work through the one-second retry with fake timers.
import { vi } from "vitest";
import { R2_RETRY_MS } from "../src/r2-retry";

export const INTERNAL = "put: We encountered an internal error. Please try again. (10001)";

/** Makes `bucket.put` refuse the first put of each key `when` picks; returns every key tried. */
export function refuseFirstPuts<B extends { put: (key: string, ...rest: never[]) => Promise<unknown> }>(bucket: B, when: (key: string) => boolean = () => true): { tries: string[]; refused: Set<string> } {
  const tries: string[] = [];
  const refused = new Set<string>();
  const put = bucket.put.bind(bucket);
  bucket.put = (async (key: string, ...rest: never[]) => {
    tries.push(key);
    if (when(key) && !refused.has(key)) {
      refused.add(key);
      throw new Error(INTERNAL);
    }
    return put(key, ...rest);
  }) as B["put"];
  return { tries, refused };
}

/** Awaits `work`, moving faked timers on a retry's wait at a time until it settles. */
export async function throughRetries<T>(work: Promise<T>): Promise<T> {
  let done = false;
  const settled = work.finally(() => void (done = true));
  settled.catch(() => {});
  while (!done) await vi.advanceTimersByTimeAsync(R2_RETRY_MS);
  return settled;
}
