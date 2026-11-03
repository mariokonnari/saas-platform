import type { Logger } from "@saas/core";

export interface Worker {
  /** Logs the startup and keeps the process alive. */
  start(): void;
  /** Stops cleanly. Safe to call more than once. */
  stop(): Promise<void>;
  /** Resolves when the worker has stopped. */
  readonly stopped: Promise<void>;
}

// Nothing keeps a Node process alive on its own. The real queue connection will (pg-boss, in a later
// step). Until then a timer that does nothing stands in for it, so the worker stays up and waits.
const KEEP_ALIVE_MS = 60_000;

/**
 * The worker scaffold: no queue, no job handlers, no database. It starts, waits, and stops on request.
 * The queue (pg-boss) arrives with the runnable spike and the jobs-and-email step.
 */
export function createWorker(options: { log: Logger }): Worker {
  const { log } = options;
  let keepAlive: NodeJS.Timeout | undefined;
  let started = false;
  let markStopped!: () => void;
  const stopped = new Promise<void>((resolve) => {
    markStopped = resolve;
  });

  return {
    stopped,
    start(): void {
      if (started) return;
      started = true;
      keepAlive = setInterval(() => {}, KEEP_ALIVE_MS);
      log.info({}, "worker started (no queue yet, waiting)");
    },
    async stop(): Promise<void> {
      if (keepAlive !== undefined) clearInterval(keepAlive);
      keepAlive = undefined;
      if (started) log.info({}, "worker stopped");
      started = false;
      markStopped();
      await stopped;
    },
  };
}
