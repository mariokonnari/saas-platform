import { JOB_QUEUES, type QueueRegistry } from "@saas/shared";
import { PgBoss } from "pg-boss";

// `ensureQueues` (jobs-and-email step, sub-step 3): creates every queue of the registry, with its policy and its
// dead-letter queue, UNDER THE MIGRATION ROLE and from `ops migrate` (ADR 0007 amendment, note N63). The runtime role
// sends to these queues and, by convention, does not make them (it CAN: it holds INSERT and DELETE on pgboss.queue, so
// a standard queue is only rows; note N156, and a scan test holds that createQueue is called here and nowhere else). Safe to repeat: pg-boss's createQueue does nothing when the queue
// exists (shown on 12.38.0, note N156), and the options that may change (retries, expiry, the dead-letter name) are
// brought up to date. The queue policy CANNOT change after creation (pg-boss refuses: "queue policy cannot be changed
// after creation"), so a registry that disagrees with an existing queue fails here, loudly, instead of being ignored.
// This is the only place in packages/db/src that calls `createQueue` (a scan test holds it).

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
}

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
  const result: EnsureQueuesResult = { created: [], updated: [], unchanged: [] };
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
    if (errors.length > 0) throw errors[0];
    return result;
  } finally {
    await boss.stop({ graceful: false, close: true });
  }
}
