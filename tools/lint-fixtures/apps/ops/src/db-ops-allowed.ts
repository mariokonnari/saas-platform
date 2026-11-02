// Control: apps/ops is the one place that may import @saas/db/ops, in every form, next to the app entry. A
// look-alike name is not the entry. No expectations.
import { bootstrapRoles, migrateDatabase, ROLE_NAMES } from "@saas/db/ops";
import type { BootstrapOptions, MigrateOptions } from "@saas/db/ops";
import { type MigrateOptions as Migrate } from "@saas/db/ops";
import { createDatabase } from "@saas/db";
export { migrateDatabase as migrate } from "@saas/db/ops";
export type { BootstrapOptions as Options } from "@saas/db/ops";
export const lazy = await import("@saas/db/ops");

export const all = [bootstrapRoles, migrateDatabase, ROLE_NAMES, createDatabase];
export type Types = [BootstrapOptions, MigrateOptions, Migrate];
