import type { NodePgDatabase } from "drizzle-orm/node-postgres";

// What stands behind a `Database`, kept apart from database.ts so that context.ts can read without importing it
// (database.ts imports context.ts: the one place that knows which contexts were issued). This file names no
// connection type, so it needs no exception from the in-package rules. It also holds `inSavepoint` (below), which
// takes a transaction and no pool.

/** The handle an application holds. Opaque on purpose: it can be closed and nothing else. */
export interface Database {
  close(): Promise<void>;
}

/** The Drizzle handle inside one transaction. It never leaves the package: repositories get it, callers never do. */
export type Tx = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

/**
 * Runs `run` inside a SAVEPOINT of the caller's transaction: Drizzle's nested transaction, on the same client
 * (`savepoint sp1`, then `release savepoint sp1`, or, when `run` throws, `rollback to savepoint sp1` and the same error
 * again). A statement that fails inside it undoes only its own work: the transaction stays usable, and the COMMIT at
 * its end is a real commit, not the silent ROLLBACK of an aborted transaction (the hardening step's landing row).
 * Projects step, stop 2, the owner's decision: a refused project name is answered as a result, so it must not leave the
 * transaction aborted. No client is taken from the pool, so Drizzle issue #6241 (a client leaked when BEGIN fails, note
 * N64) cannot happen here. The scan of tools/src/policy/db-scoped-layer.ts allows exactly one `.transaction(` in this
 * function, besides the one of `runInTransaction` in database.ts.
 */
export function inSavepoint<T>(tx: Tx, run: (savepoint: Tx) => Promise<T>): Promise<T> {
  return tx.transaction(run);
}

type Reader = <T>(use: (db: NodePgDatabase) => Promise<T>) => Promise<T>;
const readers = new WeakMap<Database, Reader>();

/** Called by database.ts when it makes a `Database`. */
export function attachReader(database: Database, read: Reader): void {
  readers.set(database, read);
}

/**
 * Runs ONE statement on the pool, outside any transaction and with no organization. It exists for exactly one
 * caller, `verifyMembership` in context.ts (register row 23): the membership check has to run before there is a
 * context to scope by. A scan test fails if any other file imports it. A client taken by `pool.query` is given
 * back by the driver itself, so this path cannot leak one.
 */
export function readOnce<T>(
  database: Database,
  use: (db: NodePgDatabase) => Promise<T>,
): Promise<T> {
  const read = readers.get(database);
  if (read === undefined) throw new Error("this is not a Database made by createDatabase");
  return read(use);
}
