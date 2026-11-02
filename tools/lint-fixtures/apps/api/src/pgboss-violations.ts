// Deliberate violations: apps/api importing pg-boss, in every import form. Only packages/db may (ADR 0005 amendment of
// 2026-11-02, note N145): the PgBoss object can run raw SQL, so an app reaches the queue only through the facade.
// Linted as "apps/api/src/pgboss-violations.ts".

// expect: no-restricted-imports boundary:pgboss static
import { PgBoss } from "pg-boss";
// expect: no-restricted-imports boundary:pgboss type-only
import type { Job } from "pg-boss";
// expect: no-restricted-imports boundary:pgboss inline-type
import { type Job as J } from "pg-boss";
// expect: no-restricted-imports boundary:pgboss reexport
export { PgBoss as Boss } from "pg-boss";
// expect: no-restricted-imports boundary:pgboss reexport
export * from "pg-boss";
// expect: no-restricted-imports boundary:pgboss subpath
import { x } from "pg-boss/dist/index.js";
// expect: no-restricted-imports boundary:pgboss node-modules
import { y } from "../../node_modules/pg-boss/dist/index.js";
// expect: no-restricted-syntax boundary:pgboss dynamic
export const a = await import("pg-boss");
// expect: no-restricted-syntax boundary:pgboss dynamic-template
export const b = await import(`pg-boss`);
// expect: no-restricted-syntax boundary:pgboss require
export const c = require("pg-boss");
// expect: no-restricted-imports boundary:pgboss import-equals
import d = require("pg-boss");
// expect: no-restricted-syntax boundary:pgboss import-type
export type K = import("pg-boss").Job;
