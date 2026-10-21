import { EXIT_FAILURE, EXIT_OK } from "./exit-codes.js";

/** The part of a logger the shutdown needs. Fastify's logger fits it. */
export interface ShutdownLog {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface ShutdownOptions {
  /** Stops accepting work and finishes what is in flight, for example `app.close()`. */
  close: () => Promise<void>;
  /** How long `close` may take before the process exits anyway. */
  timeoutMs: number;
  log: ShutdownLog;
  /** Ends the process. Injected so the function can be tested without ending the test process. */
  exit: (code: number) => void;
}

/**
 * Returns the handler for SIGTERM and SIGINT. It closes the server once, bounded by a timeout, and
 * exits 0 on a clean close and 1 on a failed close or a timeout. A second signal while shutting
 * down is logged and ignored.
 */
export function createShutdown(options: ShutdownOptions): (signal: string) => Promise<void> {
  const { close, timeoutMs, log, exit } = options;
  let shuttingDown = false;

  return async (signal: string): Promise<void> => {
    if (shuttingDown) {
      log.warn({ signal }, "shutdown already in progress, ignoring signal");
      return;
    }
    shuttingDown = true;
    log.info({ signal }, "shutting down");

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });

    try {
      const outcome = await Promise.race([close().then(() => "closed" as const), timeout]);
      if (outcome === "timeout") {
        log.error({ timeoutMs }, "shutdown timed out, exiting anyway");
        exit(EXIT_FAILURE);
        return;
      }
      log.info({}, "shutdown complete");
      exit(EXIT_OK);
    } catch (error) {
      log.error({ err: error }, "shutdown failed");
      exit(EXIT_FAILURE);
    } finally {
      clearTimeout(timer);
    }
  };
}
