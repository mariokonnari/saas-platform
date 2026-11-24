import { randomUUID } from "node:crypto";
import {
  PAYLOAD_VERSION,
  type InputOfIn,
  type NamesOf,
  type QueueRegistry,
  type SystemQueuesOf,
  type TenantQueuesOf,
} from "@saas/shared";
import { assertIssued, type VerifiedContext } from "../context.js";
import { dataGuarded } from "../data-error.js";
import type { Tx } from "../handle.js";
import { enqueue } from "./enqueue.js";
import type { JobSender } from "./sender.js";

// The enqueue side of the job layer (ADR 0005 amendment of 2026-11-02, option A, notes N143 and N152). `scope.jobs.enqueue`
// runs on the scope's own transaction, so the job and the business write commit or roll back together, and the
// transaction itself is never handed to the caller. The layer is made for a REGISTRY: the real one in production
// (`JOB_QUEUES`), a test-only one in the tests (a tenant queue), through `createJobLayer`, which the package entry does
// not export (like `databaseFromPool`).

/** What a caller may pass besides the payload. */
export interface JobEnqueueOptions {
  /** A key that makes a second enqueue of the same thing a no-op while the first is still queued (best-effort, N142 (b)). */
  dedupeKey?: string;
  /** Not before this time. */
  startAfter?: Date;
  /** Joins this job to a request or a run that started it. A uuid. Generated when not given. */
  correlationId?: string;
}

export type EnqueueResult =
  { status: "queued"; jobId: string; correlationId: string } | { status: "deduplicated" };

export interface OrganizationJobs<R extends QueueRegistry> {
  /** Tenant queues only; the organization is the one of the verified context, and a caller cannot name another. */
  enqueue<Q extends TenantQueuesOf<R>>(
    queue: Q,
    payload: InputOfIn<R, Q>,
    options?: JobEnqueueOptions,
  ): Promise<EnqueueResult>;
}

export interface UnscopedJobs<R extends QueueRegistry> {
  /** System queues only: jobs with no organization, on the allowlist of the registry (ADR 0005 rule 8). */
  enqueue<Q extends SystemQueuesOf<R>>(
    queue: Q,
    payload: InputOfIn<R, Q>,
    options?: JobEnqueueOptions,
  ): Promise<EnqueueResult>;
}

/** A refused enqueue. The message names the queue and the fields, never a value. */
export class JobEnqueueError extends Error {
  override name = "JobEnqueueError";
}

export interface JobLayer<R extends QueueRegistry> {
  readonly registry: R;
  organizationJobs(
    tx: Tx,
    context: VerifiedContext,
    sender: () => JobSender,
  ): Readonly<OrganizationJobs<R>>;
  unscopedJobs(tx: Tx, sender: () => JobSender): Readonly<UnscopedJobs<R>>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** The fields the layer fills in. A caller who gives one is refused, not overwritten. */
const RESERVED = ["v", "correlationId", "organizationId"] as const;

export function createJobLayer<R extends QueueRegistry>(registry: R): JobLayer<R> {
  async function run(
    tx: Tx,
    sender: () => JobSender,
    kind: "system" | "tenant",
    organizationId: string | undefined,
    queue: string,
    payload: unknown,
    options: JobEnqueueOptions,
  ): Promise<EnqueueResult> {
    const definition = registry[queue];
    if (definition === undefined) {
      throw new JobEnqueueError(`unknown queue "${queue}": it is not in the registry`);
    }
    if (definition.scope !== kind) {
      throw new JobEnqueueError(
        `queue "${queue}" is a ${definition.scope} queue and cannot be enqueued from the ${kind === "tenant" ? "organization" : "unscoped"} scope`,
      );
    }
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw new JobEnqueueError(`queue "${queue}": the payload must be an object of ids`);
    }
    const given = payload as Record<string, unknown>;
    for (const [key, value] of Object.entries(given)) {
      if (isIssuedContext(value)) {
        throw new JobEnqueueError(
          `queue "${queue}": a VerifiedContext was put in the payload (field "${key}"); a job never carries one (ADR 0005 amendment of 2026-11-02)`,
        );
      }
    }
    for (const field of RESERVED) {
      if (field in given) {
        throw new JobEnqueueError(
          `queue "${queue}": the field "${field}" is filled in by the job layer and cannot be given by the caller`,
        );
      }
    }
    const correlationId = options.correlationId ?? randomUUID();
    if (!UUID.test(correlationId)) {
      throw new JobEnqueueError(`queue "${queue}": the correlation id must be a uuid`);
    }
    const stored = definition.payload.safeParse({
      v: PAYLOAD_VERSION,
      correlationId,
      ...(organizationId === undefined ? {} : { organizationId }),
      ...given,
    });
    if (!stored.success) {
      // Paths and codes only: an issue message can quote the offending value, and a payload may have been built
      // from data that must not reach a log (ADR 0005 rule 3).
      const where = stored.error.issues
        .map((issue) => `${issue.path.join(".") || "(payload)"}: ${issue.code}`)
        .join("; ");
      throw new JobEnqueueError(`queue "${queue}": the payload is not valid (${where})`);
    }
    // Under the policy `short` pg-boss allows ONE queued job per singleton key, and a job with no key is one more group:
    // a second keyless enqueue while the first is still queued would be dropped (found in sub-step 3, note N156: a
    // distinct email lost). So a `short` queue always gets a key: the caller's `dedupeKey` when it wants dedupe, else the
    // correlation id, which is unique and so never collides.
    const singletonKey =
      options.dedupeKey ?? (definition.policy.queuePolicy === "short" ? correlationId : undefined);
    // Everything above refuses a bad call with a JobEnqueueError that names the queue and the fields, never a value. What follows
    // touches the database, and a failure there leaves as the neutral DataError (`jobs.enqueue failed (SQLSTATE)`): pg-boss and
    // Drizzle can put the statement's parameters, the payload, in the message they throw (orgs-and-invites stop 4a; the frozen
    // pending list of query-functions-guarded.test.ts lost both enqueue entries in the same change).
    return dataGuarded("jobs.enqueue", async () => {
      const boss = await sender().ready();
      const jobId = await enqueue(boss, tx, queue, stored.data, {
        ...(singletonKey === undefined ? {} : { singletonKey }),
        ...(options.startAfter === undefined ? {} : { startAfter: options.startAfter }),
      });
      return jobId === null
        ? ({ status: "deduplicated" } as const)
        : ({ status: "queued", jobId, correlationId } as const);
    });
  }

  return {
    registry,
    organizationJobs(tx, context, sender) {
      return Object.freeze({
        enqueue: (queue: string, payload: unknown, options: JobEnqueueOptions = {}) =>
          run(tx, sender, "tenant", context.organizationId, queue, payload, options),
      });
    },
    unscopedJobs(tx, sender) {
      return Object.freeze({
        enqueue: (queue: string, payload: unknown, options: JobEnqueueOptions = {}) =>
          run(tx, sender, "system", undefined, queue, payload, options),
      });
    },
  };
}

/** True when `value` is a context that `verifyMembership` issued. */
function isIssuedContext(value: unknown): boolean {
  try {
    assertIssued(value);
    return true;
  } catch {
    return false;
  }
}

export type { NamesOf };
