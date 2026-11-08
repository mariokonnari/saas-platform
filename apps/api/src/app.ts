import { healthResponseSchema } from "@saas/shared";
import Fastify, { type FastifyInstance, type FastifyPluginAsync } from "fastify";
import type { ApiEnv } from "./env.js";
import { errorHandler, notFoundHandler } from "./errors.js";
import { createLoggerOptions } from "./logger.js";
import { installRoutePolicy } from "./route-policy.js";
import { installSecurityHeaders } from "./security-headers.js";

export interface BuildAppOptions {
  logLevel: ApiEnv["LOG_LEVEL"];
  /**
   * Where log lines go. Defaults to standard output. A test passes a stream to capture them. This is
   * an injected seam, not a test branch in the code (ADR 0008 rule 17).
   */
  logStream?: { write(line: string): void };
  /**
   * Route plugins registered after the app's own routes, under the same route policy and headers. The auth routes of stop 3b are
   * registered inside this function; this seam lets a test add a route (a violating one, or one under /auth) to the REAL app
   * and see what the policy and the headers do with it. Plugins must be `async` functions (note N67).
   */
  plugins?: readonly FastifyPluginAsync[];
  /**
   * How many reverse proxies stand in front of the API (TRUSTED_PROXY_HOPS). Absent or 0: no proxy header is trusted and the client
   * address is the socket's. Fastify's `trustProxy` is never `true` (ADR 0013 D4), because `true` believes the first
   * X-Forwarded-For entry, which a client chooses.
   */
  trustProxyHops?: number | undefined;
}

/**
 * Fastify's `trustProxy` for a number of hops. NOT the number itself: in Fastify 5.12.7 a number is "hop-count-only trust", which
 * the framework treats as trusting NOTHING (it fails closed, lib/request.js getTrustProxyFn), so `trustProxy: 1` would silently
 * leave the client address as the proxy's. A function is used instead: hop 0 is the socket (the nearest proxy) and the first
 * `hops` addresses starting from it are trusted, so the client is the address just beyond them. Absent or 0 is `false`. Never
 * `true` (ADR 0013 D4). Note N206 records the finding and a test pins it.
 */
export function trustProxyFor(
  hops: number | undefined,
): false | ((address: string, hop: number) => boolean) {
  return hops !== undefined && hops > 0 ? (_address, hop) => hop < hops : false;
}

/**
 * Builds the API without listening on a port, so tests can call it in-process with `app.inject`.
 *
 * The route policy is installed before any route (note N67), so a route without a declared policy cannot be added. There is no
 * body validation and no CORS plugin yet.
 */
export function buildApp(options: BuildAppOptions): FastifyInstance {
  const app = Fastify({
    trustProxy: trustProxyFor(options.trustProxyHops),
    logger: {
      ...createLoggerOptions(options.logLevel),
      ...(options.logStream ? { stream: options.logStream } : {}),
    },
  });

  installRoutePolicy(app);
  installSecurityHeaders(app);
  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);

  // Liveness only: the process is up and can answer. No database, no body to validate.
  app.get("/health", { config: { policy: "public" } }, async (_request, reply) => {
    void reply.header("cache-control", "no-store");
    return healthResponseSchema.parse({ status: "ok" });
  });

  for (const plugin of options.plugins ?? []) void app.register(plugin);

  return app;
}
