import { EXIT_CONFIG, EXIT_OK, EXIT_UNAVAILABLE } from "./exit-codes.js";
import { describeError } from "./logging/errors.js";
import {
  attemptStartupCheck,
  type StartupClock,
  type StartupRetryPolicy,
} from "./startup-check.js";

// The decision the API and the worker take on the startup identity check (going-public stop 2; register row 34). The check itself is
// `checkRuntimeIdentity` of @saas/db, which this package may not import (ADR 0007 amendment of 2026-11-02): the caller passes it in.
// One function for both apps, so their exit codes and log lines cannot drift apart.
//
//   the check throws (the database cannot be reached, it refuses the login)  -> tried again on a network cause within the service's
//                                                                               policy (startup-check.ts, stop 4, N445 (11)); then 69,
//                                                                               "<service> failed to start", with the class, the code,
//                                                                               the check, the cause, the attempts and the time:
//                                                                               a supervisor may restart it when the database is back;
//   the check returns problems (another user, a superuser, a timeout at 0)  -> 78 at once, never retried, a fixed message naming
//                                                                               RUNTIME_DATABASE_URL, with the problems in a field,
//                                                                               never the URL or the user name: restarting does not fix
//                                                                               a wrong credential;
//   a shutdown began while the check was failing                            -> 0, "start interrupted by shutdown": the process is being
//                                                                               stopped, it did not fail (the first deploy's API logged
//                                                                               "api failed to start" when SIGTERM closed its pool);
//   no problem                                                               -> undefined: go on and start.

export interface RuntimeIdentityGateOptions {
  /** The check: `() => checkRuntimeIdentity(database)`. Resolves to fixed sentences, empty when this process may start. */
  check: () => Promise<readonly string[]>;
  service: "api" | "worker";
  log: {
    error(fields: object, message: string): void;
    warn(fields: object, message: string): void;
    info(fields: object, message: string): void;
  };
  /** API_DATABASE_RETRY or WORKER_DATABASE_RETRY. */
  retry: StartupRetryPolicy;
  /** True once a shutdown signal arrived. */
  stopping?: () => boolean;
  clock?: StartupClock;
}

/** The variable every refusal names. The value is never written. */
export const RUNTIME_URL_VARIABLE = "RUNTIME_DATABASE_URL";

/** Runs the check and returns the exit code to stop with, or undefined when the process may start. Never throws. */
export async function runtimeIdentityExitCode({
  check,
  service,
  log,
  retry,
  stopping = () => false,
  clock,
}: RuntimeIdentityGateOptions): Promise<number | undefined> {
  const result = await attemptStartupCheck({
    check: "database-identity",
    attempt: check,
    policy: retry,
    log,
    stopping,
    ...(clock === undefined ? {} : { clock }),
  });
  if (!result.ok) {
    if (stopping()) {
      log.info({ check: "database-identity" }, "start interrupted by shutdown");
      return EXIT_OK;
    }
    const fields = {
      ...describeError(result.error),
      check: "database-identity",
      cause: result.cause,
      attempts: result.attempts,
      elapsedMs: result.elapsedMs,
    };
    // Fixed messages only (the lint rule of notes N29 and N162), one per service: the worker's is the line the signals check reads.
    if (service === "api") log.error(fields, "api failed to start");
    else log.error(fields, "worker failed to start");
    return EXIT_UNAVAILABLE;
  }
  const problems = result.value;
  if (problems.length === 0) return undefined;
  // The problems are fixed sentences (runtime-identity.ts in @saas/db), so they may be logged; the URL and the user name never are.
  log.error(
    { variable: RUNTIME_URL_VARIABLE, problems: [...problems] },
    "RUNTIME_DATABASE_URL names a database user that may not run this process: refusing to start",
  );
  return EXIT_CONFIG;
}
