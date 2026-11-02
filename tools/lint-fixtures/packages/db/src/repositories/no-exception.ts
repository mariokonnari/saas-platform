// Deliberate violations: a repository of the scoped layer. The repositories are where every tenant query is
// written, so they get no exception at all: no sql tag, no connection and no raw call, in any of them. An
// exception covers one exact file, never a folder. Linted as
// "packages/db/src/repositories/no-exception.ts".

// expect: no-restricted-imports boundary:raw-sql static
import { sql } from "drizzle-orm";
// expect: no-restricted-imports boundary:connection static
import pg from "pg";
// expect: no-restricted-syntax boundary:raw-call execute
export const a = (tx: Tx) => tx.execute(q);
// expect: no-restricted-syntax boundary:raw-call client
export const b = (db: Db) => db.$client;
// expect: no-restricted-syntax boundary:raw-sql new-sql
export const c = new SQL([]);

export const all = [sql, pg];
