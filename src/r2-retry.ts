/**
 * R2 sometimes refuses a write with "We encountered an internal error. Please try again.
 * (10001)" (seen live 2026-12-18, an other-modes batch lost and a band-job run failed). That
 * error, and only that one, is worth one more try: the others R2 gives (unauthorized, too
 * large, no such bucket) would fail the same way again. One retry, a second later: long
 * enough for a passing fault to clear, short enough that a bridge's archive slot or a cron
 * run is barely held up. A second failure is the caller's, as before.
 */
export const R2_RETRY_MS = 1_000;

const retryable = (e: unknown) => e instanceof Error && e.message.endsWith("(10001)") && !retried.has(e);
/** Errors a retry already gave: a put wrapped twice (a retrying bucket handed to keepIssued) is still retried once. */
const retried = new WeakSet<Error>();

export async function putOnceMore<T>(put: () => Promise<T>): Promise<T> {
  try {
    return await put();
  } catch (e) {
    if (!retryable(e)) throw e;
    await new Promise((r) => setTimeout(r, R2_RETRY_MS));
    try {
      return await put();
    } catch (again) {
      if (again instanceof Error) retried.add(again);
      throw again;
    }
  }
}
