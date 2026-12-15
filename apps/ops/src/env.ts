import { databaseUrlSchema, logLevelSchema, productionDatabaseUrlProblem } from "@saas/shared";
import { z } from "zod";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Whether pg would connect to this machine. pg lets a `host` parameter replace the URL's host, so a URL with one is never exempt. */
function isLoopback(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { hostname, searchParams } = new URL(url);
  return LOOPBACK_HOSTS.has(hostname) && !searchParams.has("host") && !searchParams.has("hostaddr");
}

/**
 * Every database URL an ops command is given (going-public stop 5, D5; notes N427 and N446): TLS with the certificate and the name
 * checked, always, and not only in production. An ops command has no NODE_ENV to ask, and one run by hand against the hosted database
 * without sslmode would send the password of a powerful role over an unchecked connection. The one exemption is a database on this
 * machine, where the connection never leaves it.
 */
const opsDatabaseUrlSchema = databaseUrlSchema.superRefine((url, context) => {
  const problem = isLoopback(url) ? undefined : productionDatabaseUrlProblem(url);
  if (problem === undefined) return;
  context.addIssue({
    code: "custom",
    message:
      "must carry sslmode=verify-full exactly once (TLS with the server's certificate and name checked), unless the host is 127.0.0.1, localhost or [::1]",
  });
});

// ADR 0007 (amendments): each ops command receives only its own credentials. So there are three
// loaders, not one: the migrate and partition-maintenance commands need the migration role, only the
// erasure command needs the erasure role, and only the bootstrap command needs the admin credential
// (register row 20) together with the three role URLs, whose user names and passwords it sets.
// No loader but the bootstrap one reads `ADMIN_DATABASE_URL`, and none reads more than it lists here.
// A scan test (tools/test/admin-credential.test.ts) fails if the admin variable shows up anywhere else.
const migrationEnvSchema = z.object({
  MIGRATION_DATABASE_URL: opsDatabaseUrlSchema,
  LOG_LEVEL: logLevelSchema,
});

const erasureEnvSchema = z.object({
  ERASURE_DATABASE_URL: opsDatabaseUrlSchema,
  LOG_LEVEL: logLevelSchema,
});

const bootstrapEnvSchema = z.object({
  ADMIN_DATABASE_URL: opsDatabaseUrlSchema,
  RUNTIME_DATABASE_URL: opsDatabaseUrlSchema,
  MIGRATION_DATABASE_URL: opsDatabaseUrlSchema,
  ERASURE_DATABASE_URL: opsDatabaseUrlSchema,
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
