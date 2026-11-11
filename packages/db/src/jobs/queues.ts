import { randomUUID } from "node:crypto";
import { JOB_QUEUES, PAYLOAD_VERSION, type QueueRegistry } from "@saas/shared";
import { PgBoss } from "pg-boss";

// `ensureQueues` (jobs-and-email step, sub-step 3): creates every queue of the registry, with its policy and its
// dead-letter queue, UNDER THE MIGRATION ROLE and from `ops migrate` (ADR 0007 amendment, note N63). The runtime role
// sends to these queues and, by convention, does not make them (it CAN: it holds INSERT and DELETE on pgboss.queue, so
// a standard queue is only rows; note N156, and a scan test holds that createQueue is called here and nowhere else). Safe to repeat: pg-boss's createQueue does nothing when the queue
// exists (shown on 12.38.0, note N156), and the options that may change (retries, expiry, the dead-letter name) are
// brought up to date. The queue policy CANNOT change after creation (pg-boss refuses: "queue policy cannot be changed
// after creation"), so a registry that disagrees with an existing queue fails here, loudly, instead of being ignored.
// This is the only place in packages/db/src that calls `createQueue` (a scan test holds it).
//
// SCHEDULES (auth stop 6; ADR 0013 D5, option A of note N171). After the queues, the schedules are made to equal the registry: a queue
// with a `cron` has exactly ONE schedule (key "", UTC, its cron, a payload of the envelope alone), and every other row of
// pgboss.schedule is removed. pg-boss's `schedule()` is one `INSERT ... ON CONFLICT (name, key) DO UPDATE`, so registering again
// replaces the row instead of adding one; the comparison below keeps a matching row untouched, so a second run reports "unchanged".
// None of this runs in a caller's transaction: the instance below has its own pool and no `db` is passed, so each statement commits
// on its own (spike S3 stays history, note N229). The payload is fixed when it is written, so every firing carries the same
// correlation id (the cost D5 accepted; the job id is unique per firing).

export interface EnsureQueuesOptions {
  /** A connection string for the MIGRATION role. The caller reads it, never this package. */
  connectionString: string;
}

export interface EnsureQueuesResult {
  /** Queues of the registry plus their dead-letter queues that this call created. */
  created: string[];
  /** Queues that existed and whose options were brought up to date. */
  updated: string[];
  /** Queues that existed and already matched. */
  unchanged: string[];
  /** The schedules (one per queue with a cron, by queue name): which this call created, replaced, found as they were, or removed. */
  schedules: {
    created: string[];
    updated: string[];
    unchanged: string[];
    /** Rows of pgboss.schedule the registry does not name ("queue" or "queue#key"). */
    removed: string[];
  };
}

/** The time zone every schedule is evaluated in. */
const SCHEDULE_TZ = "UTC";

const DEAD_LETTER_OPTIONS = { policy: "standard", retryLimit: 0 } as const;

/** The real registry's queues. */
export function ensureQueues(options: EnsureQueuesOptions): Promise<EnsureQueuesResult> {
  return ensureQueuesFor(JOB_QUEUES, options);
}

/** The same for any registry. NOT exported from an entry: the tests use it with the registry that exists only in tests. */
export async function ensureQueuesFor(
  registry: QueueRegistry,
  { connectionString }: EnsureQueuesOptions,
): Promise<EnsureQueuesResult> {
  // Every schedule's payload is built and checked BEFORE anything is written, so a registry whose cron cannot be filled changes
  // nothing (registryProblems refuses it too; this is the same rule for a registry that was not checked).
  const crons = cronsOf(registry);
  const errors: Error[] = [];
  const boss = new PgBoss({
    connectionString,
    max: 1,
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
  boss.on("error", (error) => errors.push(error));
  const result: EnsureQueuesResult = {
    created: [],
    updated: [],
    unchanged: [],
    schedules: { created: [], updated: [], unchanged: [], removed: [] },
  };
  try {
    await boss.start();
    // Dead-letter queues first: a queue names its dead-letter queue, which has to exist.
    const wanted = Object.entries(registry).flatMap(([name, queue]) => [
      { name: queue.policy.deadLetter, options: DEAD_LETTER_OPTIONS },
      {
        name,
        options: {
          policy: queue.policy.queuePolicy,
          retryLimit: queue.policy.retryLimit,
          retryDelay: queue.policy.retryDelaySeconds,
          retryBackoff: queue.policy.retryBackoff,
          ...(queue.policy.retryDelayMaxSeconds === undefined
            ? {}
            : { retryDelayMax: queue.policy.retryDelayMaxSeconds }),
          expireInSeconds: queue.policy.expireInSeconds,
          deadLetter: queue.policy.deadLetter,
        },
      },
    ]);
    for (const { name, options } of wanted) {
      const existing = await boss.getQueue(name);
      if (existing === null) {
        await boss.createQueue(name, options);
        result.created.push(name);
        continue;
      }
      if (existing.policy !== options.policy) {
        throw new Error(
          `queue "${name}" exists with the policy "${existing.policy}" and the registry says "${options.policy}": pg-boss cannot change a policy after creation. Drop the queue (it must be empty) and run ensureQueues again.`,
        );
      }
      // Everything but the policy, which was compared above and cannot be updated.
      const changeable = Object.fromEntries(
        Object.entries(options).filter(([key]) => key !== "policy"),
      );
      const differs = Object.entries(changeable).some(
        ([key, value]) => (existing as unknown as Record<string, unknown>)[key] !== value,
      );
      if (differs) {
        await boss.updateQueue(name, changeable);
        result.updated.push(name);
      } else {
        result.unchanged.push(name);
      }
    }
    await ensureSchedules(boss, crons, result.schedules);
    if (errors.length > 0) throw errors[0];
    return result;
  } finally {
    await boss.stop({ graceful: false, close: true });
  }
}

interface WantedSchedule {
  cron: string;
  payload: unknown;
  accepts(data: unknown): boolean;
}

/** The schedules a registry asks for, by queue name, each with the payload it would be written with. Throws for a payload that needs more than the envelope. */
function cronsOf(registry: QueueRegistry): Map<string, WantedSchedule> {
  const wanted = new Map<string, WantedSchedule>();
  for (const [name, queue] of Object.entries(registry)) {
    if (queue.policy.cron === undefined) continue;
    const parsed = queue.payload.safeParse({ v: PAYLOAD_VERSION, correlationId: randomUUID() });
    if (!parsed.success) {
      throw new Error(
        `queue "${name}" has a cron, and its payload needs more than the envelope: a schedule's payload is fixed when it is written, so it cannot be filled. Nothing was changed.`,
      );
    }
    wanted.set(name, {
      cron: queue.policy.cron,
      payload: parsed.data,
      accepts: (data) => queue.payload.safeParse(data).success,
    });
  }
  return wanted;
}

/** Makes pgboss.schedule equal to the registry's crons (see the top of this file). Runs after the queues, which a schedule needs. */
async function ensureSchedules(
  boss: PgBoss,
  wanted: Map<string, WantedSchedule>,
  out: EnsureQueuesResult["schedules"],
): Promise<void> {
  const existing = await boss.getSchedules();
  // Anything the registry does not name: a queue that lost its cron, a second key, a schedule written by hand.
  for (const row of existing) {
    if (wanted.has(row.name) && row.key === "") continue;
    await boss.unschedule(row.name, row.key);
    out.removed.push(row.key === "" ? row.name : `${row.name}#${row.key}`);
  }
  for (const [name, { cron, payload, accepts }] of wanted) {
    const row = existing.find((candidate) => candidate.name === name && candidate.key === "");
    if (
      row !== undefined &&
      row.cron === cron &&
      row.timezone === SCHEDULE_TZ &&
      accepts(row.data)
    ) {
      out.unchanged.push(name);
      continue;
    }
    await boss.schedule(name, cron, payload as object, { tz: SCHEDULE_TZ });
    (row === undefined ? out.created : out.updated).push(name);
  }
}
