// The other half of decision D6: raw SQL and a connection are allowed in packages/db/test/support, which is where
// the cross-tenant leak suite keeps every direct read of the database. No expectations. Linted as
// "packages/db/test/support/raw-sql-allowed.ts".
import pg from "pg";
import { sql } from "drizzle-orm";

export const a = (c: pg.Client) => c.query("select 1");
export const b = (tx: Tx) => tx.execute(sql`select 1`);

export const all = [sql, pg];
