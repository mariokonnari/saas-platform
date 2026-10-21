import { databaseUrlSchema, logLevelSchema } from "@saas/shared";
import { z } from "zod";

// The worker reads only the runtime database role and the log level (same least-privilege rule
// as the API). It never sees the migration or erasure URLs.
const workerEnvSchema = z.object({
  RUNTIME_DATABASE_URL: databaseUrlSchema,
  LOG_LEVEL: logLevelSchema,
});

export type WorkerEnv = z.infer<typeof workerEnvSchema>;

export class EnvError extends Error {
  override name = "EnvError";
}

/** Validates a set of variables. Errors name the variable and the rule, never the value. */
export function loadEnv(source: Readonly<Record<string, string | undefined>>): WorkerEnv {
  const result = workerEnvSchema.safeParse(source);
  if (!result.success) {
    const lines = result.error.issues.map(
      (issue) => `  - ${issue.path.join(".")}: ${issue.message}`,
    );
    throw new EnvError(`Invalid environment configuration:\n${lines.join("\n")}`);
  }
  return result.data;
}

/** The one place the worker touches `process.env`. Call it at startup so bad configuration fails fast. */
export function loadProcessEnv(): WorkerEnv {
  return loadEnv(process.env);
}
