import type { WorkerEnv } from "./env.js";

// A small structured logger, one JSON object per line, with pino's numeric levels so the worker's
// lines and the API's lines can be read side by side. It exists because no ADR names a logging
// library for the worker and `pino` is not a declared dependency (the API gets pino through
// Fastify). Known gap: it does NOT redact. The worker logs fixed messages and non-sensitive fields
// only, and it serializes an error as type, message and stack, never its other properties. When the
// worker starts handling jobs, logging moves to one shared, redacting implementation.

export type LogLevel = WorkerEnv["LOG_LEVEL"];

const LEVELS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 } as const;

export interface LogSink {
  write(line: string): void;
}

export interface Logger {
  trace(fields: Record<string, unknown>, message: string): void;
  debug(fields: Record<string, unknown>, message: string): void;
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
  fatal(fields: Record<string, unknown>, message: string): void;
}

export interface LoggerOptions {
  level: LogLevel;
  /** Where lines go. Defaults to standard output. Injected so a test can capture them. */
  sink?: LogSink;
  /** The clock, injected so a test can fix the time. */
  now?: () => number;
}

function serializeError(error: Error): Record<string, unknown> {
  return {
    type: error.name,
    message: error.message,
    ...(error.stack === undefined ? {} : { stack: error.stack }),
  };
}

export function createLogger(options: LoggerOptions): Logger {
  const threshold = options.level === "silent" ? Infinity : LEVELS[options.level];
  const sink: LogSink = options.sink ?? { write: (line) => process.stdout.write(line) };
  const now = options.now ?? Date.now;

  function emit(name: keyof typeof LEVELS) {
    return (fields: Record<string, unknown>, message: string): void => {
      if (LEVELS[name] < threshold) return;
      const safe: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(fields)) {
        safe[key] = value instanceof Error ? serializeError(value) : value;
      }
      sink.write(
        `${JSON.stringify({ ...safe, level: LEVELS[name], time: now(), msg: message })}\n`,
      );
    };
  }

  return {
    trace: emit("trace"),
    debug: emit("debug"),
    info: emit("info"),
    warn: emit("warn"),
    error: emit("error"),
    fatal: emit("fatal"),
  };
}
