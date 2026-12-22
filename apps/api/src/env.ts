import { buildLink, LinkError } from "@saas/core";
import {
  DEFAULT_API_HOST,
  DEFAULT_API_PORT,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  RATE_LIMIT_KEY_SECRET_DEV_VALUE,
  SESSION_ABSOLUTE_SECONDS_DEFAULT,
  SESSION_COOKIE_NAME_DEFAULT,
  SESSION_IDLE_SECONDS_DEFAULT,
  SESSION_TOUCH_SECONDS_DEFAULT,
  booleanSettingSchema,
  databaseUrlSchema,
  hostSchema,
  logLevelSchema,
  portSchema,
  productionDatabaseUrlProblem,
  rateLimitKeySecretSchema,
  sessionAbsoluteSecondsSchema,
  sessionCookieNameSchema,
  sessionIdleSecondsSchema,
  sessionSettingsProblems,
  sessionTouchSecondsSchema,
  shutdownTimeoutMsSchema,
  trustedProxyHopsSchema,
  type SessionSettings,
} from "@saas/shared";
import { z } from "zod";

// The API reads only what it needs: the runtime database role (data access, no DDL), where to
// listen, how long a graceful shutdown may take, the log level, and (auth stop 3a) the session and cookie settings and the number
// of trusted proxies. It never sees the migration or erasure URLs, and no code reads a generic DATABASE_URL.
//
// Every message names a variable and a rule and NEVER a value: the fragments in @saas/shared write fixed sentences, Zod's own
// messages for these checks do not echo the input, and a test pushes a run-time sentinel through every invalid setting.
//
// The session settings have the ADR's values as defaults (7 days idle, 30 days absolute, a 5-minute touch interval, `__Host-sid`).
// Production refuses a longer lifetime, a shorter touch interval and a cookie name without the `__Host-` prefix
// (`sessionSettingsProblems`). TRUSTED_PROXY_HOPS is absent by default: then no proxy header is trusted and the client address is
// the socket's (ADR 0013 D4). It is never `true`.
//
// Going-public stop 2 (ADR 0016; notes N427, N431, N435), three production refinements:
//   - TRUSTED_PROXY_HOPS is REQUIRED and at least 1: in production Caddy always stands in front of Node (D6), so with 0 every client
//     would share Caddy's address and one rate-limit bucket. The right number (Render's ingress probably adds a second hop) is MEASURED
//     on the live service in stop 4 (the landing row "Measure TRUSTED_PROXY_HOPS on the real host"); this only refuses a missing value.
//   - RUNTIME_DATABASE_URL must carry sslmode=verify-full exactly once (`productionDatabaseUrlProblem`).
//   - SIGNUP_ENABLED is REQUIRED (`true` or `false`, D4): a deployment says whether public sign-up is open. Outside production it
//     defaults to true, so development, the tests and the browser suite keep today's behaviour.
// Going-public stop 6.2: DEMO_ENABLED is REQUIRED in production too, and defaults to false elsewhere.
const apiEnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    RUNTIME_DATABASE_URL: databaseUrlSchema,
    LOG_LEVEL: logLevelSchema,
    // Loopback by default: listening on every interface is an explicit choice, made at deploy time.
    API_HOST: hostSchema.default(DEFAULT_API_HOST),
    API_PORT: portSchema.default(DEFAULT_API_PORT),
    SHUTDOWN_TIMEOUT_MS: shutdownTimeoutMsSchema.default(DEFAULT_SHUTDOWN_TIMEOUT_MS),
    SESSION_COOKIE_NAME: sessionCookieNameSchema.default(SESSION_COOKIE_NAME_DEFAULT),
    SESSION_IDLE_SECONDS: sessionIdleSecondsSchema.default(SESSION_IDLE_SECONDS_DEFAULT),
    SESSION_ABSOLUTE_SECONDS: sessionAbsoluteSecondsSchema.default(
      SESSION_ABSOLUTE_SECONDS_DEFAULT,
    ),
    SESSION_TOUCH_SECONDS: sessionTouchSecondsSchema.default(SESSION_TOUCH_SECONDS_DEFAULT),
    TRUSTED_PROXY_HOPS: trustedProxyHopsSchema.optional(),
    // Public sign-up (ADR 0016 D4): off means POST /auth/sign-up is not registered (404) and GET /auth/options says so.
    SIGNUP_ENABLED: booleanSettingSchema.optional(),
    // The demo (going-public stop 6.2; ADR 0016's amendment of 2026-12-22, guard (2)): off means POST /demo and POST /demo/switch are not
    // registered (404) and GET /auth/options says so. REQUIRED in production, like SIGNUP_ENABLED, so a deployment says whether it offers
    // one; elsewhere it defaults to false, so development and the tests keep today's behaviour unless they ask for it. The owner sets it
    // on Render with "Save only" at 6.5, before the merge (N449 Q6).
    DEMO_ENABLED: booleanSettingSchema.optional(),
    // The one origin a browser may send on a state-changing request (ADR 0013 D3). The same variable the worker's email links start with.
    APP_BASE_URL: z.string().min(1),
    // The key of the rate limiter's keyed hash (note N218). Rotating it resets the counters for one window, and nothing else.
    RATE_LIMIT_KEY_SECRET: rateLimitKeySecretSchema,
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === "production") {
      const problem = (path: string, message: string) =>
        ctx.addIssue({ code: "custom", path: [path], message });
      if (env.TRUSTED_PROXY_HOPS === undefined) {
        problem("TRUSTED_PROXY_HOPS", "is required in production");
      } else if (env.TRUSTED_PROXY_HOPS < 1) {
        problem(
          "TRUSTED_PROXY_HOPS",
          "must be at least 1 in production (Caddy stands in front of the API)",
        );
      }
      if (env.SIGNUP_ENABLED === undefined) {
        problem("SIGNUP_ENABLED", "is required in production (true or false)");
      }
      if (env.DEMO_ENABLED === undefined) {
        problem("DEMO_ENABLED", "is required in production (true or false)");
      }
      const urlProblem = productionDatabaseUrlProblem(env.RUNTIME_DATABASE_URL);
      if (urlProblem !== undefined) problem("RUNTIME_DATABASE_URL", urlProblem);
    }
    if (
      env.NODE_ENV === "production" &&
      env.RATE_LIMIT_KEY_SECRET === RATE_LIMIT_KEY_SECRET_DEV_VALUE
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["RATE_LIMIT_KEY_SECRET"],
        message: "must not be the development value in production",
      });
    }
    try {
      buildLink(env.APP_BASE_URL, "/", {}, { production: env.NODE_ENV === "production" });
    } catch (error) {
      if (!(error instanceof LinkError)) throw error;
      // The link error says what is wrong with the base URL (scheme, credentials, query), never the URL itself.
      ctx.addIssue({ code: "custom", path: ["APP_BASE_URL"], message: error.message });
    }
    const problems = sessionSettingsProblems(
      {
        cookieName: env.SESSION_COOKIE_NAME,
        idleSeconds: env.SESSION_IDLE_SECONDS,
        absoluteSeconds: env.SESSION_ABSOLUTE_SECONDS,
        touchSeconds: env.SESSION_TOUCH_SECONDS,
      },
      env.NODE_ENV === "production",
    );
    for (const { variable, message } of problems) {
      ctx.addIssue({ code: "custom", path: [variable], message });
    }
  })
  // Only reached when every rule above passed, so production always has an explicit value here.
  .transform((env) => ({
    ...env,
    SIGNUP_ENABLED: env.SIGNUP_ENABLED ?? env.NODE_ENV !== "production",
    DEMO_ENABLED: env.DEMO_ENABLED ?? false,
  }));

export type ApiEnv = z.infer<typeof apiEnvSchema>;

/** The settings of the session cookie and lookup, from the validated environment. */
export function sessionSettingsFrom(env: ApiEnv): SessionSettings {
  return {
    cookieName: env.SESSION_COOKIE_NAME,
    idleSeconds: env.SESSION_IDLE_SECONDS,
    absoluteSeconds: env.SESSION_ABSOLUTE_SECONDS,
    touchSeconds: env.SESSION_TOUCH_SECONDS,
  };
}

/** The origin a browser sends for this app: the scheme, host and port of APP_BASE_URL, with no path. */
export const appOriginFrom = (env: ApiEnv): string => new URL(env.APP_BASE_URL).origin;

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
