// Exception fixture: this is the exact path of the real packages/db/src/repositories/projects.ts (register
// row #33, lifts boundary:raw-sql only). The sql tag is allowed here, in every form: the database-clock updated_at of a rename
// (ADR 0015 D2 = A). The driver and the raw calls are still banned. Linted as "packages/db/src/repositories/projects.ts".
import { sql } from "drizzle-orm";
import { sql as alias } from "drizzle-orm/sql";
export const dynamic = await import("drizzle-orm");

// expect: no-restricted-imports boundary:connection static
import pg from "pg";
// expect: no-restricted-syntax boundary:raw-call query
export const a = (c: C) => c.query("select 1");
// expect: no-restricted-syntax boundary:raw-call execute
export const b = (tx: Tx) => tx.execute(sql`select 1`);
// expect: no-restricted-imports boundary:ops static
import ops from "@saas/ops";

export const all = [sql, alias, pg, ops];
