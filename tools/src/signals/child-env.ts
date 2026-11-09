// What the signals check gives each compiled process (note N217). It starts them with an explicit, minimal environment, so a variable
// that an app's schema starts to require must be added here too, or the app exits 78 in CI and nowhere else. `tools/test/signals-env.test.ts`
// compares these functions with what the compiled schemas really require. Nothing here is a credential.

/** The API's origin for its CSRF check (ADR 0013 D3). The check serves GET /health only, so the value is never compared. */
const API_REQUIRED_ENV = {
  APP_BASE_URL: "http://127.0.0.1:5180",
  // A fixed value that is no secret, like the role passwords of the CI workflow. The check starts the API and asks for /health only.
  RATE_LIMIT_KEY_SECRET: "signals-check-not-a-secret-rate-limit-key-0123456789",
};

// The worker validates its mail settings at startup (sub-step 6). The check has no mail server and sends nothing, so it uses the
// in-memory transport, which the worker accepts outside production only.
const WORKER_MAIL_ENV = {
  MAIL_TRANSPORT: "memory",
  MAIL_FROM: "no-reply@signals.example.test",
  APP_BASE_URL: "http://127.0.0.1:5180",
};

export function apiChildEnv(options: {
  path: string;
  runtimeUrl: string;
  port: number;
}): Record<string, string> {
  return {
    PATH: options.path,
    RUNTIME_DATABASE_URL: options.runtimeUrl,
    LOG_LEVEL: "info",
    API_HOST: "127.0.0.1",
    API_PORT: String(options.port),
    SHUTDOWN_TIMEOUT_MS: "5000",
    ...API_REQUIRED_ENV,
  };
}

export function workerChildEnv(options: {
  path: string;
  runtimeUrl: string;
}): Record<string, string> {
  return {
    PATH: options.path,
    RUNTIME_DATABASE_URL: options.runtimeUrl,
    LOG_LEVEL: "info",
    SHUTDOWN_TIMEOUT_MS: "5000",
    ...WORKER_MAIL_ENV,
  };
}

/** The required variables a child's environment lacks. */
export function missingRequired(
  required: readonly string[],
  provided: Readonly<Record<string, string>>,
): string[] {
  return required.filter((name) => !Object.hasOwn(provided, name));
}
