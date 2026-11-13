import { defineQueues, idField, systemPayload, systemQueue, type QueuePolicy } from "@saas/shared";
import { scopedLayerFor } from "../../src/database.js";

// Registries that exist only in the worker tests (jobs-and-email sub-step 5a). They are made with the helpers the real
// registry uses. Two of them, because the tests of a TestClock need a clone of their own (the clock replaces
// `pgboss.job_now()` for the whole schema, note N142 (c)) and so a registry of their own.

const policy = (name: string, extra: Partial<QueuePolicy> = {}): QueuePolicy => ({
  retryLimit: 2,
  retryDelaySeconds: 1,
  retryBackoff: false,
  expireInSeconds: 60,
  concurrency: 1,
  deadLetter: `${name}.dead`,
  queuePolicy: "standard",
  ...extra,
});

const payload = () => systemPayload({ userId: idField });

/** Real time, the RUNTIME role. Total concurrency 1 + 1 + 1 + 1 + 3 + 1 = 8. */
export const RUNTIME_QUEUES = defineQueues({
  "w.once": systemQueue({ payload: payload(), policy: policy("w.once") }),
  /** Retried: 3 attempts one second apart (the control of the permanent-failure tests). */
  "w.retried": systemQueue({ payload: payload(), policy: policy("w.retried") }),
  "w.invalid": systemQueue({ payload: payload(), policy: policy("w.invalid", { retryLimit: 3 }) }),
  "w.permanent": systemQueue({
    payload: payload(),
    policy: policy("w.permanent", { retryLimit: 3 }),
  }),
  "w.concurrent": systemQueue({
    payload: payload(),
    policy: policy("w.concurrent", { retryLimit: 0, concurrency: 3 }),
  }),
  "w.stop": systemQueue({ payload: payload(), policy: policy("w.stop") }),
});

/** Virtual time, the MIGRATION role (a TestClock attaches objects to the pgboss schema). */
export const CLOCK_QUEUES = defineQueues({
  /** Backoff: gaps in [30, 60] s then [60, 120] s (pg-boss's formula with a 30 s delay), then dead letter. */
  "c.backoff": systemQueue({
    payload: payload(),
    policy: policy("c.backoff", {
      retryLimit: 2,
      retryDelaySeconds: 30,
      retryBackoff: true,
      retryDelayMaxSeconds: 900,
      expireInSeconds: 120,
    }),
  }),
  /** Fixed delay of 30 s, to show that no retry comes early. */
  "c.fixed": systemQueue({
    payload: payload(),
    policy: policy("c.fixed", { retryLimit: 1, retryDelaySeconds: 30 }),
  }),
});

/** One queue with concurrency 3, for the behavioural test of the pool rule. Its computed pool is 3 + the headroom. */
export const POOL_QUEUES = defineQueues({
  "w.pool": systemQueue({
    payload: payload(),
    policy: policy("w.pool", { retryLimit: 0, concurrency: 3 }),
  }),
});

export const poolScopes = scopedLayerFor(POOL_QUEUES);
export const runtimeScopes = scopedLayerFor(RUNTIME_QUEUES);
export const clockScopes = scopedLayerFor(CLOCK_QUEUES);

/**
 * The recurring queue of the cron test (sub-step 5b): one queue, and one clone per scenario, because the scheduler's claim
 * is global to the schema and a TestClock moves it into the virtual future. Its `cron` is written as its schedule by
 * `ensureQueuesFor` (auth stop 6, note N229), so its payload is the envelope alone (a schedule cannot fill an id).
 */
export const CRON_QUEUES = defineQueues({
  "cron.tick": systemQueue({
    payload: systemPayload({}),
    policy: policy("cron.tick", { retryLimit: 0, cron: "* * * * *" }),
  }),
});

/** The queue of the kill test: a short expiry (as in the experiment of note N142 (d)) and one retry a second later. */
export const KILL_QUEUES = defineQueues({
  "k.hold": systemQueue({
    payload: payload(),
    policy: policy("k.hold", { retryLimit: 2, retryDelaySeconds: 1, expireInSeconds: 4 }),
  }),
});

export const killScopes = scopedLayerFor(KILL_QUEUES);
