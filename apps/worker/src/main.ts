import {
  checkHttpMailKey,
  createHttpMailer,
  createLogger,
  createMemoryMailer,
  createSmtpMailer,
  createShutdown,
  databaseErrorHandler,
  describeError,
  EXIT_CONFIG,
  EXIT_FAILURE,
  EXIT_UNAVAILABLE,
  logStartupPhase,
  MAIL_KEY_CHECK_TIMEOUT_MS,
  MAIL_KEY_RETRY,
  mailKeyExitCode,
  runtimeIdentityExitCode,
  startMemoryLog,
  startupCause,
  WORKER_DATABASE_RETRY,
  type Mailer,
} from "@saas/core";
import { checkRuntimeIdentity, createDatabase, createJobWorker, jobWorkerPoolSize } from "@saas/db";
import { EnvError, loadProcessEnv, type WorkerEnv } from "./env.js";
import { createHandlers } from "./handlers.js";

// The process entry point: wiring only, so it has no test of its own. Everything it calls is tested.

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

function createMailer(settings: WorkerEnv): Mailer {
  if (settings.MAIL_TRANSPORT === "memory") return createMemoryMailer({ from: settings.MAIL_FROM });
  // The schema guarantees the key for the http transport, and an https URL in production.
  if (settings.MAIL_TRANSPORT === "http") {
    return createHttpMailer({
      apiKey: settings.MAIL_API_KEY ?? "",
      baseUrl: settings.MAIL_API_URL,
      from: settings.MAIL_FROM,
    });
  }
  // The schema guarantees the host and the port for the smtp transport, and the user and the password together.
  return createSmtpMailer({
    host: settings.SMTP_HOST ?? "",
    port: settings.SMTP_PORT ?? 0,
    security: settings.SMTP_SECURE,
    from: settings.MAIL_FROM,
    ...(settings.SMTP_USER === undefined || settings.SMTP_PASSWORD === undefined
      ? {}
      : { auth: { user: settings.SMTP_USER, password: settings.SMTP_PASSWORD } }),
  });
}

/** Handlers get this share of the shutdown limit to finish; the rest is left for closing the database. */
const HANDLER_SHARE_OF_SHUTDOWN = 0.6;

const env = loadEnvOrExit();
const log = createLogger({ service: "worker", level: env.LOG_LEVEL });

// The pool opens no connection until the first query. Its idle-connection errors go to the logger as a class and a
// code, never as a connection string.
const onError = databaseErrorHandler(log);
// Its size is the worker's rule (total concurrency plus headroom): each running handler can hold a connection.
const database = createDatabase({
  connectionString: env.RUNTIME_DATABASE_URL,
  max: jobWorkerPoolSize(),
  onError,
});

const jobWorker = createJobWorker({
  connectionString: env.RUNTIME_DATABASE_URL,
  database,
  handlers: createHandlers({
    log,
    mailer: createMailer(env),
    baseUrl: env.APP_BASE_URL,
    production: env.NODE_ENV === "production",
    messageIdDomain: env.MAIL_FROM.slice(env.MAIL_FROM.lastIndexOf("@") + 1),
  }),
  // Every worker runs the cron scheduler (ADR 0013 D5, note N229). pg-boss lets one instance per interval win a claim in the database
  // and files each occurrence once, so two schedulers still make one firing per slot (N172); a worker that is down is covered by the
  // others. The API never schedules (its sender is started with schedule false, N152).
  schedule: true,
  log,
  onError,
});

// The worker stops first (running handlers finish or are aborted), then the database closes: a handler that is still
// running needs it. The worker's share of the limit is smaller than the whole, so the database step still runs.
const shutdown = createShutdown({
  steps: [
    {
      name: "worker",
      run: () =>
        jobWorker.stop({
          timeoutMs: Math.floor(env.SHUTDOWN_TIMEOUT_MS * HANDLER_SHARE_OF_SHUTDOWN),
        }),
    },
    { name: "database", run: () => database.close() },
  ],
  timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
  log,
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
    log.fatal({ err: error }, event);
    process.exit(EXIT_FAILURE);
  });
}

// Each phase of the start is one line with the time since the process started (stop 4, the owner's refinement 3): the cold start's
// breakdown on Render, which has no shell. Here: Node's boot, the imports, the environment and the wiring are done.
logStartupPhase(log, "built");

// Who the worker is connected as, BEFORE it takes a job (going-public stop 2; register row 34): unless it is saas_runtime without superuser
// and with both timeouts set, it refuses to start (78). A network failure is tried again within WORKER_DATABASE_RETRY (the worker is not
// health-checked, so its budget is not bound by Render's 60 s rule; startup-check.ts, N445 (11)); then 69, "worker failed to start".
const refused = await runtimeIdentityExitCode({
  check: () => checkRuntimeIdentity(database),
  service: "worker",
  log,
  retry: WORKER_DATABASE_RETRY,
  stopping: () => stopping,
});
if (refused !== undefined) {
  await database.close().catch(() => undefined);
  process.exit(refused);
}
logStartupPhase(log, "database-identity-checked");

// The mail key, BEFORE the worker takes a job (going-public stop 7; N424 F5): a key the provider refuses, or a provider that cannot be
// reached, is 69 ("worker failed to start"); a key that can do more than send is 78. It sends nothing. The SMTP and memory transports
// have no check: production accepts neither (the owner's Q1 = A). A network failure (never an HTTP answer) is tried again within
// MAIL_KEY_RETRY, each attempt with its own deadline of MAIL_KEY_CHECK_TIMEOUT_MS (sending keeps the mailer's 30 s).
if (env.MAIL_TRANSPORT === "http") {
  const mailRefused = await mailKeyExitCode({
    check: () =>
      checkHttpMailKey({
        apiKey: env.MAIL_API_KEY ?? "",
        baseUrl: env.MAIL_API_URL,
        timeoutMs: MAIL_KEY_CHECK_TIMEOUT_MS,
      }),
    log,
    retry: MAIL_KEY_RETRY,
    stopping: () => stopping,
  });
  if (mailRefused !== undefined) {
    await database.close().catch(() => undefined);
    process.exit(mailRefused);
  }
  logStartupPhase(log, "mail-key-checked");
}

const jobWorkerStarting = performance.now();
try {
  await jobWorker.start();
  log.info({}, "worker started");
  logStartupPhase(log, "started");
} catch (error) {
  // A worker that cannot start (the database is unreachable, the job schema is missing or older than this version of
  // pg-boss) has a dependency problem, not an invalid configuration: exit with the "unavailable" code (69), so that a
  // supervisor may restart it once the dependency is back (78 means "do not restart"). Only the class and the code are
  // logged, never the error, which can quote the connection string.
  log.error(
    {
      ...describeError(error),
      check: "job-worker",
      cause: startupCause(error),
      elapsedMs: Math.round(performance.now() - jobWorkerStarting),
    },
    "worker failed to start",
  );
  await database.close().catch(() => undefined);
  process.exit(EXIT_UNAVAILABLE);
}

// The process's memory in its log, now and every minute (going-public stop 4, the owner's Q3 = B, N444): Render's free instance has no
// shell, so this is how each process's size is read there. The timer is unref'd: it never keeps the process alive or delays a shutdown.
startMemoryLog({ log });
