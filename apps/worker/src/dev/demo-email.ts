import {
  createLogger,
  databaseErrorHandler,
  EXIT_CONFIG,
  EXIT_FAILURE,
  EXIT_UNAVAILABLE,
} from "@saas/core";
import { createDatabase, withUnscoped } from "@saas/db";
import { databaseUrlSchema } from "@saas/shared";
import {
  DEMO_USER_NAME,
  EXIT_USAGE,
  isProduction,
  parseAddress,
  PRODUCTION_REFUSAL,
} from "./demo-checks.js";

// DEVELOPMENT ONLY (decision D9, note N150). `pnpm --filter @saas/worker demo:email <address>` makes one user and queues one
// `email.send` job for it, in ONE transaction, so that you can watch the worker send the message to Mailpit. Nothing starts
// this file except the `demo:email` script: `main.ts` does not import it and the worker has no production start script that names it
// (a test scans both). It is still compiled into `dist/` with everything else, so the first line of work is the refusal below.
//
// It uses the RUNTIME role only (RUNTIME_DATABASE_URL), the role of the worker and the API. It reads no mail setting, so it cannot
// print one. It prints the job id and the correlation id: the two values to look for in the worker's log.

// 1. The refusal comes FIRST: before the command line is read, before any environment variable is validated, before the
//    database module opens anything.
if (isProduction(process.env["NODE_ENV"])) {
  process.stderr.write(`${PRODUCTION_REFUSAL}\n`);
  process.exit(EXIT_CONFIG);
}

const parsed = parseAddress(process.argv.slice(2));
if (!parsed.ok) {
  process.stderr.write(`${parsed.message}\n`);
  process.exit(EXIT_USAGE);
}

const url = databaseUrlSchema.safeParse(process.env["RUNTIME_DATABASE_URL"]);
if (!url.success) {
  // The variable is named, its value is not.
  process.stderr.write("RUNTIME_DATABASE_URL: must be set to a postgres:// or postgresql:// URL\n");
  process.exit(EXIT_CONFIG);
}

const log = createLogger({ service: "demo-email", level: "warn" });
const database = createDatabase({
  connectionString: url.data,
  max: 2,
  onError: databaseErrorHandler(log),
});

let exitCode = 0;
try {
  const queued = await withUnscoped(database, async (scope) => {
    const user = await scope.users.ensureByEmail({
      email: parsed.address,
      name: DEMO_USER_NAME,
    });
    // The payload holds ids and a template name, never the address (ADR 0005 rule 3).
    return scope.jobs.enqueue("email.send", { userId: user.id, template: "test-email" });
  });
  if (queued.status === "queued") {
    process.stdout.write(
      `queued\njob id:         ${queued.jobId}\ncorrelation id: ${queued.correlationId}\n`,
    );
  } else {
    process.stderr.write("not queued: the job was deduplicated\n");
    exitCode = EXIT_FAILURE;
  }
} catch (error) {
  // Only the class and the code, never the error: a connection error can quote the connection string.
  log.error(
    { errorClass: error instanceof Error ? error.name : typeof error },
    "demo:email failed",
  );
  process.stderr.write(
    "demo:email failed. Is the database up and migrated (ops bootstrap, then ops migrate)?\n",
  );
  exitCode = EXIT_UNAVAILABLE;
} finally {
  await database.close().catch(() => undefined);
}
process.exit(exitCode);
