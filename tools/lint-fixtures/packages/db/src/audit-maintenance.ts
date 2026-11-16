// Exception fixture: this is the exact path of the real packages/db/src/audit-maintenance.ts (register
// row #29, lifts boundary:connection and boundary:raw-call). pg, .query() and .$client are allowed
// here. The sql tag is still banned, and so is every other boundary. Linted as
// "packages/db/src/audit-maintenance.ts".
import pg from "pg";
export const a = (c: C) => c.query("select 1");
export const b = (tx: Tx) => tx.execute(q);
export const c = (db: Db) => db.$client;

// expect: no-restricted-imports boundary:raw-sql static
import { sql } from "drizzle-orm";
// expect: no-restricted-syntax boundary:raw-sql new-sql
export const d = new SQL([]);
// expect: no-restricted-imports boundary:ops static
import ops from "@saas/ops";

export const all = [pg, sql, ops];
