import { databaseUrlSchema, logLevelSchema } from "@saas/shared";
import { z } from "zod";

// ADR 0007 (amendment): each ops command receives only its own credentials. So there are two
// loaders, not one: the migrate and partition-maintenance commands need the migration role, and
// only the erasure command needs the erasure role. Neither loader reads the runtime URL.
const migrationEnvSchema = z.object({
  MIGRATION_DATABASE_URL: databaseUrlSchema,
  LOG_LEVEL: logLevelSchema,
});

const erasureEnvSchema = z.object({
  ERASURE_DATABASE_URL: databaseUrlSchema,
  LOG_LEVEL: logLevelSchema,
});

export type MigrationEnv = z.infer<typeof migrationEnvSchema>;
export type ErasureEnv = z.infer<typeof erasureEnvSchema>;

type Source = Readonly<Record<string, string | undefined>>;

export class EnvError extends Error {
  override name = "EnvError";
}

function describeIssues(error: z.ZodError): string {
  const lines = error.issues.map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`);
  return `Invalid environment configuration:\n${lines.join("\n")}`;
}

/** For the migrate and partition-maintenance commands. Errors never include values. */
export function loadMigrationEnv(source: Source): MigrationEnv {
  const result = migrationEnvSchema.safeParse(source);
  if (!result.success) throw new EnvError(describeIssues(result.error));
  return result.data;
}

/** For the erasure command only. Errors never include values. */
export function loadErasureEnv(source: Source): ErasureEnv {
  const result = erasureEnvSchema.safeParse(source);
  if (!result.success) throw new EnvError(describeIssues(result.error));
  return result.data;
}

/** The one place ops touches `process.env`. Each command calls only its own loader at startup. */
export function loadMigrationProcessEnv(): MigrationEnv {
  return loadMigrationEnv(process.env);
}

export function loadErasureProcessEnv(): ErasureEnv {
  return loadErasureEnv(process.env);
}
