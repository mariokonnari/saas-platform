// Exception fixture: this is the exact path of the real packages/db/src/database.ts (register row #22,
// lifts boundary:connection only). pg is allowed here, in every form: the module owns the one pool and the
// one transaction entry point. The sql tag, the raw calls and the other boundaries stay banned. Linted as
// "packages/db/src/database.ts".
import pg from "pg";
import { type PoolClient } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
export const dynamic = await import("pg");
export const required = require("pg");

// expect: no-restricted-imports boundary:raw-sql static
import { sql } from "drizzle-orm";
// expect: no-restricted-syntax boundary:raw-call query
export const a = (c: C) => c.query("select 1");
// expect: no-restricted-syntax boundary:raw-call execute
export const b = (tx: Tx) => tx.execute(q);
// expect: no-restricted-syntax boundary:raw-call client
export const c = (db: Db) => db.$client;
// expect: no-restricted-imports boundary:ops static
import ops from "@saas/ops";

export const all = [pg, drizzle, sql, ops];
export type Client = PoolClient;
