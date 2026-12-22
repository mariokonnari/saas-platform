import {
  API_DATABASE_RETRY,
  createShutdown,
  databaseErrorHandler,
  EXIT_CONFIG,
  EXIT_FAILURE,
  logStartupPhase,
  runtimeIdentityExitCode,
  startMemoryLog,
  warmUpPasswords,
} from "@saas/core";
import { checkRuntimeIdentity, createDatabase } from "@saas/db";
import { buildApp } from "./app.js";
import {
  appOriginFrom,
  EnvError,
  loadProcessEnv,
  sessionSettingsFrom,
  type ApiEnv,
} from "./env.js";
import { warmUpOrExit } from "./startup.js";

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

// The pool opens no connection until the first query; the identity check below is that first query. Its idle-connection errors
// (a restarted server) go to the logger as a class and a code, never as a connection string. The handler reads `app` when an error
// happens, which is after `app` exists: the app needs the database and the database's errors need the app's logger.
const database = createDatabase({
  connectionString: env.RUNTIME_DATABASE_URL,
  onError: (error) => databaseErrorHandler(app.log)(error),
});

const app = buildApp({
  logLevel: env.LOG_LEVEL,
  trustProxyHops: env.TRUSTED_PROXY_HOPS,
  database,
  session: sessionSettingsFrom(env),
  appOrigin: appOriginFrom(env),
  rateLimitKey: env.RATE_LIMIT_KEY_SECRET,
  signUp: env.SIGNUP_ENABLED,
  demo: env.DEMO_ENABLED,
});

const shutdown = createShutdown({
  steps: [
    { name: "http server", run: () => app.close() },
    { name: "database", run: () => database.close() },
  ],
  timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
  log: app.log,
  exit: (code) => process.exit(code),
});

// Set before the shutdown starts, so a start that the shutdown interrupts is logged as interrupted, not as failed (stop 4, N445 (11)).
let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    stopping = true;
    void shutdown(signal);
  });
}
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (error: unknown) => {
    app.log.fatal({ err: error }, event);
    process.exit(EXIT_FAILURE);
  });
}

// Each phase of the start is one line with the time since the process started (stop 4, the owner's refinement 3): the cold start's
// breakdown on Render, which has no shell. Here: Node's boot, the imports, the environment and the app are done.
logStartupPhase(app.log, "built");

// Who the API is connected as, BEFORE anything else (going-public stop 2; register row 34): unless it is saas_runtime without superuser
// and with both timeouts set, it refuses to start (78); a database it cannot reach is 69. Since this stop the API connects at start:
// before it, the pool was lazy and an API with no database still listened. A network failure is tried again within API_DATABASE_RETRY,
// sized so that the API still listens inside Render's 60 s health check rule (startup-check.ts, N445 (11)).
const refused = await runtimeIdentityExitCode({
  check: () => checkRuntimeIdentity(database),
  service: "api",
  log: app.log,
  retry: API_DATABASE_RETRY,
  stopping: () => stopping,
});
if (refused !== undefined) {
  await database.close().catch(() => undefined);
  process.exit(refused);
}
logStartupPhase(app.log, "database-identity-checked");

// The dummy password hash is made BEFORE the API listens (auth stop 3a): no login pays for it, and if it cannot be made the API
// does not start. Importing @saas/core derives nothing, so the worker never pays for this.
await warmUpOrExit({ warmUp: warmUpPasswords, log: app.log, exit: (code) => process.exit(code) });
logStartupPhase(app.log, "passwords-warmed-up");

try {
  await app.listen({ host: env.API_HOST, port: env.API_PORT });
} catch (error) {
  app.log.fatal({ err: error }, "could not start listening");
  process.exit(EXIT_FAILURE);
}
logStartupPhase(app.log, "listening");

// The process's memory in its log, now and every minute (going-public stop 4, the owner's Q3 = B, N444): Render's free instance has no
// shell, so this is how each process's size is read there. The timer is unref'd: it never keeps the process alive or delays a shutdown.
startMemoryLog({ log: app.log });
