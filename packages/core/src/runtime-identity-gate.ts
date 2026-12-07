import { EXIT_CONFIG, EXIT_UNAVAILABLE } from "./exit-codes.js";
import { describeError } from "./logging/errors.js";

// The decision the API and the worker take on the startup identity check (going-public stop 2; register row 34). The check itself is
// `checkRuntimeIdentity` of @saas/db, which this package may not import (ADR 0007 amendment of 2026-11-02): the caller passes it in.
// One function for both apps, so their exit codes and log lines cannot drift apart.
//
//   the check throws (the database cannot be reached, it refuses the login)  -> 69, "<service> failed to start", a class and a code only:
//                                                                               a supervisor may restart it when the database is back;
//   the check returns problems (another user, a superuser, a timeout at 0)  -> 78, a fixed message naming RUNTIME_DATABASE_URL, with the
//                                                                               problems in a field, never the URL or the user name:
//                                                                               restarting does not fix a wrong credential;
//   no problem                                                               -> undefined: go on and start.

export interface RuntimeIdentityGateOptions {
  /** The check: `() => checkRuntimeIdentity(database)`. Resolves to fixed sentences, empty when this process may start. */
  check: () => Promise<readonly string[]>;
  service: "api" | "worker";
  log: { error(fields: object, message: string): void };
}

/** The variable every refusal names. The value is never written. */
export const RUNTIME_URL_VARIABLE = "RUNTIME_DATABASE_URL";

/** Runs the check and returns the exit code to stop with, or undefined when the process may start. Never throws. */
export async function runtimeIdentityExitCode({
  check,
  service,
  log,
}: RuntimeIdentityGateOptions): Promise<number | undefined> {
  let problems: readonly string[];
  try {
    problems = await check();
  } catch (error) {
    // Fixed messages only (the lint rule of notes N29 and N162), one per service: the worker's is the line the signals check reads.
    if (service === "api") log.error(describeError(error), "api failed to start");
    else log.error(describeError(error), "worker failed to start");
    return EXIT_UNAVAILABLE;
  }
  if (problems.length === 0) return undefined;
  // The problems are fixed sentences (runtime-identity.ts in @saas/db), so they may be logged; the URL and the user name never are.
  log.error(
    { variable: RUNTIME_URL_VARIABLE, problems: [...problems] },
    "RUNTIME_DATABASE_URL names a database user that may not run this process: refusing to start",
  );
  return EXIT_CONFIG;
}
