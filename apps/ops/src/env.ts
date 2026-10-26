import { databaseUrlSchema, logLevelSchema } from "@saas/shared";
import { z } from "zod";

// ADR 0007 (amendments): each ops command receives only its own credentials. So there are three
// loaders, not one: the migrate and partition-maintenance commands need the migration role, only the
// erasure command needs the erasure role, and only the bootstrap command needs the admin credential
// (register row 20) together with the three role URLs, whose user names and passwords it sets.
// No loader but the bootstrap one reads `ADMIN_DATABASE_URL`, and none reads more than it lists here.
// A scan test (tools/test/admin-credential.test.ts) fails if the admin variable shows up anywhere else.
const migrationEnvSchema = z.object({
  MIGRATION_DATABASE_URL: databaseUrlSchema,
  LOG_LEVEL: logLevelSchema,
});

const erasureEnvSchema = z.object({
  ERASURE_DATABASE_URL: databaseUrlSchema,
  LOG_LEVEL: logLevelSchema,
});

const bootstrapEnvSchema = z.object({
  ADMIN_DATABASE_URL: databaseUrlSchema,
  RUNTIME_DATABASE_URL: databaseUrlSchema,
  MIGRATION_DATABASE_URL: databaseUrlSchema,
  ERASURE_DATABASE_URL: databaseUrlSchema,
  LOG_LEVEL: logLevelSchema,
});

export type MigrationEnv = z.infer<typeof migrationEnvSchema>;
export type ErasureEnv = z.infer<typeof erasureEnvSchema>;
export type BootstrapEnv = z.infer<typeof bootstrapEnvSchema>;

export type Source = Readonly<Record<string, string | undefined>>;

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

/** For the bootstrap command only: the one loader that reads the admin credential. Errors never include values. */
export function loadBootstrapEnv(source: Source): BootstrapEnv {
  const result = bootstrapEnvSchema.safeParse(source);
  if (!result.success) throw new EnvError(describeIssues(result.error));
  return result.data;
}
