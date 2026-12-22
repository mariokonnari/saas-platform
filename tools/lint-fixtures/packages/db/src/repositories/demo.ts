// Exception fixture: this is the exact path of the real packages/db/src/repositories/demo.ts (register row #39, lifts
// boundary:raw-sql and boundary:raw-call). The sql tag and .execute() are allowed here: the demo_organizations insert and the seed's
// invitations name only the granted columns. A connection and the other boundaries stay banned. Linted as
// "packages/db/src/repositories/demo.ts".
import { sql } from "drizzle-orm";
export const a = (tx: Tx) => tx.execute(sql`select 1`);
export const b = (c: C) => c.query("select 1");
export const d = new SQL([]);

// expect: no-restricted-imports boundary:connection static
import pg from "pg";
// expect: no-restricted-syntax boundary:connection dynamic
export const e = await import("pg");
// expect: no-restricted-imports boundary:ops static
import ops from "@saas/ops";

export const all = [sql, pg, ops];
