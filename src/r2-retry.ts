/**
 * R2 sometimes refuses a write with "We encountered an internal error. Please try again.
 * (10001)" (seen live 2026-12-18, an other-modes batch lost and a band-job run failed; and for
 * over an hour on 2026-12-22, every bands and DXCC run failed). That error, and only that one,
 * is worth another try, as Cloudflare says of it
 * (https://developers.cloudflare.com/r2/api/error-codes/, read 2026-12-22): the others R2 gives
 * (unauthorized, too large, no such bucket) would fail the same way again. The waits are short
 * enough that a bridge's archive slot or a cron run is barely held up, and the tries few enough
 * never to press a service that is failing. The last failure is the caller's.
 */
export const R2_RETRY_MS = 1_000;
/** The waits before a second and a third try, for the few puts a run's figures or its progress hang on. */
export const R2_WAITS_MS = [R2_RETRY_MS, 4_000];
/** Puts in a row that fail before putEach stops trying: the bucket is down, not failing now and then. */
export const PUTS_GIVEN_UP = 20;

const passing = (e: unknown) => e instanceof Error && e.message.endsWith("(10001)");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function putAfter<T>(put: () => Promise<T>, waits: number[]): Promise<T> {
  for (const ms of waits) {
    try {
      return await put();
    } catch (e) {
      if (!passing(e)) throw e;
      await wait(ms);
    }
  }
  return put();
}

/** One retry, a second later: for the bridge's archive and what a later run can make again. */
export const putOnceMore = <T>(put: () => Promise<T>): Promise<T> => putAfter(put, [R2_RETRY_MS]);
/** Two retries, a second and then four seconds later: for what is served, or cannot be made again. */
export const putThrice = <T>(put: () => Promise<T>): Promise<T> => putAfter(put, R2_WAITS_MS);

/** Whether work the run's figures do not hang on was done: a failure is logged and ends nothing. */
export const attempt = (what: string, work: Promise<unknown>): Promise<boolean> =>
  work.then(
    () => true,
    (e: unknown) => (console.error(`${what} failed, and the run goes on:`, e instanceof Error ? e.message : String(e)), false),
  );

/**
 * Many puts, each by itself: all are tried once, then those refused with the passing error again
 * after each of R2_WAITS_MS, so the waits are the run's and not each put's. Answers the keys not
 * stored, sorted, and the last error. PUTS_GIVEN_UP failures in a row end it.
 */
export async function putEach(keys: string[], put: (key: string) => Promise<unknown>): Promise<{ failed: string[]; error: unknown }> {
  const lost: string[] = [];
  let left = keys, error: unknown;
  for (let pass = 0; left.length && pass <= R2_WAITS_MS.length; pass++) {
    if (pass) await wait(R2_WAITS_MS[pass - 1]!);
    const again: string[] = [];
    let row = 0;
    for (const [i, key] of left.entries()) {
      try {
        await put(key);
        row = 0;
      } catch (e) {
        error = e;
        (passing(e) ? again : lost).push(key);
        if (++row === PUTS_GIVEN_UP) return { failed: [...lost, ...again, ...left.slice(i + 1)].sort(), error };
      }
    }
    left = again;
  }
  return { failed: [...lost, ...left].sort(), error };
}
