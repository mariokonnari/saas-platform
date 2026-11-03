import {
  createLogger,
  createShutdown,
  databaseErrorHandler,
  EXIT_CONFIG,
  EXIT_FAILURE,
} from "@saas/core";
import { createDatabase } from "@saas/db";
import { EnvError, loadProcessEnv, type WorkerEnv } from "./env.js";
import { createWorker } from "./worker.js";

// The process entry point: wiring only, so it has no test of its own. Everything it calls is tested.
// In this step the worker starts its logger and its database; the job runtime (sub-step 5) is not here yet.

function loadEnvOrExit(): WorkerEnv {
  try {
    return loadProcessEnv();
  } catch (error) {
    if (error instanceof EnvError) {
      // The logger is configured from the environment, so it does not exist yet. The message names
      // variables and rules, never values.
      console.error(error.message);
      process.exit(EXIT_CONFIG);
    }
    throw error;
  }
}

const env = loadEnvOrExit();
const log = createLogger({ service: "worker", level: env.LOG_LEVEL });
const worker = createWorker({ log });

// The pool opens no connection until the first query. Its idle-connection errors go to the logger as a class and a
// code, never as a connection string.
const database = createDatabase({
  connectionString: env.RUNTIME_DATABASE_URL,
  onError: databaseErrorHandler(log),
});

const shutdown = createShutdown({
  steps: [
    { name: "worker", run: () => worker.stop() },
    { name: "database", run: () => database.close() },
  ],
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
