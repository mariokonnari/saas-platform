import {
  DEFAULT_API_HOST,
  DEFAULT_API_PORT,
  DEFAULT_WEB_PORT,
  hostSchema,
  portSchema,
} from "@saas/shared";
import { z } from "zod";

// What the Vite dev server needs, and nothing else: where to listen and where to forward /api. It is
// Node-side configuration code (not browser code) and it never sees a database URL or any secret.
const devServerEnvSchema = z.object({
  WEB_PORT: portSchema.default(DEFAULT_WEB_PORT),
  API_HOST: hostSchema.default(DEFAULT_API_HOST),
  API_PORT: portSchema.default(DEFAULT_API_PORT),
});

export type DevServerEnv = z.infer<typeof devServerEnvSchema>;

export class EnvError extends Error {
  override name = "EnvError";
}

/** Validates a set of variables. Errors name the variable and the rule, never the value. */
export function loadDevServerEnv(
  source: Readonly<Record<string, string | undefined>>,
): DevServerEnv {
  const result = devServerEnvSchema.safeParse(source);
  if (!result.success) {
    const lines = result.error.issues.map(
      (issue) => `  - ${issue.path.join(".")}: ${issue.message}`,
    );
    throw new EnvError(`Invalid environment configuration:\n${lines.join("\n")}`);
  }
  return result.data;
}

/**
 * The headers the dev and preview servers add to what they serve (ADR 0013 D1 rule 2: "the dev server and a <meta> tag"). The page's own
 * `<meta name="referrer">` does the same for any host; production's host sends the header at the hosting step (landing row).
 */
export const SPA_HEADERS: Readonly<Record<string, string>> = { "Referrer-Policy": "no-referrer" };

/** Where the dev proxy forwards /api. An IPv6 host needs brackets in a URL. */
export function apiProxyTarget(env: Pick<DevServerEnv, "API_HOST" | "API_PORT">): string {
  const host = env.API_HOST.includes(":") ? `[${env.API_HOST}]` : env.API_HOST;
  return `http://${host}:${env.API_PORT}`;
}

/**
 * The browser asks for /api/health and the API serves /health: the proxy removes the /api prefix. The
 * API has no /api prefix of its own (ADR 0011 paths start at /organizations/...), so in production the
 * reverse proxy must remove it the same way.
 */
export function stripApiPrefix(path: string): string {
  const stripped = path.replace(/^\/api(?=[/?#]|$)/, "");
  return stripped.startsWith("/") ? stripped : `/${stripped}`;
}
