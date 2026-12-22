// The storage fuse's reading (going-public stop 6.2; the owner's instruction at 6.1's approval, brief notes N450 and N451; register
// row 40). Before it creates a demo, `POST /demo` asks how full the database is, and makes none once the size is above half of Neon's
// limit, so demos stop while logins and every other write still have room.
//
// WHICH SIZE. Neon's free plan limits a branch's LOGICAL DATA SIZE: "For a branch, it's the total logical size of all databases on the
// branch" (Neon's glossary, read 2026-12-22), and its "Manage branches" page reads it with exactly this sum over `pg_database` (it "may
// differ slightly from the Data size reported in the Neon Console"). So the fuse reads every database of the branch, the system ones
// included, not `pg_database_size(current_database())` alone, which undercounts what the limit sees (N450's finding (a)).
//
// PRIVILEGE. `pg_database_size` of another database needs CONNECT on it (or `pg_read_all_stats`). A database the runtime role may not
// connect to makes the statement FAIL, never skip that database: the fuse then fails closed (no new demo), and the deploy's smoke test,
// which creates a demo from 6.4, would show it on the first release. Skipping would undercount silently.
//
// Every failure and every malformed answer is an error, never a size: the caller decides that an error means "full".

/** The smallest client this needs: one query with no parameters. Structural on purpose, so this file imports no driver. */
export interface StorageSizeClient {
  query(text: string): Promise<{ rows: unknown[] }>;
}

/** One read-only statement over the catalog. The sum is a numeric in PostgreSQL; the cast to text keeps it exact through the driver. */
export const STORAGE_SIZE_STATEMENT = `SELECT sum(pg_database_size(d.datname))::text AS bytes,
       count(*)::int AS databases
  FROM pg_database d`;

/** What the fuse reads: the branch's logical data size in bytes, and over how many databases it was summed (for the log line). */
export interface StorageSize {
  bytes: number;
  databases: number;
}

/** Reads the size on a connection the caller checked out. */
export async function readStorageSize(client: StorageSizeClient): Promise<StorageSize> {
  const { rows } = await client.query(STORAGE_SIZE_STATEMENT);
  const row = rows[0] as { bytes?: unknown; databases?: unknown } | undefined;
  const bytes = typeof row?.bytes === "string" ? Number(row.bytes) : Number.NaN;
  if (
    rows.length !== 1 ||
    !Number.isSafeInteger(bytes) ||
    bytes <= 0 ||
    typeof row?.databases !== "number" ||
    row.databases < 1
  ) {
    throw new Error("the storage size read got an unexpected answer from the database");
  }
  return { bytes, databases: row.databases };
}
