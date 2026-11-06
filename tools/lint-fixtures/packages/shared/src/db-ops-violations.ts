// Deliberate violations: packages/shared (default profile) importing @saas/db/ops. Linted as
// "packages/shared/src/db-ops-violations.ts".

// expect: no-restricted-imports boundary:db-ops static
import { migrateDatabase } from "@saas/db/ops";
// expect: no-restricted-syntax boundary:db-ops dynamic
export const a = await import("@saas/db/ops");
