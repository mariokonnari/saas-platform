// Control: packages/db is the one place that may import the driver and the ORM, in every form.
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
