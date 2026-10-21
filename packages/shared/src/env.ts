import { z } from "zod";

// Pure Zod schema fragments for environment variables (ADR 0007: this package is the one
// `apps/web` may import, so it has no server dependencies). Nothing here reads `process.env`:
// each app composes the fragments it needs in its own `env.ts` and passes in the values.
// The tsconfig has no Node types, so a `process.env` access in this package would not compile.

/** A PostgreSQL connection URL. The message never includes the value, which contains a password. */
export const databaseUrlSchema = z.url({
  protocol: /^postgres(ql)?$/,
  error: "must be a postgres:// or postgresql:// URL",
});

// Development defaults, defined once because the API (where it listens) and the web app's dev proxy
// (where it forwards /api) must agree. Not 3000 and not 8080, which other tools commonly take.
export const DEFAULT_API_HOST = "127.0.0.1";
export const DEFAULT_API_PORT = 3100;
export const DEFAULT_WEB_PORT = 5180;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

/** A TCP port above the privileged range. Environment values are strings, so it coerces. */
export const portSchema = z.coerce.number().int().min(1024).max(65535);

/** A host name or IP address to bind or connect to. */
export const hostSchema = z.string().trim().min(1);

/** How long a graceful shutdown may take before the process exits anyway. */
export const shutdownTimeoutMsSchema = z.coerce.number().int().min(100).max(120_000);

/** Log level shared by the apps that log (the names are pino's). */
export const logLevelSchema = z
  .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
  .default("info");
