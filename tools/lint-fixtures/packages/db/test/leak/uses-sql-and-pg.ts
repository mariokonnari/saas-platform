// Deliberate violations: a file of the cross-tenant leak suite that writes SQL or opens a connection (decision D6,
// note N120). The suite attacks through the public API; a direct read of the database is a function of
// packages/db/test/support/leak-db.ts. Linted as "packages/db/test/leak/uses-sql-and-pg.ts". The boundaries that
// apply to every other test of packages/db (ops, tools) still apply here too.

// expect: no-restricted-imports boundary:raw-sql static
import { sql } from "drizzle-orm";
// expect: no-restricted-imports boundary:connection static
import pg from "pg";
// expect: no-restricted-imports boundary:connection type-only
import type { Client } from "pg";
// expect: no-restricted-syntax boundary:connection dynamic
export const a = await import("pg");
// expect: no-restricted-syntax boundary:raw-call query
export const b = (c: C) => c.query("select 1");
// expect: no-restricted-syntax boundary:raw-call execute
export const d = (tx: Tx) => tx.execute(q);
// expect: no-restricted-syntax boundary:raw-call client
export const e = (db: Db) => db.$client;
// expect: no-restricted-syntax boundary:raw-sql new-sql
export const f = new SQL([]);
// expect: no-restricted-imports boundary:ops static
import ops from "@saas/ops";

export const all = [sql, pg, ops];
export type Handle = Client;
