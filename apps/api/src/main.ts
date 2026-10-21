import { buildApp } from "./app.js";
import { EnvError, loadProcessEnv, type ApiEnv } from "./env.js";
import { EXIT_CONFIG, EXIT_FAILURE } from "./exit-codes.js";
import { createShutdown } from "./shutdown.js";

// The process entry point: wiring only, so it has no test of its own. Everything it calls is tested.

function loadEnvOrExit(): ApiEnv {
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
const app = buildApp({ logLevel: env.LOG_LEVEL });

const shutdown = createShutdown({
  close: () => app.close(),
  timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
  log: app.log,
  exit: (code) => process.exit(code),
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => void shutdown(signal));
}
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (error: unknown) => {
    app.log.fatal({ err: error }, event);
    process.exit(EXIT_FAILURE);
  });
}

try {
  await app.listen({ host: env.API_HOST, port: env.API_PORT });
} catch (error) {
  app.log.fatal({ err: error }, "could not start listening");
  process.exit(EXIT_FAILURE);
}
