// Control: what a module of packages/db/src may do without being in the exceptions register. The
// query builder, the types of Drizzle and pg-boss, the relational query API (db.query.x is a property,
// not a call of .query()), and look-alike method names. No expectations.
import { and, eq, type SQL } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { pgTable, text } from "drizzle-orm/pg-core";
import { PgBoss } from "pg-boss";
import lookalike from "drizzle-orm-foo";
import local from "./local.js";

export const users = pgTable("users", { id: text("id") });
export const predicate = (id: string): SQL | undefined => and(eq(users.id, id));
export const relational = (db: NodePgDatabase) => db.query;
export const find = (db: { query: { users: { findMany(): unknown } } }) => db.query.users.findMany();
export const names = (o: { executor(): void; queryAll(): void; execution: number }) => [
  o.executor(),
  o.queryAll(),
  o.execution,
];
export const all = [drizzle, PgBoss, lookalike, local];
