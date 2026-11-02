// Control: the tests of packages/db may import pg-boss, in every form. No expectations.
import { PgBoss, fromDrizzle } from "pg-boss";
import type { Job } from "pg-boss";
export { PgBoss as Boss } from "pg-boss";
export const a = await import("pg-boss");
export const b = require("pg-boss");
export const all = [PgBoss, fromDrizzle];
export type Types = [Job];
