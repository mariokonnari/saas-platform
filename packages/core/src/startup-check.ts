import { MailerError } from "./mail/message.js";

// The startup checks' retry, causes and phase lines (going-public stop 4, brief N445 (11); the owner's fixes 1 A and 2 A of 2026-12-11).
//
// WHY. The first deploy's worker failed its first database connection at pg's 10 s connect deadline (a plain `Error`, no code), on a
// fresh instance whose start was slow for a reason not yet known; the restart on the same instance was ready in 26 s. A cold start must
// survive one slow first connection, and the next failure must say which check failed and why.
//
// WHAT IS RETRIED. A thrown check whose cause is a network failure: `timeout`, `refused`, `reset` (ECONNRESET), `dns` (ENOTFOUND,
// EAI_AGAIN). Never an HTTP answer of the mail provider (`http`: 401, 400, ...), never TLS, an authentication refusal or a cause not
// known, and never a 78: a check that RETURNS problems (another user, a superuser, a key that can do more than send) is a refusal that a
// new attempt cannot change, and the gates do not retry it.
//
// THE BUDGETS, sized against Render's health checks (the owner's refinement 1). Render's docs give no startup grace: "If an instance
// fails consecutive health checks for 60 seconds, Render automatically restarts the instance." (health-checks, "Handling failures",
// "Running service", verified verbatim 2026-12-11); whether that applies before a new or a woken instance first passes is not documented, so it is assumed to count
// from the container's first second, with 10 s kept for the probe's interval ("every few seconds") and its 5 s timeout: the API must
// listen within 50 s. Only the API is health-checked (`/api/health`); the worker is not, so its retries cannot cause a restart.
//   API:    first connection reached at about 22 s on the first deploy (the worker's, 31.9 s minus the 10 s deadline), the rest of the
//           start (warm-up and listen) about 3 s: 22 + B + 3 <= 50, so B <= 25 s. Two attempts of at most 10 s (pg's connect deadline)
//           with 2 s between them: 10 + 2 + 10 = 22 s <= 25 s. Worst case: the API listens at about 47 s, 13 s inside 60 s.
//   Worker: not health-checked; 60 s and four attempts: 10 + 1 + 10 + 2 + 10 + 4 + 10 = 47 s <= 60 s.
//   Mail:   the worker's key check, the same 60 s and four attempts of at most 10 s (the check's own deadline at start; sending keeps
//           30 s): 47 s.
// An attempt starts only if it can end (its deadline) inside the budget, and never past the policy's attempt count.

export type StartupCheck = "database-identity" | "mail-key";

/** A failure's cause, from a closed list: derived from the error's code, class or pg's fixed text, never logged from its message. */
export type StartupCause =
  "timeout" | "refused" | "reset" | "dns" | "closed" | "tls" | "auth" | "http" | "unknown";

/** The causes a new attempt may cure: the network, never an answer. */
export const RETRYABLE_CAUSES: ReadonlySet<StartupCause> = new Set<StartupCause>([
  "timeout",
  "refused",
  "reset",
  "dns",
]);

const TIMEOUT_CODES = new Set(["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"]);
const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN"]);
const AUTH_CODES = new Set(["28P01", "28000"]);
const TLS_CODE = /^(ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_)/;
// pg's own texts for its connect deadline (Pool, then Client), and for a server that closed the connection. Matched, never logged.
const PG_CONNECT_TIMEOUT =
  /^(timeout exceeded when trying to connect|Connection terminated due to connection timeout)$/;
const PG_TERMINATED = /^Connection terminated unexpectedly$/;

function causeOfCode(code: string): StartupCause {
  if (TIMEOUT_CODES.has(code)) return "timeout";
  if (code === "ECONNREFUSED") return "refused";
  if (code === "ECONNRESET") return "reset";
  if (DNS_CODES.has(code)) return "dns";
  if (AUTH_CODES.has(code)) return "auth";
  if (TLS_CODE.test(code)) return "tls";
  return "unknown";
}

/** The cause of a startup check's failure. */
export function startupCause(error: unknown): StartupCause {
  if (error instanceof MailerError) {
    return error.responseCode !== undefined ? "http" : causeOfCode(error.code);
  }
  if (typeof error !== "object" || error === null) return "unknown";
  const fields = error as { code?: unknown; name?: unknown; message?: unknown };
  if (typeof fields.code === "string") {
    const cause = causeOfCode(fields.code);
    if (cause !== "unknown") return cause;
  }
  if (fields.name === "TimeoutError") return "timeout";
  const message = typeof fields.message === "string" ? fields.message : "";
  if (PG_CONNECT_TIMEOUT.test(message)) return "timeout";
  if (PG_TERMINATED.test(message)) return "closed";
  return "unknown";
}

export interface StartupRetryPolicy {
  /** Attempts at most, the first included. */
  maxAttempts: number;
  /** The longest one attempt can take: its own deadline (pg's connect timeout, or the key check's timeoutMs). */
  attemptDeadlineMs: number;
  /** No attempt starts unless its deadline ends within this many ms of the first attempt's start. */
  budgetMs: number;
  /** The waits between attempts; the last one repeats. */
  backoffMs: readonly number[];
}

/** The API: health-checked by Render, so it must listen within 50 s (see THE BUDGETS above). */
export const API_DATABASE_RETRY: StartupRetryPolicy = {
  maxAttempts: 2,
  attemptDeadlineMs: 10_000,
  budgetMs: 25_000,
  backoffMs: [2_000],
};

/** The worker's database check: not health-checked. */
export const WORKER_DATABASE_RETRY: StartupRetryPolicy = {
  maxAttempts: 4,
  attemptDeadlineMs: 10_000,
  budgetMs: 60_000,
  backoffMs: [1_000, 2_000, 4_000],
};

/** The worker's mail key check, whose own deadline at start is MAIL_KEY_CHECK_TIMEOUT_MS. */
export const MAIL_KEY_CHECK_TIMEOUT_MS = 10_000;
export const MAIL_KEY_RETRY: StartupRetryPolicy = {
  maxAttempts: 4,
  attemptDeadlineMs: MAIL_KEY_CHECK_TIMEOUT_MS,
  budgetMs: 60_000,
  backoffMs: [1_000, 2_000, 4_000],
};

/** The longest a policy can take before it gives up: every attempt at its deadline, every wait. */
export function worstCaseMs(policy: StartupRetryPolicy): number {
  let total = 0;
  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
    const wait =
      attempt === 1
        ? 0
        : (policy.backoffMs[Math.min(attempt - 2, policy.backoffMs.length - 1)] ?? 0);
    if (total + wait + policy.attemptDeadlineMs > policy.budgetMs) break;
    total += wait + policy.attemptDeadlineMs;
  }
  return total;
}

export interface StartupClock {
  /** Milliseconds, monotonic. */
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realStartupClock: StartupClock = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export type StartupAttempts<T> =
  | { ok: true; value: T; attempts: number; elapsedMs: number }
  | { ok: false; error: unknown; cause: StartupCause; attempts: number; elapsedMs: number };

/**
 * Runs `attempt` until it resolves, or until a failure that is not retryable, the policy's attempt count or budget, or a shutdown
 * (`stopping`) ends it. Each failure that is tried again logs one warn line with the check, the cause, the attempt and the time; the
 * final failure is the caller's to log. Never throws.
 */
export async function attemptStartupCheck<T>({
  check,
  attempt,
  policy,
  log,
  clock = realStartupClock,
  stopping = () => false,
}: {
  check: StartupCheck;
  attempt: () => Promise<T>;
  policy: StartupRetryPolicy;
  log: { warn(fields: object, message: string): void };
  clock?: StartupClock;
  stopping?: () => boolean;
}): Promise<StartupAttempts<T>> {
  const started = clock.now();
  const elapsed = () => Math.round(clock.now() - started);
  for (let attempts = 1; ; attempts++) {
    try {
      const value = await attempt();
      return { ok: true, value, attempts, elapsedMs: elapsed() };
    } catch (error) {
      const cause = startupCause(error);
      const wait = policy.backoffMs[Math.min(attempts - 1, policy.backoffMs.length - 1)] ?? 0;
      const fits =
        attempts < policy.maxAttempts &&
        clock.now() - started + wait + policy.attemptDeadlineMs <= policy.budgetMs;
      if (!RETRYABLE_CAUSES.has(cause) || !fits || stopping()) {
        return { ok: false, error, cause, attempts, elapsedMs: elapsed() };
      }
      log.warn(
        { check, cause, attempt: attempts, elapsedMs: elapsed(), retryInMs: wait },
        "startup check failed, trying again",
      );
      await clock.sleep(wait);
      if (stopping()) return { ok: false, error, cause, attempts, elapsedMs: elapsed() };
    }
  }
}

/** The phases of a start, each logged once with the time since the process started (the owner's refinement 3). */
export type StartupPhase =
  | "built"
  | "database-identity-checked"
  | "mail-key-checked"
  | "passwords-warmed-up"
  | "listening"
  | "started";

/** One info line: `{ phase, elapsedMs }`, "startup phase". `elapsedMs` counts from the process's start (Node's own boot included). */
export function logStartupPhase(
  log: { info(fields: object, message: string): void },
  phase: StartupPhase,
  uptimeSeconds: () => number = () => process.uptime(),
): void {
  log.info({ phase, elapsedMs: Math.round(uptimeSeconds() * 1000) }, "startup phase");
}
