import { hostname } from "node:os";
import pino from "pino";
import { REDACT_PATHS, REDACTED, redactSensitive } from "./redact.js";

// The one logger of the server processes (ADR 0007 amendment of 2026-11-02, note N145): pino, with the redaction of
// ./redact.ts, the name of the service on every line and a helper that gives a job or a request its correlation id.
// The API hands `createLoggerOptions` to Fastify (which builds its own pino from options); the worker builds a logger
// with `createLogger`. Both get the same redaction, because both come from this one function.

/** pino's level names. `silent` turns logging off (tests). Written here so this package needs nothing from `packages/shared`. */
export type LogLevel = "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";

export type Logger = pino.Logger;

export interface LoggerSettings {
  /** The name of the process, on every line: `api`, `worker`, later `ops`. */
  service: string;
  level: LogLevel;
  /** Extra pino serializers (the API adds one for Fastify's request). The error serializer is always on. */
  serializers?: Record<string, pino.SerializerFn>;
}

/**
 * The fields pino writes itself. A caller's field of the same name would put a SECOND key of that name on the line
 * (`"level":30,…,"level":99`), and a JSON parser keeps the last one: a log injection. They are dropped instead
 * (the old worker logger guaranteed the same, note N32).
 */
const RESERVED = new Set(["level", "time", "msg", "service", "pid", "hostname"]);

function safeFields(fields: Record<string, unknown>): Record<string, unknown> {
  const redacted = redactSensitive(fields);
  for (const key of RESERVED) delete redacted[key];
  return redacted;
}

/** The pino options, for a caller that builds the logger itself (Fastify). */
export function createLoggerOptions({
  service,
  level,
  serializers = {},
}: LoggerSettings): pino.LoggerOptions {
  return {
    level,
    base: { pid: process.pid, hostname: hostname(), service },
    redact: { paths: REDACT_PATHS, censor: REDACTED },
    formatters: { log: safeFields },
    serializers: { err: pino.stdSerializers.err, ...serializers },
  };
}

export interface CreateLoggerSettings extends LoggerSettings {
  /** Where lines go. Standard output when absent. A test passes a stream to capture them (an injected seam). */
  stream?: { write(line: string): void };
  /** The clock, injected so that a test can fix the time. */
  now?: () => number;
  /**
   * Called when the stream fails to take a line. The default writes ONE fixed line to standard error and nothing from the
   * failed line or the failure, so a broken log destination can neither crash a request or a job nor leak what it was
   * asked to write.
   */
  onWriteFailure?: () => void;
}

const WRITE_FAILED_LINE = '{"level":50,"msg":"log write failed"}\n';

export function createLogger({
  stream,
  now,
  onWriteFailure = () => void process.stderr.write(WRITE_FAILED_LINE),
  ...settings
}: CreateLoggerSettings): Logger {
  const options = createLoggerOptions(settings);
  const destination = stream ?? process.stdout;
  const failSafe = {
    write(line: string): void {
      try {
        destination.write(line);
      } catch {
        onWriteFailure();
      }
    },
  };
  return redactChildBindings(
    pino(
      now === undefined ? options : { ...options, timestamp: () => `,"time":${now()}` },
      failSafe,
    ),
  );
}

/**
 * A child logger's bindings (`log.child({ email })`) do not pass through the `log` formatter, and pino's `bindings`
 * formatter does not see them either (found in sub-step 4, note N162: the value was written as it was). So `child` itself
 * redacts them. The override is an own property of the root logger, and a child inherits it, so a child of a child is
 * guarded too. (A logger that Fastify builds from `createLoggerOptions` is not wrapped: its children carry only the
 * request id.)
 */
function redactChildBindings(log: Logger): Logger {
  const original = log.child;
  log.child = function (this: Logger, bindings, options) {
    return original.call(this, redactSensitive(bindings), options);
  } as Logger["child"];
  return log;
}

/** A logger whose every line carries the correlation id of the request or the job (note N145). */
export function withCorrelation(log: Logger, correlationId: string): Logger {
  return log.child({ correlationId });
}
