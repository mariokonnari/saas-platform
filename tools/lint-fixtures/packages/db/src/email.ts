// Exception fixture: this is the exact path of the real packages/db/src/email.ts (register row #17, lifts
// boundary:raw-sql and boundary:raw-call). The sql tag, .execute(), .query() and .$client are allowed here:
// the email lookup and insert are written as raw SQL on lower(email). A connection and the other boundaries
// stay banned. Linted as "packages/db/src/email.ts".
import { sql } from "drizzle-orm";
import { sql as alias } from "drizzle-orm/sql";
export const dynamic = await import("drizzle-orm");
export const a = (tx: Tx) => tx.execute(sql`select 1`);
export const b = (c: C) => c.query("select 1");
export const c = (db: Db) => db.$client;
export const d = new SQL([]);

// expect: no-restricted-imports boundary:connection static
import pg from "pg";
// expect: no-restricted-syntax boundary:connection dynamic
export const e = await import("pg");
// expect: no-restricted-imports boundary:ops static
import ops from "@saas/ops";

export const all = [sql, alias, pg, ops];
