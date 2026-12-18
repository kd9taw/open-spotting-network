// The owner's copy of a callsign's records sends the parts with no bound on their number a page
// at a time (the owner's call of 2026-12-18): this is how much a page holds.

/**
 * A page takes rows until the next would bring it past this many characters, and always one:
 * far inside the 32 MiB a Durable Object call may answer, and the Worker's memory.
 */
export const EXPORT_ROWS_CHARS = 4_000_000;

/**
 * A page of the copy: the text of each of `rows`, in order, until the next would bring the page
 * past EXPORT_ROWS_CHARS (at least one); `after` is the last row's id when more may follow, else
 * null. Rows are read only as far as the page goes.
 */
export function exportPage<T extends { id: number }>(rows: Iterable<T>, text: (row: T) => string): { texts: string[]; after: number | null } {
  const texts: string[] = [];
  let chars = 0;
  let last = 0;
  for (const row of rows) {
    const t = text(row);
    if (texts.length > 0 && chars + t.length > EXPORT_ROWS_CHARS) return { texts, after: last };
    texts.push(t);
    chars += t.length;
    last = row.id;
  }
  return { texts, after: null };
}
