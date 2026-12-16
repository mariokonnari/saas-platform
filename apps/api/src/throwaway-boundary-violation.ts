// THROWAWAY, NEVER MERGED. The API may not import @saas/db/ops, the entry that holds the migration commands
// (boundary:db-ops). This file breaks that rule on purpose, to show CI going red (brief, note N446).
import type { MigrateOptions } from "@saas/db/ops";

export type ThrowawayViolation = MigrateOptions;
