// Deliberate violations: eslint-rules (default profile) importing pg-boss. Linted as "eslint-rules/pgboss-violations.js".

// expect: no-restricted-imports boundary:pgboss static
import { PgBoss } from "pg-boss";
// expect: no-restricted-syntax boundary:pgboss dynamic
export const a = await import("pg-boss");
// expect: no-restricted-syntax boundary:pgboss require
export const c = require("pg-boss");
