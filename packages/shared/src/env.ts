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

/**
 * The production rule for a database URL (going-public stop 2; ADR 0016, amendment of 2026-12-04, F4; notes N427 and N431): the
 * hosted database is reachable from the internet, so TLS with the server's certificate AND name checked is the barrier. The check is
 * on the client side because Neon's proxy ends TLS (the server reports `ssl` off, N431). Exactly one `sslmode=verify-full`:
 *   - `require`, `verify-ca`, `prefer`, `no-verify` and `disable` are refused. pg reads `require` as verify-full today but warns that
 *     it will take libpq's meaning (no certificate check), so only the one value that means "check everything" in both is accepted;
 *   - a repeated `sslmode` is refused: pg keeps the LAST one, so `sslmode=verify-full&sslmode=disable` would turn TLS off.
 * Returns a fixed sentence, never the URL (it holds a password), or undefined when the URL is acceptable. The caller has already
 * checked that it is a postgres URL.
 */
export function productionDatabaseUrlProblem(url: string): string | undefined {
  const modes = queryValues(url, "sslmode");
  if (modes !== undefined && modes.length === 1 && modes[0] === "verify-full") return undefined;
  return "must carry sslmode=verify-full exactly once in production (TLS with the server's certificate and name checked)";
}

/**
 * Every value of one query parameter, decoded the way `URLSearchParams` decodes them (pg reads the URL's parameters with it): `+` is a
 * space and `%XX` is decoded, in names too, so `ssl%6Dode` is `sslmode`. Undefined for a malformed escape, which the caller refuses.
 * Written by hand because this package has no `URL` global (no DOM or Node types).
 */
function queryValues(url: string, name: string): string[] | undefined {
  const start = url.indexOf("?");
  if (start === -1) return [];
  const end = url.indexOf("#", start);
  const query = url.slice(start + 1, end === -1 ? undefined : end);
  const decode = (text: string) => decodeURIComponent(text.replaceAll("+", " "));
  const values: string[] = [];
  try {
    for (const pair of query.split("&")) {
      if (pair === "") continue;
      const equals = pair.indexOf("=");
      const key = decode(equals === -1 ? pair : pair.slice(0, equals));
      if (key === name) values.push(equals === -1 ? "" : decode(pair.slice(equals + 1)));
    }
  } catch {
    return undefined;
  }
  return values;
}

/**
 * An on/off setting written as `true` or `false` and nothing else. `z.coerce.boolean()` would read "false" as true (any non-empty
 * string), which for a switch that opens a public route is the wrong way to fail.
 */
export const booleanSettingSchema = z
  .enum(["true", "false"], { error: "must be true or false" })
  .transform((value) => value === "true");

// Development defaults, defined once because the API (where it listens) and the web app's dev proxy
// (where it forwards /api) must agree. Not 3000 and not 8080, which other tools commonly take.
export const DEFAULT_API_HOST = "127.0.0.1";
export const DEFAULT_API_PORT = 3100;
export const DEFAULT_WEB_PORT = 5180;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

/** A TCP port above the privileged range. Environment values are strings, so it coerces. */
export const portSchema = z.coerce.number().int().min(1024).max(65535);

/** A host name or IP address to bind or connect to. */
export const hostSchema = z.string().trim().min(1);

/** How long a graceful shutdown may take before the process exits anyway. */
export const shutdownTimeoutMsSchema = z.coerce.number().int().min(100).max(120_000);

/** Log level shared by the apps that log (the names are pino's). */
export const logLevelSchema = z
  .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
  .default("info");
