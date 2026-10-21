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

/** Log level shared by the apps that log (the names are pino's). */
export const logLevelSchema = z
  .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
  .default("info");
