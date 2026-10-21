import {
  DEFAULT_API_HOST,
  DEFAULT_API_PORT,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  databaseUrlSchema,
  hostSchema,
  logLevelSchema,
  portSchema,
  shutdownTimeoutMsSchema,
} from "@saas/shared";
import { z } from "zod";

// The API reads only what it needs: the runtime database role (data access, no DDL), where to
// listen, how long a graceful shutdown may take, and the log level. It never sees the migration or
// erasure URLs, and no code reads a generic DATABASE_URL.
const apiEnvSchema = z.object({
  RUNTIME_DATABASE_URL: databaseUrlSchema,
  LOG_LEVEL: logLevelSchema,
  // Loopback by default: listening on every interface is an explicit choice, made at deploy time.
  API_HOST: hostSchema.default(DEFAULT_API_HOST),
  API_PORT: portSchema.default(DEFAULT_API_PORT),
  SHUTDOWN_TIMEOUT_MS: shutdownTimeoutMsSchema.default(DEFAULT_SHUTDOWN_TIMEOUT_MS),
});

export type ApiEnv = z.infer<typeof apiEnvSchema>;

export class EnvError extends Error {
  override name = "EnvError";
}

/** Validates a set of variables. Errors name the variable and the rule, never the value. */
export function loadEnv(source: Readonly<Record<string, string | undefined>>): ApiEnv {
  const result = apiEnvSchema.safeParse(source);
  if (!result.success) {
    const lines = result.error.issues.map(
      (issue) => `  - ${issue.path.join(".")}: ${issue.message}`,
    );
    throw new EnvError(`Invalid environment configuration:\n${lines.join("\n")}`);
  }
  return result.data;
}

/** The one place the API touches `process.env`. Call it at startup so bad configuration fails fast. */
export function loadProcessEnv(): ApiEnv {
  return loadEnv(process.env);
}
