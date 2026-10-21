import { EnvError, loadProcessEnv, type WorkerEnv } from "./env.js";
import { EXIT_CONFIG, EXIT_FAILURE } from "./exit-codes.js";
import { createLogger } from "./log.js";
import { createShutdown } from "./shutdown.js";
import { createWorker } from "./worker.js";

// The process entry point: wiring only, so it has no test of its own. Everything it calls is tested.

function loadEnvOrExit(): WorkerEnv {
  try {
    return loadProcessEnv();
  } catch (error) {
    if (error instanceof EnvError) {
      // The message names variables and rules, never values.
      console.error(error.message);
      process.exit(EXIT_CONFIG);
    }
    throw error;
  }
}

const env = loadEnvOrExit();
const log = createLogger({ level: env.LOG_LEVEL });
const worker = createWorker({ log });

const shutdown = createShutdown({
  close: () => worker.stop(),
  timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
  log,
  exit: (code) => process.exit(code),
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => void shutdown(signal));
}
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (error: unknown) => {
    log.fatal({ err: error }, event);
    process.exit(EXIT_FAILURE);
  });
}

worker.start();
