// Control: everything the app entry of @saas/db exports may be used by apps/api, in every static form. A look-alike
// package name must not match. No expectations.
import { createDatabase, verifyMembership, withOrganization, withUnscoped } from "@saas/db";
import type { Database, OrganizationScope, UnscopedScope, VerifiedContext } from "@saas/db";
import { type Project as P } from "@saas/db";
import lookalike from "@saas/db-tools";
import lookalikeOps from "@saas/dbx/ops";
export { createDatabase as open } from "@saas/db";
export type { Database as Handle } from "@saas/db";

export const all = [createDatabase, verifyMembership, withOrganization, withUnscoped, lookalike, lookalikeOps];
export type Types = [Database, OrganizationScope, UnscopedScope, VerifiedContext, P];
