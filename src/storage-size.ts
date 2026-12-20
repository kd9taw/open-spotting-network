/** The part of a SQLite-backed object's storage read here: its `ctx.storage.sql`. */
type Sql = { databaseSize: number; exec<T extends Record<string, string | number | ArrayBuffer | null>>(query: string): { toArray(): T[]; one(): T } };

/**
 * A SQLite-backed object's true size and its rows per table, for GET /v0/storage (the owner's
 * only). databaseBytes is what the object holds on disk, indexes and free pages included: the
 * figure Cloudflare's 10 GB per-object limit counts. The size costs no row read; each table
 * costs one COUNT(*), which SQLite answers from the table's smallest index and which is billed
 * as one row read per row held.
 */
export function storageOf(sql: Sql): { databaseBytes: number; rows: Record<string, number> } {
  // SQLite's own tables and Cloudflare's (_cf_*, which may not be read) are left out.
  const tables = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) != 'sqlite_' AND substr(name, 1, 4) != '_cf_'").toArray();
  const rows = Object.fromEntries(tables.map(({ name }) => [name, sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM "${name}"`).one().n]));
  return { databaseBytes: sql.databaseSize, rows };
}
