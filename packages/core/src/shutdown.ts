import { EXIT_FAILURE, EXIT_OK } from "./exit-codes.js";

// The one graceful shutdown of the server processes (ADR 0007 amendment of 2026-11-02, note N145; it replaces the copies
// in apps/api and apps/worker, notes N31 and N32). A process hands it an ORDERED list of steps (stop accepting work,
// then close the database), and the handler it returns runs them once, in order, inside one time limit.

/** The part of a logger the shutdown needs. pino's logger and Fastify's fit it. */
export interface ShutdownLog {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface ShutdownStep {
  /** Named in the log, for example `http server` or `database`. */
  name: string;
  /** Stops one thing and finishes what is in flight. */
  run: () => Promise<void>;
}

export interface ShutdownOptions {
  /** Run one after the other, in this order. Later steps still run when an earlier one failed. */
  steps: readonly ShutdownStep[];
  /** How long ALL the steps together may take before the process exits anyway. */
  timeoutMs: number;
  log: ShutdownLog;
  /** Ends the process. Injected so that the function can be tested without ending the test process. */
  exit: (code: number) => void;
}

/**
 * Returns the handler for SIGTERM and SIGINT. The first call runs every step once, in order; it exits 0 when all of them
 * finished, and 1 when one failed or the time ran out (a step that never finishes ends the wait: the steps after it do
 * not run, the process exits). A second signal while shutting down is logged and ignored, and runs nothing again.
 */
export function createShutdown(options: ShutdownOptions): (signal: string) => Promise<void> {
  const { steps, timeoutMs, log, exit } = options;
  let shuttingDown = false;

  return async (signal: string): Promise<void> => {
    if (shuttingDown) {
      log.warn({ signal }, "shutdown already in progress, ignoring signal");
      return;
    }
    shuttingDown = true;
    log.info({ signal }, "shutting down");

    let failed = false;
    const runAll = async (): Promise<void> => {
      for (const step of steps) {
        try {
          await step.run();
          log.info({ step: step.name }, "shutdown step done");
        } catch (error) {
          failed = true;
          log.error({ step: step.name, err: error }, "shutdown step failed");
        }
      }
    };

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });

    try {
      const outcome = await Promise.race([runAll().then(() => "done" as const), timeout]);
      if (outcome === "timeout") {
        log.error({ timeoutMs }, "shutdown timed out, exiting anyway");
        exit(EXIT_FAILURE);
        return;
      }
      if (failed) {
        log.error({}, "shutdown failed");
        exit(EXIT_FAILURE);
        return;
      }
      log.info({}, "shutdown complete");
      exit(EXIT_OK);
    } finally {
      clearTimeout(timer);
    }
  };
}
