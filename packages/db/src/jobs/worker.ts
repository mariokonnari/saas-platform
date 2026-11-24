import { performance } from "node:perf_hooks";
import {
  JOB_QUEUES,
  type JobQueues,
  type NamesOf,
  type QueueDefinition,
  type QueueRegistry,
} from "@saas/shared";
import { PgBoss, type Clock, type JobResult, type JobWithMetadata } from "pg-boss";
import { scopedLayerFor } from "../database.js";
import type { Database } from "../handle.js";
import type { JobScope, UnscopedScope } from "../repositories/scope.js";

// The worker side of the job layer (jobs-and-email step, sub-step 5a; ADR 0005 amendment of 2026-11-02). This file is
// the ONLY code that calls `boss.work` (a scan test holds it, like `.send(` and `createQueue(`), and it imports nothing
// from @saas/core: the logger comes in through the small `JobLog` interface, so packages/db stays persistence-only
// (note N163). The worker never creates a queue (`ensureQueues` does, under the migration role) and never migrates.
//
// How a job runs. Every queue of the registry gets one `boss.work` with `batchSize: 1`, `localConcurrency` from the
// queue's policy, `includeMetadata` (to know the retry limit) and `perJobResults`: the handler of pg-boss returns what
// became of the job, `completed`, `failed` (retried by the policy, then dead-lettered by pg-boss) or `deadletter`, which
// fails the job at once and routes it to the dead-letter queue "bypassing any remaining retries" (types.d.ts of 12.38.0;
// the tests show it). That is how an invalid payload and a `PermanentJobError` skip the retries.

/** Fields of one log line. The values are ids, counts and names, never a payload and never an error message. */
export type JobLogFields = Readonly<Record<string, unknown>>;

/** What the worker needs from a logger. @saas/core's logger fits; the message is always a fixed string. */
export interface JobLog {
  info(fields: JobLogFields, message: string): void;
  warn(fields: JobLogFields, message: string): void;
  error(fields: JobLogFields, message: string): void;
}

/** Thrown by a handler to say "do not try again": the job goes to the dead-letter queue at once. Its message is never logged. */
export class PermanentJobError extends Error {
  override name = "PermanentJobError";
}

type PayloadOf<R extends QueueRegistry, Q extends NamesOf<R>> = ReturnType<
  R[Q]["payload"]["parse"]
>;

export interface JobInput<Payload> {
  jobId: string;
  /** 1 for the first run, 2 for the first retry, and so on. */
  attempt: number;
  correlationId: string;
  /** Aborted when the job's time runs out, when the claim is lost, or when a graceful stop reaches its timeout. */
  signal: AbortSignal;
  /** Parsed with the queue's strict schema before the handler runs. */
  payload: Payload;
}

/** What the handler of a SYSTEM queue gets: the unscoped scope (global tables only), in one transaction (ADR 0005 rule 8). */
export interface SystemHandlerContext<R extends QueueRegistry> {
  unscoped<T>(use: (scope: UnscopedScope<R>) => Promise<T>): Promise<T>;
}

/**
 * What the handler of a TENANT queue gets (register row 24, orgs-and-invites stop 4a): the job's organization id and `scoped`, which
 * runs `use` in one transaction with the job scope of that organization. The JobContext itself stays inside the job layer: the handler
 * never holds it, so it cannot keep it, pass it on or put it in a payload. No user and no role (ADR 0005 rule 4).
 */
export interface TenantHandlerContext {
  readonly organizationId: string;
  scoped<T>(use: (scope: JobScope) => Promise<T>): Promise<T>;
}

/** The context of a queue's handler, by the queue's scope in the registry. */
export type HandlerContextOf<
  R extends QueueRegistry,
  Q extends NamesOf<R>,
> = R[Q]["scope"] extends "tenant" ? TenantHandlerContext : SystemHandlerContext<R>;

export type JobHandler<R extends QueueRegistry, Q extends NamesOf<R>> = (
  job: JobInput<PayloadOf<R, Q>>,
  context: HandlerContextOf<R, Q>,
) => Promise<void>;

/** One handler per queue of the registry, system and tenant, so a queue without a handler is a compile error. */
export type JobHandlers<R extends QueueRegistry = JobQueues> = {
  readonly [Q in NamesOf<R>]: JobHandler<R, Q>;
};

export interface JobWorkerOptions<R extends QueueRegistry = JobQueues> {
  /** The RUNTIME role's connection string for the worker's own pg-boss pool. This module reads no environment variable. */
  connectionString: string;
  /** The Database the handlers' `unscoped` runs on. The caller closes it, after the worker (shutdown order). */
  database: Database;
  handlers: JobHandlers<R>;
  /**
   * Whether this process runs pg-boss's cron scheduler, which turns the rows of pgboss.schedule into jobs. The rows are written by
   * `ensureQueues` from the registry's `cron` field (ADR 0013 D5). Every production worker passes true (note N229); the tests pass both.
   */
  schedule: boolean;
  log: JobLog;
  /** pg-boss emits "error" events and an emitter with no listener throws, so the caller decides (the logger, in the app). */
  onError: (error: Error) => void;
}

export interface JobWorker {
  /** Starts pg-boss (supervision on) and one `work` per queue. Safe to call twice. A failed start closes what it opened. */
  start(): Promise<void>;
  /**
   * Stops fetching, lets running handlers finish for up to `timeoutMs`, then aborts their signals and fails their jobs
   * (they are retried by the policy), then closes the pool. Safe to call twice and before `start`.
   */
  stop(options?: { timeoutMs?: number }): Promise<void>;
}

/** Connections the pool keeps beyond one per running handler: the fetches, the settlements and the maintenance pass. */
export const POOL_HEADROOM = 4;
/** pg-boss does not wait less than a second for a graceful stop. */
const MIN_STOP_TIMEOUT_MS = 1_000;
const DEFAULT_STOP_TIMEOUT_MS = 30_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * The pool size rule: one connection for every handler that can run at once (the sum of the concurrency of every queue, system
 * and tenant: a tenant handler's `scoped` transaction holds a connection too, since stop 4a), plus `POOL_HEADROOM`. It sizes TWO
 * pools, and they are not the same pool:
 *  - the Database the handlers' transactions run on. Each running handler can hold one of its connections, so
 *    a pool smaller than the total concurrency makes handlers wait for each other (shown by a test: with the computed
 *    size all run in parallel, with a pool of one they take turns);
 *  - the worker's own pg-boss pool (the fetches, the settlements, the maintenance pass). A handler of this kind holds
 *    none of it (pg-boss holds one only for a `transactional` worker), so here the rule is a conservative bound, and a
 *    smaller pool does not break a test (note N168).
 */
export function poolSizeFor(registry: QueueRegistry): number {
  return (
    Object.values(registry).reduce((sum, queue) => sum + queue.policy.concurrency, 0) +
    POOL_HEADROOM
  );
}

/** The size for the Database of a worker over the real registry: what the application passes as `max` to `createDatabase`. */
export function jobWorkerPoolSize(): number {
  return poolSizeFor(JOB_QUEUES);
}

/** The worker of the real registry. */
export function createJobWorker(options: JobWorkerOptions<JobQueues>): JobWorker {
  return createJobWorkerFor(JOB_QUEUES, options);
}

/** Seams for the tests of this package, never part of an entry: a clock for pg-boss, and a faster poll. */
export interface JobWorkerTestSeams {
  clock?: Clock;
  pollingIntervalSeconds?: number;
  /**
   * How often the supervisor looks for expired jobs. pg-boss's default is a minute for BOTH of its timers (the pass,
   * `superviseIntervalSeconds`, and the per-queue claim inside it, `monitorIntervalSeconds`; shown by the kill test, which
   * timed out with only the first set), so the seam sets both. The kill test shortens it.
   */
  maintenanceIntervalSeconds?: number;
}

/**
 * The same for any registry. NOT exported from an entry (like `ensureQueuesFor` and `scopedLayerFor`): the tests use it
 * with registries that exist only in tests, and with a TestClock, which needs the migration role.
 */
export function createJobWorkerFor<R extends QueueRegistry>(
  registry: R,
  { connectionString, database, handlers, schedule, log, onError }: JobWorkerOptions<R>,
  seams: JobWorkerTestSeams = {},
): JobWorker {
  const queues = Object.entries(registry);
  type AnyHandler = (job: JobInput<never>, context: unknown) => Promise<void>;
  const handlerOf = handlers as unknown as Readonly<Record<string, AnyHandler | undefined>>;
  for (const [name] of queues) {
    if (handlerOf[name] === undefined) throw new Error(`queue "${name}" has no handler`);
  }
  const layer = scopedLayerFor(registry);
  const systemContext: SystemHandlerContext<R> = Object.freeze({
    unscoped: <T>(use: (scope: UnscopedScope<R>) => Promise<T>) =>
      layer.withUnscoped(database, use),
  });

  /**
   * The context of one TENANT job (register row 24): the job layer reads the organization of the payload and issues a JobContext,
   * or returns null when the organization is gone (a no-op). The handler gets the id and a closure over the context, never the object.
   */
  async function tenantContextFor(organizationId: string): Promise<TenantHandlerContext | null> {
    const jobContext = await layer.issueJobContext(database, organizationId);
    if (jobContext === null) return null;
    return Object.freeze({
      organizationId: jobContext.organizationId,
      scoped: <T>(use: (scope: JobScope) => Promise<T>) => layer.withJob(database, jobContext, use),
    });
  }

  const boss = new PgBoss({
    connectionString,
    max: poolSizeFor(registry),
    migrate: false,
    createSchema: false,
    supervise: true,
    schedule,
    ...(seams.clock === undefined ? {} : { clock: seams.clock }),
    ...(seams.maintenanceIntervalSeconds === undefined
      ? {}
      : {
          superviseIntervalSeconds: seams.maintenanceIntervalSeconds,
          monitorIntervalSeconds: seams.maintenanceIntervalSeconds,
        }),
  });
  boss.on("error", onError);

  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;

  async function runJob(
    queue: string,
    definition: QueueDefinition,
    job: JobWithMetadata<unknown>,
  ): Promise<JobResult> {
    const startedAt = performance.now();
    const attempt = job.retryCount + 1;
    const last = job.retryCount >= job.retryLimit;
    const given = (job.data as { correlationId?: unknown } | null)?.correlationId;
    const correlationId = typeof given === "string" && UUID.test(given) ? given : undefined;
    const base = { queue, jobId: job.id, attempt };
    const elapsed = () => Math.round(performance.now() - startedAt);

    const parsed = definition.payload.safeParse(job.data);
    if (!parsed.success) {
      // Nothing about the payload is logged, not even the issues: a path is a field name and a code is a class.
      log.error(
        {
          ...base,
          correlationId,
          durationMs: elapsed(),
          outcome: "dead-lettered",
          errorClass: "InvalidPayload",
        },
        "job payload is invalid, dead-lettered without retries",
      );
      return { id: job.id, status: "deadletter", output: { errorClass: "InvalidPayload" } };
    }
    const payload = parsed.data as { correlationId: string; organizationId?: string };
    log.info({ ...base, correlationId: payload.correlationId }, "job started");
    try {
      let context: unknown = systemContext;
      if (definition.scope === "tenant") {
        // The schema of a tenant queue requires a uuid organizationId (registryProblems), so it is there.
        const tenant = await tenantContextFor(payload.organizationId as string);
        if (tenant === null) {
          // ADR 0005 rule 4: a job whose organization is gone does nothing. Completed, not retried: retrying cannot bring it back.
          log.warn(
            {
              ...base,
              correlationId: payload.correlationId,
              durationMs: elapsed(),
              outcome: "completed",
            },
            "job organization no longer exists, nothing done",
          );
          return { id: job.id, status: "completed" };
        }
        context = tenant;
      }
      await (handlerOf[queue] as AnyHandler)(
        {
          jobId: job.id,
          attempt,
          correlationId: payload.correlationId,
          signal: job.signal,
          payload: payload as never,
        },
        context,
      );
      log.info(
        {
          ...base,
          correlationId: payload.correlationId,
          durationMs: elapsed(),
          outcome: "completed",
        },
        "job completed",
      );
      return { id: job.id, status: "completed" };
    } catch (error) {
      const summary = describe(error);
      const fields = { ...base, correlationId: payload.correlationId, durationMs: elapsed() };
      if (error instanceof PermanentJobError) {
        log.error(
          { ...fields, outcome: "dead-lettered", ...summary },
          "job failed permanently, dead-lettered without retries",
        );
        return { id: job.id, status: "deadletter", output: summary };
      }
      if (last) {
        log.error(
          { ...fields, outcome: "dead-lettered", ...summary },
          "job failed on its last attempt, dead-lettered",
        );
      } else {
        log.warn({ ...fields, outcome: "retry", ...summary }, "job failed, will be retried");
      }
      return { id: job.id, status: "failed", output: summary };
    }
  }

  async function doStart(): Promise<void> {
    try {
      await boss.start();
      // `boss.work` on a queue that does not exist raises no error (shown on 12.38.0, note N171): the worker would
      // start, log that it is running and never receive a job. So the queues are checked first, and a missing one
      // (or a missing dead-letter queue, where a job that failed for the last time would have to go) stops the start.
      for (const [name, definition] of queues) {
        for (const wanted of [name, definition.policy.deadLetter]) {
          if ((await boss.getQueue(wanted)) !== null) continue;
          // The queue name comes from the registry, not from a payload or a message, so it is safe to log.
          log.error({ queue: wanted }, "job queue is missing, run ops migrate");
          throw Object.assign(new Error(`job queue "${wanted}" is missing: run ops migrate`), {
            code: "QUEUE_MISSING",
          });
        }
      }
      for (const [name, definition] of queues) {
        await boss.work(
          name,
          {
            batchSize: 1,
            localConcurrency: definition.policy.concurrency,
            includeMetadata: true,
            perJobResults: true,
            ...(seams.pollingIntervalSeconds === undefined
              ? {}
              : { pollingIntervalSeconds: seams.pollingIntervalSeconds }),
          },
          (jobs) => Promise.all(jobs.map((job) => runJob(name, definition, job))),
        );
      }
    } catch (error) {
      // A failed start leaves its connection open (note N156 (c)); close it so that nothing leaks.
      await boss.stop({ graceful: false, close: true }).catch(() => undefined);
      throw error;
    }
  }

  return {
    start() {
      if (stopping !== undefined) return Promise.reject(new Error("the job worker was stopped"));
      return (starting ??= doStart());
    },
    stop({ timeoutMs = DEFAULT_STOP_TIMEOUT_MS } = {}) {
      stopping ??= (async () => {
        // A start that is still running must finish (or fail) before the instance can be stopped.
        const started = await starting?.then(
          () => true,
          () => false,
        );
        // Never started, or the failed start already closed everything: there is nothing to stop.
        if (started !== true) return;
        await boss.stop({
          graceful: true,
          close: true,
          timeout: Math.max(timeoutMs, MIN_STOP_TIMEOUT_MS),
        });
      })();
      return stopping;
    },
  };
}

/** The class and the code of an error, and nothing else: its message can quote a payload, an address or a connection string. */
function describe(error: unknown): { errorClass: string; errorCode?: string } {
  if (typeof error !== "object" || error === null) return { errorClass: typeof error };
  const name = (error as { constructor?: { name?: unknown } }).constructor?.name;
  const code = (error as { code?: unknown }).code;
  // A code is a short token (`ECONNREFUSED`, `57P01`); anything longer or odder could be a message, so it is dropped.
  const text = typeof code === "string" || typeof code === "number" ? String(code) : undefined;
  return {
    errorClass: typeof name === "string" && name !== "" ? name : "Object",
    ...(text !== undefined && SAFE_CODE.test(text) ? { errorCode: text } : {}),
  };
}
