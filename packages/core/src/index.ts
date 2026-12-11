// The server-side infrastructure shared by the API and the worker (ADR 0007 amendment of 2026-11-02): logging, graceful
// shutdown, mail and password hashing (auth step, stop 2). NO domain logic, and nothing from packages/db or the apps (an import scan and a lint tag hold
// it). Web code never imports this package.
export { EXIT_CONFIG, EXIT_FAILURE, EXIT_OK, EXIT_UNAVAILABLE } from "./exit-codes.js";
export { databaseErrorHandler, describeError, type ErrorSummary } from "./logging/errors.js";
export {
  createLogger,
  createLoggerOptions,
  withCorrelation,
  type CreateLoggerSettings,
  type LogLevel,
  type Logger,
  type LoggerSettings,
} from "./logging/logger.js";
export {
  REDACT_PATHS,
  REDACTED,
  isSensitiveKey,
  redactSensitive,
  withoutQuery,
} from "./logging/redact.js";
export {
  createShutdown,
  type ShutdownLog,
  type ShutdownOptions,
  type ShutdownStep,
} from "./shutdown.js";

export {
  RUNTIME_URL_VARIABLE,
  runtimeIdentityExitCode,
  type RuntimeIdentityGateOptions,
} from "./runtime-identity-gate.js";

export { MAIL_KEY_VARIABLE, mailKeyExitCode, type MailKeyGateOptions } from "./mail-key-gate.js";

export {
  API_DATABASE_RETRY,
  attemptStartupCheck,
  logStartupPhase,
  MAIL_KEY_CHECK_TIMEOUT_MS,
  MAIL_KEY_RETRY,
  realStartupClock,
  RETRYABLE_CAUSES,
  startupCause,
  WORKER_DATABASE_RETRY,
  worstCaseMs,
  type StartupAttempts,
  type StartupCause,
  type StartupCheck,
  type StartupClock,
  type StartupPhase,
  type StartupRetryPolicy,
} from "./startup-check.js";

export {
  MEMORY_LOG_INTERVAL_MS,
  MEMORY_LOG_MESSAGE,
  startMemoryLog,
  type MemoryLog,
  type MemoryLogOptions,
} from "./memory-log.js";

export { hmacSha256, sha256 } from "./digest.js";
export { emailTokenDigest, isWellFormedEmailToken, newEmailToken } from "./email-token.js";
export * from "./mail/index.js";
export * from "./password/index.js";
