import {
  defineQueues,
  idField,
  systemPayload,
  systemQueue,
  tenantPayload,
  tenantQueue,
  type QueuePolicy,
} from "@saas/shared";
import { scopedLayerFor } from "../../src/database.js";

// The registry that exists only in tests (decision D2, note N146): the real registry has one system queue and no tenant
// queue, so the tenant path (organizationId injected from the context, atomic through withOrganization) is tested with
// these. They are made with the same helpers the real registry uses, and `scopedLayerFor` (not exported from the package
// entry) binds the scopes to them. A clone gets these queues from `ensureQueuesFor(TEST_JOB_QUEUES, ...)` as the
// migration role; the runtime role only sends to them.

const policy = (name: string, extra: Partial<QueuePolicy> = {}): QueuePolicy => ({
  retryLimit: 2,
  retryDelaySeconds: 1,
  retryBackoff: true,
  expireInSeconds: 30,
  concurrency: 1,
  deadLetter: `${name}.dead`,
  queuePolicy: "standard",
  ...extra,
});

export const TEST_JOB_QUEUES = defineQueues({
  /** A tenant queue with the `short` policy, so a dedupe key works on it. */
  "test.tenant-touch": tenantQueue({
    payload: tenantPayload({ projectId: idField }),
    policy: policy("test.tenant-touch", { queuePolicy: "short" }),
  }),
  /** A tenant queue with the `standard` policy: a dedupe key does nothing on it (note N142 (b)). */
  "test.tenant-plain": tenantQueue({
    payload: tenantPayload({ projectId: idField }),
    policy: policy("test.tenant-plain"),
  }),
  /** A recurring system queue (used by the worker tests of sub-step 5). */
  "test.recurring": systemQueue({
    payload: systemPayload({}),
    policy: policy("test.recurring", { cron: "* * * * *", queuePolicy: "short" }),
  }),
  /** A system queue with ids only, for the system-scope rules. */
  "test.system-touch": systemQueue({
    payload: systemPayload({ userId: idField }),
    policy: policy("test.system-touch", { queuePolicy: "short" }),
  }),
});

/** `withOrganization` and `withUnscoped` bound to the test registry. */
export const testScopes = scopedLayerFor(TEST_JOB_QUEUES);
