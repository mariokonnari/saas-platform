// Exception fixture: this is the exact path of the real packages/db/src/migrate.ts (register row #13,
// lifts boundary:connection only). pg is allowed here. Everything else stays banned, including the
// other boundaries (boundary:ops). Linted as "packages/db/src/migrate.ts".
import pg from "pg";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { type PoolClient } from "pg";
export const dynamic = await import("pg");
export const required = require("pg");

// expect: no-restricted-imports boundary:raw-sql static
import { sql } from "drizzle-orm";
// expect: no-restricted-syntax boundary:raw-call query
export const a = (c: C) => c.query("select 1");
// expect: no-restricted-syntax boundary:raw-call client
export const b = (db: Db) => db.$client;
// expect: no-restricted-imports boundary:ops static
import ops from "@saas/ops";

export const all = [pg, migrate, sql, ops];
export type Client = PoolClient;
