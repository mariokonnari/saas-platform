// Control: the tests of packages/db are outside the in-package boundaries (decision note N71, and the
// landing table says to revisit it in the data foundation). They may use sql, the driver, .query()
// and .$client freely. Linted as "packages/db/test/uses-sql-and-driver.ts". No expectations.
import pg from "pg";
import { sql } from "drizzle-orm";
export const a = (c: C) => c.query("select 1");
export const b = (tx: Tx) => tx.execute(sql`select 1`);
export const c = (db: Db) => db.$client;
export const d = new SQL([]);
export const e = [pg, await import("drizzle-orm")];
