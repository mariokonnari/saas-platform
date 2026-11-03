/** Every check passed. */
export const EXIT_OK = 0;
/** A check failed. */
export const EXIT_FAILED = 1;
/** The check cannot run here: it needs Linux. */
export const EXIT_NEEDS_LINUX = 2;

/**
 * The exit code the apps use for an invalid configuration. It is repeated here on purpose and not
 * imported: nothing may import an app (boundary rule), and this check is what notices if an app's
 * code drifts from it.
 */
export const EXIT_CONFIG = 78;
/** The exit code for a dependency that is not available at startup (sysexits EX_UNAVAILABLE); repeated on purpose, like 78. */
export const EXIT_UNAVAILABLE = 69;

/**
 * Returns why the signals check cannot run on this platform, or undefined on Linux. The check is
 * not skipped elsewhere: it fails, so it can never look like a pass.
 */
export function platformProblem(platform: NodeJS.Platform): string | undefined {
  if (platform === "linux") return undefined;
  return [
    `The signals check needs Linux, and this platform is "${platform}".`,
    "It is defined and run on the Linux CI runner. On Windows, Node ends a process on SIGTERM without",
    "running its signal handlers, so the real shutdown path cannot be shown there, and other platforms",
    "are not exercised. Run it in CI or in a Linux container (see docs/local-development.md).",
  ].join("\n");
}

/** What happened to one child process. */
export interface Outcome {
  /** Exit code, or null if a signal ended the process. */
  code: number | null;
  /** The signal that ended the process, or null if it exited by itself. */
  signal: NodeJS.Signals | null;
  /** Everything the process wrote to standard output and standard error. */
  output: string;
  /** Which wait ran out of time, if one did. */
  timedOut?: "ready" | "exit";
}

/**
 * The problems with a run in which a real signal was sent to a running process. An empty list means
 * the process exited by itself, with code 0, after logging that it shut down through its handler.
 */
export function judgeSignalRun(outcome: Outcome, sent: string): string[] {
  const problems: string[] = [];
  if (outcome.timedOut === "ready") problems.push("did not become ready in time");
  if (outcome.timedOut === "exit") problems.push(`did not exit in time after ${sent}`);
  if (outcome.signal !== null) {
    problems.push(`was ended by ${outcome.signal} instead of exiting through its signal handler`);
  } else if (outcome.code !== null && outcome.code !== EXIT_OK) {
    problems.push(`exited with code ${outcome.code}, expected 0`);
  }
  if (outcome.timedOut === undefined) {
    if (!outcome.output.includes('"shutting down"')) problems.push('did not log "shutting down"');
    if (!outcome.output.includes('"shutdown complete"'))
      problems.push('did not log "shutdown complete"');
  }
  return problems;
}

/**
 * The problems with a run started with an invalid configuration. The process must exit with code 78
 * and name the variable, and must never print the invalid value (it can be a password).
 */
export function judgeConfigRun(outcome: Outcome, variable: string, secretValue: string): string[] {
  const problems: string[] = [];
  if (outcome.timedOut !== undefined) problems.push("did not exit in time");
  else if (outcome.signal !== null) problems.push(`was ended by ${outcome.signal}`);
  else if (outcome.code !== EXIT_CONFIG)
    problems.push(`exited with code ${outcome.code}, expected ${EXIT_CONFIG}`);
  if (!outcome.output.includes(variable)) problems.push(`did not name ${variable}`);
  if (outcome.output.includes(secretValue)) problems.push("printed the invalid value");
  return problems;
}

/**
 * The problems with a run whose configuration is valid but whose database cannot be reached (jobs-and-email sub-step 5a):
 * the worker's job runtime fails to start, logs that it did, exits with 69 and never prints the connection string's
 * password. The SIGTERM and SIGINT paths of the worker need a reachable database and are not part of this check (note N166).
 */
export function judgeStartupFailureRun(outcome: Outcome, secretValue: string): string[] {
  const problems: string[] = [];
  if (outcome.timedOut !== undefined) problems.push("did not exit in time");
  else if (outcome.signal !== null) problems.push(`was ended by ${outcome.signal}`);
  else if (outcome.code !== EXIT_UNAVAILABLE)
    problems.push(`exited with code ${outcome.code}, expected ${EXIT_UNAVAILABLE}`);
  if (!outcome.output.includes('"worker failed to start"'))
    problems.push('did not log "worker failed to start"');
  if (outcome.output.includes(secretValue))
    problems.push("printed the connection string's password");
  return problems;
}
