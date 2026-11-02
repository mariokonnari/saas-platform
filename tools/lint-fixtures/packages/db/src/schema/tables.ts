// Exception fixture: this is the exact path of the real packages/db/src/schema/tables.ts (register
// row #21, lifts boundary:raw-sql only). The sql tag is allowed here, in every form: the schema describes
// CHECK constraints and an expression index with it. A connection, a raw call and the other boundaries
// stay banned. Linted as "packages/db/src/schema/tables.ts".
import { sql } from "drizzle-orm";
import { sql as alias } from "drizzle-orm/sql";
export const dynamic = await import("drizzle-orm");

// expect: no-restricted-imports boundary:connection static
import pg from "pg";
// expect: no-restricted-syntax boundary:raw-call execute
export const a = (tx: Tx) => tx.execute(sql`select 1`);
// expect: no-restricted-syntax boundary:raw-call query
export const b = (c: C) => c.query("select 1");
// expect: no-restricted-imports boundary:ops static
import ops from "@saas/ops";

export const all = [sql, alias, pg, ops];
