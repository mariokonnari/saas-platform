import { randomBytes } from "node:crypto";
import path from "node:path";

// What each process of the browser suite is given (auth stop 8a). Pure functions, so a Vitest test (test/e2e-support.test.ts) holds
// what each one receives and what it does not.
//
// The per-step rule of the CI workflow (note N177: each step gets only the credentials it needs) applied to the suite's own processes:
//   the database step  ADMIN and the three role URLs (it makes the database; nothing else ever sees ADMIN, MIGRATION or ERASURE);
//   Playwright itself  none: the global setup takes the four URLs out of the runner's environment before any test worker starts
//                      (takeDatabaseUrls, auth stop 8b, note N252), so the workers it forks inherit none of them;
//   the API            the RUNTIME URL of the suite's database, its port, the app origin, a rate-limit key made for this run;
//   the worker         the same RUNTIME URL, the app origin, and the SMTP address of Mailpit;
//   the web dev server where to listen and where the API is; no database URL and no secret.
// Each child starts from an EMPTY environment plus a few operating-system variables (PATH and the Windows ones Node needs), so nothing
// the developer has exported (a .env loaded into the shell, a cloud credential) reaches a process that does not need it.

export const E2E_HOST = "127.0.0.1";
/** Not the development ports (3100 and 5180), so the suite runs beside `pnpm dev`. Fixed, and strict: a taken port fails the start. */
export const DEFAULT_E2E_API_PORT = 3190;
export const DEFAULT_E2E_WEB_PORT = 5190;
/** The dev server that serves /design only (it is not in the production build; the owner's decision B, note N247 addendum 2). */
export const DEFAULT_E2E_DESIGN_PORT = 5191;

export interface Ports {
  api: number;
  web: number;
  /** The dev server of the /design checks. */
  design: number;
}

type Source = Readonly<Record<string, string | undefined>>;

function port(source: Source, name: string, fallback: number): number {
  const raw = source[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${name} must be a port number from 1 to 65535`);
  }
  return value;
}

export function portsFrom(source: Source = process.env): Ports {
  return {
    api: port(source, "E2E_API_PORT", DEFAULT_E2E_API_PORT),
    web: port(source, "E2E_WEB_PORT", DEFAULT_E2E_WEB_PORT),
    design: port(source, "E2E_DESIGN_PORT", DEFAULT_E2E_DESIGN_PORT),
  };
}

/** The origin the browser opens, the API's CSRF origin and the base of every emailed link: one value. */
export const webOrigin = (ports: Ports): string => `http://${E2E_HOST}:${ports.web}`;

/** Where the dev server serves /design. Read-only pages: nothing there writes, so it needs no CSRF origin of its own. */
export const designOrigin = (ports: Ports): string => `http://${E2E_HOST}:${ports.design}`;

export interface Mailpit {
  /** Where the worker sends (SMTP). */
  smtpHost: string;
  smtpPort: number;
  /** Where the tests read (Mailpit's HTTP API). */
  apiUrl: string;
}

/** Mailpit of compose.yaml by default; E2E_MAIL_HOST points elsewhere (the Linux container reaches it as `mailpit`). */
export function mailpitFrom(source: Source = process.env): Mailpit {
  const host = source["E2E_MAIL_HOST"] || E2E_HOST;
  const smtpPort = port(source, "MAILPIT_SMTP_PORT", 1025);
  const uiPort = port(source, "MAILPIT_UI_PORT", 8025);
  return { smtpHost: host, smtpPort, apiUrl: `http://${host}:${uiPort}` };
}

/** The operating-system variables a Node child needs to run at all. None of them is a credential. */
const OS_VARIABLES = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "HOME"] as const;

export function osEnv(source: Source = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of OS_VARIABLES) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

const DATABASE_VARIABLES = [
  "ADMIN_DATABASE_URL",
  "RUNTIME_DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "ERASURE_DATABASE_URL",
] as const;

/** The database step: the four URLs when the shell has them (the CLI reads the repository's .env otherwise, as the harness does). */
export function databaseStepEnv(source: Source = process.env): Record<string, string> {
  const env = osEnv(source);
  for (const name of DATABASE_VARIABLES) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/**
 * Takes the four database URLs OUT of an environment and returns them (the owner's decision A, auth stop 8b, note N252). The global
 * setup calls it on the runner's `process.env` as its first statement: Playwright starts its test workers after the global setup, with
 * the runner's environment of that moment, so no worker (and no spec) holds a database URL. The setup keeps the returned copy for its
 * database step, at the start and in the teardown. A URL the shell does not have is not added: the CLI then reads `.env`, as before.
 */
export function takeDatabaseUrls(
  source: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const taken: Record<string, string> = {};
  for (const name of DATABASE_VARIABLES) {
    const value = source[name];
    if (value !== undefined) taken[name] = value;
    delete source[name];
  }
  return taken;
}

/** A rate-limit key for one run: random, so no file holds it (rule 15), and never the development value. */
export const newRateLimitKey = (): string => randomBytes(32).toString("base64url");

export function apiEnv(options: {
  os: Record<string, string>;
  runtimeUrl: string;
  ports: Ports;
  rateLimitKey: string;
}): Record<string, string> {
  return {
    ...options.os,
    RUNTIME_DATABASE_URL: options.runtimeUrl,
    LOG_LEVEL: "info",
    API_HOST: E2E_HOST,
    API_PORT: String(options.ports.api),
    SHUTDOWN_TIMEOUT_MS: "5000",
    APP_BASE_URL: webOrigin(options.ports),
    RATE_LIMIT_KEY_SECRET: options.rateLimitKey,
  };
}

export function workerEnv(options: {
  os: Record<string, string>;
  runtimeUrl: string;
  ports: Ports;
  mailpit: Mailpit;
}): Record<string, string> {
  return {
    ...options.os,
    RUNTIME_DATABASE_URL: options.runtimeUrl,
    LOG_LEVEL: "info",
    SHUTDOWN_TIMEOUT_MS: "5000",
    MAIL_TRANSPORT: "smtp",
    SMTP_HOST: options.mailpit.smtpHost,
    SMTP_PORT: String(options.mailpit.smtpPort),
    SMTP_SECURE: "none",
    MAIL_FROM: "no-reply@e2e.example.test",
    APP_BASE_URL: webOrigin(options.ports),
  };
}

/** Vite (preview of the build, or the /design dev server): where to listen, and the API it proxies /api to. No database URL, no secret. */
export function webEnv(options: {
  os: Record<string, string>;
  ports: Ports;
  /** Default: the preview of the build on ports.web. */
  listen?: number;
}): Record<string, string> {
  return {
    ...options.os,
    WEB_PORT: String(options.listen ?? options.ports.web),
    API_HOST: E2E_HOST,
    API_PORT: String(options.ports.api),
  };
}

/**
 * The evidence folder of one run (the owner's condition before the commit of stop 8a, note N247): `reports/e2e/runs/<UTC time>-<random>`,
 * holding `artifacts/` (Playwright's traces and screenshots of failed tests), `logs/` (the API, worker and web logs) and `results.json`.
 * Named once, by the config in Playwright's main process, and handed to its workers and to the global setup through E2E_RUN_DIR, so
 * every process of one run writes to the same folder and no run writes to, empties or deletes another's. `reports/` is git-ignored.
 */
export const RUN_DIR_VARIABLE = "E2E_RUN_DIR";

export function runFolderName(now: Date, random: string): string {
  if (!/^[0-9a-f]{6}$/.test(random))
    throw new Error("the random part of a run folder is 6 hex characters");
  return `${now.toISOString().replace(/[:.]/g, "-")}-${random}`;
}

/** The run's folder: the one already named for this run (a worker, the setup), or a new one (the main process, first). */
export function runDir(
  reportsRoot: string,
  source: Record<string, string | undefined> = process.env,
): string {
  const named = source[RUN_DIR_VARIABLE];
  if (named !== undefined && named !== "") return named;
  const dir = path.join(
    reportsRoot,
    "runs",
    runFolderName(new Date(), randomBytes(3).toString("hex")),
  );
  source[RUN_DIR_VARIABLE] = dir;
  return dir;
}

/** The suite's database name, as the harness makes it. Anything else (the developer's saas_dev, for one) stops the run. */
export const E2E_DATABASE = /^saas_test_[a-z0-9]+_[0-9a-f]{6}_[0-9a-f]{8}$/;

export function assertSuiteDatabase(runtimeUrl: string): string {
  const name = decodeURIComponent(new URL(runtimeUrl).pathname.slice(1));
  if (!E2E_DATABASE.test(name)) {
    throw new Error(
      `refusing to run the browser suite against "${name}": not a database of the suite`,
    );
  }
  return name;
}
