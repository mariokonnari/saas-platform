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

/** The compiled processes that get a real signal, and what in their output means "up". */
export const SIGNAL_CASES = [
  { name: "api", entry: "apps/api/dist/src/main.js", ready: "Server listening" },
  { name: "worker", entry: "apps/worker/dist/src/main.js", ready: "worker started" },
] as const;

/** The signals sent to each of them, one run per signal. */
export const SIGNALS_SENT = ["SIGTERM", "SIGINT"] as const;

/**
 * Every case the check must run, by label: a real signal to each process, the startup failure of each (since going-public stop 2 the
 * API connects at start too, for its identity check) and an invalid configuration for each. `main.ts` records the label of every case it ran and fails when one of these is
 * missing, so a case that is dropped from the loop is a red check and not a shorter green one (sub-step 5c).
 */
export function expectedCaseLabels(): string[] {
  return [
    ...SIGNALS_SENT.flatMap((signal) => SIGNAL_CASES.map((c) => `${c.name} ${signal}`)),
    ...SIGNAL_CASES.map((c) => `${c.name} startup failure`),
    ...SIGNAL_CASES.map((c) => `${c.name} invalid configuration`),
  ];
}

/** The expected labels that were not run. */
export function missingCases(ran: readonly string[]): string[] {
  return expectedCaseLabels().filter((label) => !ran.includes(label));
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
export function judgeSignalRun(
  outcome: Outcome,
  sent: string,
  secrets: readonly string[] = [],
): string[] {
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
  // No output of a running process may hold a credential, whatever the run did (the worker's database password).
  if (secrets.some((secret) => secret !== "" && outcome.output.includes(secret)))
    problems.push("printed a credential");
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
 * the process fails to start, logs "<service> failed to start", exits with 69 and never prints the connection string's
 * password. The SIGTERM and SIGINT paths need a reachable, migrated database and run against the CI service (the worker since
 * sub-step 5c; the API since going-public stop 2, whose identity check is its first query, before it listens).
 */
export function judgeStartupFailureRun(
  outcome: Outcome,
  secretValue: string,
  service: "api" | "worker" = "worker",
): string[] {
  const problems: string[] = [];
  if (outcome.timedOut !== undefined) problems.push("did not exit in time");
  else if (outcome.signal !== null) problems.push(`was ended by ${outcome.signal}`);
  else if (outcome.code !== EXIT_UNAVAILABLE)
    problems.push(`exited with code ${outcome.code}, expected ${EXIT_UNAVAILABLE}`);
  if (!outcome.output.includes(`"${service} failed to start"`))
    problems.push(`did not log "${service} failed to start"`);
  if (outcome.output.includes(secretValue))
    problems.push("printed the connection string's password");
  return problems;
}
