// Control: the spike folder of packages/db is outside the in-package boundaries too (decision note
// N71). Linted as "packages/db/spike/uses-sql-and-driver.ts". No expectations.
import pg from "pg";
import { sql } from "drizzle-orm";
export const a = (c: C) => c.query("select 1");
export const b = (tx: Tx) => tx.execute(sql`select 1`);
export const c = [pg, new SQL([])];
