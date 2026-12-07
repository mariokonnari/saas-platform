import { buildLink, isPlainAddress, LinkError } from "@saas/core";
import {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  databaseUrlSchema,
  logLevelSchema,
  productionDatabaseUrlProblem,
  shutdownTimeoutMsSchema,
} from "@saas/shared";
import { z } from "zod";

// The worker reads the runtime database role, the shutdown timeout, the log level and (sub-step 6) its mail settings (same
// least-privilege rule as the API). It never sees the migration or erasure URLs. The runtime URL is the one the job worker's own
// pool and the handlers' Database use; it is validated here so a bad configuration fails at startup.
//
// Every message names a variable and a rule and NEVER a value: Zod's own messages for these checks do not echo the input, and
// the refinements below write fixed sentences. A test pushes a run-time sentinel password through an invalid configuration.
//
// Mail. `MAIL_TRANSPORT=smtp` sends through SMTP (Mailpit in development); `memory` keeps messages in the process and exists for
// the signals check and for tests. `SMTP_SECURE` is `tls` (TLS from the first byte), `starttls` (upgrade, and fail if the server
// does not offer it) or `none` (plain text: a local catcher only). Production refuses `memory`, `none` and a non-https base URL.
// Going-public stop 2 (notes N427, N431): production also refuses a RUNTIME_DATABASE_URL without exactly one sslmode=verify-full.
// There is no JOBS_CONCURRENCY: the concurrency of a queue is its policy in the registry, which also sizes the pools (note N179).
const workerEnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    RUNTIME_DATABASE_URL: databaseUrlSchema,
    LOG_LEVEL: logLevelSchema,
    SHUTDOWN_TIMEOUT_MS: shutdownTimeoutMsSchema.default(DEFAULT_SHUTDOWN_TIMEOUT_MS),
    MAIL_TRANSPORT: z.enum(["smtp", "memory"]).default("smtp"),
    SMTP_HOST: z.string().trim().min(1).optional(),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).optional(),
    SMTP_SECURE: z.enum(["tls", "starttls", "none"]).default("starttls"),
    SMTP_USER: z.string().min(1).optional(),
    SMTP_PASSWORD: z.string().min(1).optional(),
    MAIL_FROM: z.string().refine(isPlainAddress, "must be a plain address such as name@host"),
    APP_BASE_URL: z.string().min(1),
  })
  .superRefine((env, ctx) => {
    const problem = (path: string, message: string) =>
      ctx.addIssue({ code: "custom", path: [path], message });
    const production = env.NODE_ENV === "production";

    if (env.MAIL_TRANSPORT === "smtp") {
      if (env.SMTP_HOST === undefined)
        problem("SMTP_HOST", "is required when MAIL_TRANSPORT is smtp");
      if (env.SMTP_PORT === undefined)
        problem("SMTP_PORT", "is required when MAIL_TRANSPORT is smtp");
    }
    if ((env.SMTP_USER === undefined) !== (env.SMTP_PASSWORD === undefined)) {
      problem("SMTP_PASSWORD", "SMTP_USER and SMTP_PASSWORD must be set together or not at all");
    }
    try {
      buildLink(env.APP_BASE_URL, "/", {}, { production });
    } catch (error) {
      if (!(error instanceof LinkError)) throw error;
      // The link error says what is wrong with the base URL (scheme, credentials, query), never the URL itself.
      problem("APP_BASE_URL", error.message);
    }
    if (production) {
      const urlProblem = productionDatabaseUrlProblem(env.RUNTIME_DATABASE_URL);
      if (urlProblem !== undefined) problem("RUNTIME_DATABASE_URL", urlProblem);
      if (env.MAIL_TRANSPORT === "memory") {
        problem("MAIL_TRANSPORT", "memory is not allowed in production");
      }
      if (env.MAIL_TRANSPORT === "smtp" && env.SMTP_SECURE === "none") {
        problem("SMTP_SECURE", "none (plain-text SMTP) is not allowed in production");
      }
    }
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
