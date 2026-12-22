import {
  authorize,
  JOB_QUEUES,
  type JobQueues,
  type Permission,
  type QueueRegistry,
  type Role,
} from "@saas/shared";
import { eq } from "drizzle-orm";
import type { VerifiedContext } from "../context.js";
import { dataGuarded } from "../data-error.js";
import { usersScope, type UsersScope } from "../email.js";
import { isUuid } from "../guards.js";
import type { Tx } from "../handle.js";
import type { JobContext } from "../jobs/job-context.js";
import {
  createJobLayer,
  type JobLayer,
  type OrganizationJobs,
  type UnscopedJobs,
} from "../jobs/layer.js";
import type { JobSender } from "../jobs/sender.js";
import { organizations } from "../schema/tables.js";
import { auditRepository, type AuditScope } from "./audit.js";
import { authTokensRepository, type AuthTokensScope } from "./auth-tokens.js";
import { credentialsRepository, type CredentialsScope } from "./credentials.js";
import {
  demoInboxRepository,
  demoUserRepository,
  type DemoInboxScope,
  type DemoUserScope,
} from "./demo.js";
import {
  invitationAcceptRepository,
  invitationJobRepository,
  invitationsRepository,
  type InvitationAcceptScope,
  type InvitationJobScope,
  type InvitationsScope,
} from "./invitations.js";
import { membershipsRepository, type MembershipsScope } from "./memberships.js";
import { myOrganizationsRepository, type MyOrganizationsScope } from "./my-organizations.js";
import { freshRole } from "./organization-lock.js";
import { organizationRepository, type OrganizationRepository } from "./organizations.js";
import { projectsRepository, type ProjectsScope } from "./projects.js";
import { rateLimitsRepository, type RateLimitsScope } from "./rate-limits.js";
import { sessionsRepository, type SessionsScope } from "./sessions.js";

// The scopes an application can get. A scope is built inside a transaction, and its repositories are bound to that transaction
// and, for the organization scope and the job scope, to their context: nothing in any of them takes an organization.

/** Everything that belongs to the organization of the verified context, and nothing that belongs to another. */
export interface OrganizationScope<R extends QueueRegistry = JobQueues> {
  organization: OrganizationRepository;
  memberships: MembershipsScope;
  invitations: InvitationsScope;
  projects: ProjectsScope;
  /** The Demo inbox of this organization (going-public stop 6, register row 38): always empty for a real organization. */
  demoInbox: DemoInboxScope;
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
  /** Accept an invitation as this user (register row 12, orgs-and-invites stop 4b): bound to the invited address (D3). */
  invitations: InvitationAcceptScope;
  /** The demo identity read, "View as" and the demo accept (going-public stop 6, register rows 36 and 37). */
  demo: DemoUserScope;
}

/** What `memberships.verifyActor` returns: a fresh read, frozen, and NOT a VerifiedContext (withOrganization refuses it). */
export type VerifiedActor = Readonly<{ userId: string; role: Role }>;

/**
 * THE JOB SCOPE (exceptions-register row 24; ADR 0005 amendment of 2026-11-02, built in orgs-and-invites stop 4a): what the handler
 * of a TENANT queue reaches, bound to the organization of a JobContext. Narrower than a member's scope: no audit writer, no member
 * write, no enqueue, nothing that acts as a person. The one way to ask about a person is `memberships.verifyActor`, which reads
 * the membership again at run time (ADR 0002 rule 7, ADR 0014 D15).
 */
export interface JobScope {
  organization: {
    /** The job's organization: its id and name (for an email), or null if it is gone. */
    get(): Promise<{ id: string; name: string } | null>;
  };
  memberships: {
    /**
     * The person, as they are NOW in the job's organization, if they still hold `permission`; null when they were removed or
     * lost it (D15). The result is a plain frozen record, never a VerifiedContext: a job never carries or keeps one.
     */
    verifyActor(userId: string, permission: Permission): Promise<VerifiedActor | null>;
  };
  invitations: InvitationJobScope;
}

export function userScope(tx: Tx, userId: string): UserScope {
  return Object.freeze({
    myOrganizations: myOrganizationsRepository(tx, userId),
    invitations: Object.freeze(invitationAcceptRepository(tx, userId)),
    demo: Object.freeze(demoUserRepository(tx, userId)),
  });
}

/** The real registry's job layer: an invitation always enqueues `invitation.send`, whatever registry the scope was built for. */
const realJobLayer = createJobLayer(JOB_QUEUES);

export function organizationScope<R extends QueueRegistry>(
  tx: Tx,
  context: VerifiedContext,
  layer: JobLayer<R>,
  sender: () => JobSender,
): OrganizationScope<R> {
  return Object.freeze({
    organization: organizationRepository(tx, context),
    memberships: membershipsRepository(tx, context),
    invitations: invitationsRepository(
      tx,
      context,
      realJobLayer.organizationJobs(tx, context, sender),
    ),
    projects: projectsRepository(tx, context),
    demoInbox: Object.freeze(demoInboxRepository(tx, context)),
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

export function jobScope(tx: Tx, context: JobContext): JobScope {
  const organizationId = context.organizationId;
  return Object.freeze({
    organization: Object.freeze({
      get: () =>
        dataGuarded("job.organization.get", async () => {
          const [row] = await tx
            .select({ id: organizations.id, name: organizations.name })
            .from(organizations)
            .where(eq(organizations.id, organizationId));
          return row ?? null;
        }),
    }),
    memberships: Object.freeze({
      verifyActor: (userId: string, permission: Permission) =>
        dataGuarded("job.memberships.verifyActor", async () => {
          if (!isUuid(userId)) return null;
          const role = await freshRole(tx, organizationId, userId);
          if (role === null || !authorize({ userId, role }, permission)) return null;
          return Object.freeze({ userId, role });
        }),
    }),
    invitations: Object.freeze(invitationJobRepository(tx, context)),
  });
}
