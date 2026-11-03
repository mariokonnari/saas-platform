import type { JobHandlers } from "@saas/db";

/** The part of a logger the handlers need. @saas/core's logger fits. */
export interface HandlerLog {
  info(fields: Record<string, unknown>, message: string): void;
}

/**
 * The job handlers of the worker, one per system queue of the registry (a missing one is a compile error).
 *
 * TEMPORARY (jobs-and-email sub-step 5a): `email.send` only logs that a send was requested and completes. It has no
 * mailer and reads no address: the real handler (read the user, build the template, send, with the idempotency rules of
 * ADR 0005) replaces it in sub-step 6. The line carries the template name, the user id and the correlation id, which are
 * the ids the payload holds; an address never reaches a log.
 */
export function createHandlers(log: HandlerLog): JobHandlers {
  return {
    "email.send": async ({ payload, correlationId }) => {
      log.info(
        { template: payload.template, userId: payload.userId, correlationId },
        "email send requested",
      );
    },
  };
}
