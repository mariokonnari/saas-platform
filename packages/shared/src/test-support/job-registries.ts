import { z } from "zod";
import {
  defineQueues,
  systemPayload,
  systemQueue,
  tenantPayload,
  tenantQueue,
  type QueuePolicy,
} from "../jobs.js";

// Registries that exist only for tests (decision D2, note N146). They are NOT exported from the package entry, and
// the real registry has no tenant queue: the tenant path and a recurring job are tested with these. A test in another
// workspace cannot import this file (the deep-import and relative-workspace rules), so it builds its own with
// `defineQueues` and the helpers that the entry does export.

export const TEST_POLICY: QueuePolicy = {
  retryLimit: 2,
  retryDelaySeconds: 1,
  retryBackoff: true,
  expireInSeconds: 30,
  concurrency: 1,
  deadLetter: "x.dead",
  queuePolicy: "standard",
};

export const policyFor = (name: string, extra: Partial<QueuePolicy> = {}): QueuePolicy => ({
  ...TEST_POLICY,
  deadLetter: `${name}.dead`,
  ...extra,
});

/** One tenant queue (carries an organizationId) and one recurring system queue (a cron). */
export const TEST_REGISTRY = defineQueues({
  "test.tenant-touch": tenantQueue({
    payload: tenantPayload({ projectId: z.uuid() }),
    policy: policyFor("test.tenant-touch"),
  }),
  "test.recurring": systemQueue({
    payload: systemPayload({}),
    policy: policyFor("test.recurring", { cron: "* * * * *", queuePolicy: "short" }),
  }),
});

export type TestRegistry = typeof TEST_REGISTRY;
