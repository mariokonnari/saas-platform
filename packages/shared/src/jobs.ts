import { z } from "zod";

// The queue registry (ADR 0005 amendment of 2026-11-02, jobs-and-email step): the ONE list of job queues. Each entry
// has its name, its scope, the Zod schema of its payload and its policy. Everything that touches a queue reads this
// list: the enqueue method of the scopes, the worker, `ops migrate` (which creates the queues) and the tests that fail
// when a queue has no schema, no policy or no handler.
//
// A payload is ids only (ADR 0005 rule 3): a version, a correlation id and uuids, plus an `organizationId` for a
// tenant queue. No row contents, no address, no token, no name, no link. The schemas are strict, so a field nobody
// declared is refused instead of stored, and `jobs-policy.ts` walks every schema and refuses a field named like
// personal data and any string that is not a uuid or an enum.

/** The version of the payload envelope. A change of shape adds a number, it never edits a stored one. */
export const PAYLOAD_VERSION = 1;

/** "system": no organization, the unscoped scope (global tables only). "tenant": carries an `organizationId`. */
export type QueueScope = "system" | "tenant";

/** pg-boss's queue policies that the project uses: `short` allows one queued job per singleton key (note N142 (b)). */
export type QueuePolicyName = "standard" | "short";

export interface QueuePolicy {
  /** How many times a failed job is tried again before it goes to the dead-letter queue. */
  retryLimit: number;
  /** Seconds before the first retry. */
  retryDelaySeconds: number;
  /** Exponential backoff on top of the delay. */
  retryBackoff: boolean;
  /** Upper bound of one delay, in seconds, when backoff is on. */
  retryDelayMaxSeconds?: number;
  /** A job active for longer than this is treated as lost and retried (a worker that died, note N142 (d)). */
  expireInSeconds: number;
  /** How many jobs of this queue one worker process runs at once. */
  concurrency: number;
  /** The queue that receives a job after its last failed attempt. Nothing consumes it. */
  deadLetter: string;
  /** The queue policy of pg-boss (dedupe: note N142 (b)). */
  queuePolicy: QueuePolicyName;
  /**
   * A five-field cron expression, in UTC, for a recurring job. `ensureQueues` (run by `ops migrate`, the migration role) registers it
   * as the queue's one schedule (ADR 0013 D5). Only a system queue whose payload is the envelope alone may have one: a schedule's
   * payload is fixed when it is registered, so it cannot carry a per-run id (`registryProblems` refuses anything else).
   */
  cron?: string;
}

export interface QueueDefinition<
  S extends QueueScope = QueueScope,
  P extends z.ZodObject = z.ZodObject,
> {
  scope: S;
  payload: P;
  policy: QueuePolicy;
}

export type QueueRegistry = Readonly<Record<string, QueueDefinition>>;

type IdFields = Readonly<Record<string, z.ZodType>>;

/** The one kind of string a payload may hold besides an enum: a uuid. Exported so that a registry built elsewhere (the tests) needs no copy of Zod. */
export const idField = z.uuid();

/** The payload of a system queue: the envelope plus the fields given. Strict. */
export function systemPayload<F extends IdFields>(fields: F) {
  return z.strictObject({
    v: z.literal(PAYLOAD_VERSION),
    correlationId: z.uuid(),
    ...fields,
  });
}

/** The payload of a tenant queue: the envelope, `organizationId` and the fields given. Strict. */
export function tenantPayload<F extends IdFields>(fields: F) {
  return z.strictObject({
    v: z.literal(PAYLOAD_VERSION),
    correlationId: z.uuid(),
    organizationId: z.uuid(),
    ...fields,
  });
}

export function systemQueue<P extends z.ZodObject>(definition: {
  payload: P;
  policy: QueuePolicy;
}): QueueDefinition<"system", P> {
  return { scope: "system", ...definition };
}

export function tenantQueue<P extends z.ZodObject>(definition: {
  payload: P;
  policy: QueuePolicy;
}): QueueDefinition<"tenant", P> {
  return { scope: "tenant", ...definition };
}

/** Keeps the literal queue names and types of a registry. A registry for tests is made the same way. */
export function defineQueues<const R extends QueueRegistry>(registry: R): Readonly<R> {
  return Object.freeze(registry);
}

/** The transactional emails the worker knows how to build. The template is chosen by name, never by content. */
export const EMAIL_TEMPLATES = [
  "test-email",
  "verify-email",
  "account-exists",
  "password-reset",
  "password-changed",
] as const;
export type EmailTemplate = (typeof EMAIL_TEMPLATES)[number];

/**
 * The real registry: two system queues and ONE tenant queue, `invitation.send`, the first real tenant job (orgs-and-invites
 * stop 4a; ADR 0014, register row 24). The tenant path's generic rules are still tested with a registry that exists only in tests.
 */
export const JOB_QUEUES = defineQueues({
  // The auth cleanup (ADR 0013 stop 6, note N229): expired sessions, expired tokens and old rate-limit windows, in bounded batches,
  // through the unscoped scope. Hygiene only: every read already refuses an expired row, so correctness never waits for it.
  "auth.cleanup": systemQueue({
    payload: systemPayload({}),
    policy: {
      // A failed pass is tried twice more, a minute apart; the next firing (10 minutes) would also do the work.
      retryLimit: 2,
      retryDelaySeconds: 60,
      retryBackoff: false,
      // Longer than any pass is expected to take (measured in N229); the handler stops between batches when its signal fires.
      expireInSeconds: 600,
      concurrency: 1,
      deadLetter: "auth.cleanup.dead",
      // A cron firing has no singleton key, and under `short` every keyless job is one group (N156 (a)), so while one cleanup is
      // still queued (a worker down for an hour) the next firings are dropped instead of piling up.
      queuePolicy: "short",
      // Every 10 minutes, UTC. Why: see N229 (small passes, a backlog of at most about one interval, a pass that may start up to about
      // 35 s late, N183).
      cron: "*/10 * * * *",
    },
  }),
  // The payload names the user and the template and nothing else: the address is read from `users` by the
  // handler, and the body is built there (ADR 0005 rule 3).
  "email.send": systemQueue({
    payload: systemPayload({ userId: z.uuid(), template: z.enum(EMAIL_TEMPLATES) }),
    policy: {
      retryLimit: 5,
      retryDelaySeconds: 30,
      retryBackoff: true,
      retryDelayMaxSeconds: 900,
      expireInSeconds: 120,
      concurrency: 4,
      deadLetter: "email.send.dead",
      queuePolicy: "short",
    },
  }),
  // The invitation email (ADR 0014, orgs-and-invites stop 4a): enqueued by `scope.invitations.create` in the SAME transaction as the
  // invitation. Ids only: the organization (filled in by the job layer from the context) and the invitation. The address, the role
  // and the token are never here (ADR 0005 rule 3): the handler reads the row in its organization and makes the token itself.
  "invitation.send": tenantQueue({
    payload: tenantPayload({ invitationId: z.uuid() }),
    policy: {
      // The policy of email.send: a mail server that is down for a while still gets the message, a retry replaces the token.
      retryLimit: 5,
      retryDelaySeconds: 30,
      retryBackoff: true,
      retryDelayMaxSeconds: 900,
      expireInSeconds: 120,
      concurrency: 2,
      deadLetter: "invitation.send.dead",
      queuePolicy: "short",
    },
  }),
});

export type JobQueues = typeof JOB_QUEUES;

// The same helpers over any registry, so the facade can be typed against a test registry too.
export type NamesOf<R extends QueueRegistry> = Extract<keyof R, string>;
export type SystemQueuesOf<R extends QueueRegistry> = {
  [K in NamesOf<R>]: R[K]["scope"] extends "system" ? K : never;
}[NamesOf<R>];
export type TenantQueuesOf<R extends QueueRegistry> = {
  [K in NamesOf<R>]: R[K]["scope"] extends "tenant" ? K : never;
}[NamesOf<R>];
/** What a caller gives: the stored payload without the fields the job layer fills in. */
export type InputOfIn<R extends QueueRegistry, Q extends NamesOf<R>> = Omit<
  z.input<R[Q]["payload"]>,
  "v" | "correlationId" | "organizationId"
>;

export type QueueName = NamesOf<JobQueues>;
export type SystemQueue = SystemQueuesOf<JobQueues>;
export type TenantQueue = TenantQueuesOf<JobQueues>;
export type InputOf<Q extends QueueName> = InputOfIn<JobQueues, Q>;
