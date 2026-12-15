// Exception fixture: this is the exact path of the real packages/db/src/runtime-identity.ts (register
// row #34, lifts boundary:raw-call ONLY). .query() and .execute() are allowed here. The pg import is still
// banned (the module takes a client the database module checked out and imports no driver), and so are
// the sql tag and every other boundary. Linted as "packages/db/src/runtime-identity.ts".
export const a = (c: C) => c.query("select 1");
export const b = (tx: Tx) => tx.execute(q);

// expect: no-restricted-imports boundary:connection static
import pg from "pg";
// expect: no-restricted-imports boundary:raw-sql static
import { sql } from "drizzle-orm";
// expect: no-restricted-syntax boundary:raw-sql new-sql
export const d = new SQL([]);
// expect: no-restricted-imports boundary:ops static
import ops from "@saas/ops";

export const all = [pg, sql, ops];
