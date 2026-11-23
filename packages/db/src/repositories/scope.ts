import type { JobQueues, QueueRegistry } from "@saas/shared";
import type { VerifiedContext } from "../context.js";
import { usersScope, type UsersScope } from "../email.js";
import type { Tx } from "../handle.js";
import type { JobLayer, OrganizationJobs, UnscopedJobs } from "../jobs/layer.js";
import type { JobSender } from "../jobs/sender.js";
import { auditRepository, type AuditScope } from "./audit.js";
import { authTokensRepository, type AuthTokensScope } from "./auth-tokens.js";
import { credentialsRepository, type CredentialsScope } from "./credentials.js";
import { membershipsRepository, type MembershipsScope } from "./memberships.js";
import { myOrganizationsRepository, type MyOrganizationsScope } from "./my-organizations.js";
import { organizationRepository, type OrganizationRepository } from "./organizations.js";
import { projectsRepository, type ProjectsScope } from "./projects.js";
import { rateLimitsRepository, type RateLimitsScope } from "./rate-limits.js";
import { sessionsRepository, type SessionsScope } from "./sessions.js";

// The two scopes an application can get. A scope is built inside a transaction, and its repositories are bound to
// that transaction and, for the organization scope, to the context: nothing in either takes an organization.

/** Everything that belongs to the organization of the verified context, and nothing that belongs to another. */
export interface OrganizationScope<R extends QueueRegistry = JobQueues> {
  organization: OrganizationRepository;
  memberships: MembershipsScope;
  projects: ProjectsScope;
  /** Write an audit event of this organization, by this member, in THIS transaction (ADR 0010, audit foundation stop 4). */
  audit: AuditScope;
  /** Enqueue a tenant job in THIS transaction (ADR 0005 rule 1): a rollback removes it, a commit keeps it. */
  jobs: OrganizationJobs<R>;
}

/**
 * For the calls that have no organization: sign-up, login, and the like (register row 7). It reaches the global
 * tables and ONLY those (ADR 0005 rule 8): a test holds its keys equal to the global tables of the classification.
 * There is no tenant repository on it, so `scope.projects` is a type error and a missing property at run time.
 */
export interface UnscopedScope<R extends QueueRegistry = JobQueues> {
  users: UsersScope;
  /**
   * The auth tables (ADR 0013), all GLOBAL. The scope's keys are the global tables of the classification through this
   * mapping, which a test holds exact: users -> users, user_credentials -> credentials, sessions -> sessions,
   * auth_tokens -> authTokens, rate_limits -> rateLimits (camelCase words for the snake_case names, and no `user_` prefix
   * where the scope is already about users).
   */
  credentials: CredentialsScope;
  sessions: SessionsScope;
  authTokens: AuthTokensScope;
  rateLimits: RateLimitsScope;
  /** Enqueue a system job in THIS transaction. `jobs` is not a table: it reaches the queue and no tenant row. */
  jobs: UnscopedJobs<R>;
}

/**
 * The named user-scoped functions (exceptions-register rows 10 and 11; the brief's "Unscoped context", part 2), bound to the
 * authenticated user's id and to nothing else. A DISTINCT scope from UnscopedScope on purpose: that one is the global tables
 * only (a test holds its keys to them) and is what jobs get; this one is for API routes only, and no job is given it.
 */
export interface UserScope {
  myOrganizations: MyOrganizationsScope;
}

export function userScope(tx: Tx, userId: string): UserScope {
  return Object.freeze({ myOrganizations: myOrganizationsRepository(tx, userId) });
}

export function organizationScope<R extends QueueRegistry>(
  tx: Tx,
  context: VerifiedContext,
  layer: JobLayer<R>,
  sender: () => JobSender,
): OrganizationScope<R> {
  return Object.freeze({
    organization: organizationRepository(tx, context),
    memberships: membershipsRepository(tx, context),
    projects: projectsRepository(tx, context),
    audit: auditRepository(tx, context),
    jobs: layer.organizationJobs(tx, context, sender),
  });
}

export function unscopedScope<R extends QueueRegistry>(
  tx: Tx,
  layer: JobLayer<R>,
  sender: () => JobSender,
): UnscopedScope<R> {
  return Object.freeze({
    users: usersScope(tx),
    credentials: credentialsRepository(tx),
    sessions: sessionsRepository(tx),
    authTokens: authTokensRepository(tx),
    rateLimits: rateLimitsRepository(tx),
    jobs: layer.unscopedJobs(tx, sender),
  });
}
