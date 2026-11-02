// Deliberate violations: apps/web importing pg-boss. Linted as "apps/web/src/pgboss-violations.ts". The web app has
// its own profile, which also bans all of @saas/db.

// expect: no-restricted-imports boundary:pgboss static
import { PgBoss } from "pg-boss";
// expect: no-restricted-syntax boundary:pgboss dynamic
export const a = await import("pg-boss");
