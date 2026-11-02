// Deliberate violations: packages/shared (default profile) importing pg-boss. Linted as "packages/shared/src/pgboss-violations.ts".

// expect: no-restricted-imports boundary:pgboss static
import { PgBoss } from "pg-boss";
// expect: no-restricted-syntax boundary:pgboss dynamic
export const a = await import("pg-boss");
// expect: no-restricted-syntax boundary:pgboss require
export const c = require("pg-boss");
