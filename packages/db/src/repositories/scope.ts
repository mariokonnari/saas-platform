import type { VerifiedContext } from "../context.js";
import { usersScope, type UsersScope } from "../email.js";
import type { Tx } from "../handle.js";
import { membershipsRepository, type MembershipsScope } from "./memberships.js";
import { organizationRepository, type OrganizationReader } from "./organizations.js";
import { projectsRepository, type ProjectsScope } from "./projects.js";

// The two scopes an application can get. A scope is built inside a transaction, and its repositories are bound to
// that transaction and, for the organization scope, to the context: nothing in either takes an organization.

/** Everything that belongs to the organization of the verified context, and nothing that belongs to another. */
export interface OrganizationScope {
  organization: OrganizationReader;
  memberships: MembershipsScope;
  projects: ProjectsScope;
}

/**
 * For the calls that have no organization: sign-up, login, and the like (register row 7). It reaches the global
 * tables and ONLY those (ADR 0005 rule 8): a test holds its keys equal to the global tables of the classification.
 * There is no tenant repository on it, so `scope.projects` is a type error and a missing property at run time.
 */
export interface UnscopedScope {
  users: UsersScope;
}

export function organizationScope(tx: Tx, context: VerifiedContext): OrganizationScope {
  return Object.freeze({
    organization: organizationRepository(tx, context),
    memberships: membershipsRepository(tx, context),
    projects: projectsRepository(tx, context),
  });
}

export function unscopedScope(tx: Tx): UnscopedScope {
  return Object.freeze({ users: usersScope(tx) });
}
