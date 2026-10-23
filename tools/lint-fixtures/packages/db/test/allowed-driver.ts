// Control: the tests and the spike of packages/db may import the driver and the ORM in every form.
// (The production source under packages/db/src may not: see raw-sql-violations.ts. The files of the
// exceptions register may: see migrate.ts, jobs/install.ts and jobs/enqueue.ts.)
import pg from "pg";
import postgres from "postgres";
import { sql } from "drizzle-orm";
import { pgTable } from "drizzle-orm/pg-core";
import { defineConfig } from "drizzle-kit";
import type { Pool } from "pg";
export * from "drizzle-orm";
export const dynamic = await import("pg");

export const all = [pg, postgres, sql, pgTable, defineConfig];
export type Pools = Pool;
