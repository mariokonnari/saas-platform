import { randomUUID } from "node:crypto";
import fastifyCookie from "@fastify/cookie";
import type { Database } from "@saas/db";
import { healthResponseSchema, type SessionSettings } from "@saas/shared";
import Fastify, { type FastifyInstance, type FastifyPluginAsync } from "fastify";
import type { ApiEnv } from "./env.js";
import { errorHandler, notFoundHandler } from "./errors.js";
import { installRequestGuards } from "./auth/guards.js";
import { installRateLimiter } from "./auth/rate-limit.js";
import { installClientAddress } from "./client-address.js";
import { authRoutes } from "./auth/routes.js";
import { createLoggerOptions } from "./logger.js";
import { invitationLinkRoutes } from "./invitations/routes.js";
import { auditEventsRoutes } from "./organizations/audit-events.js";
import { organizationGroup } from "./organizations/group.js";
import { invitationRoutes } from "./organizations/invitations.js";
import { memberRoutes } from "./organizations/members.js";
import { myOrganizationRoutes } from "./organizations/my-organizations.js";
import { projectRoutes } from "./organizations/projects.js";
import { settingsRoutes } from "./organizations/settings.js";
import { installRoutePolicy, ORGANIZATION_PREFIX } from "./route-policy.js";
import { installSecurityHeaders } from "./security-headers.js";

export interface BuildAppOptions {
  logLevel: ApiEnv["LOG_LEVEL"];
  /** The runtime role's database. Only `policy: "session"` routes reach it through the guards; a test of a public route passes one that refuses any use. */
  database: Database;
  session: SessionSettings;
  /** The one origin the browser may send (ADR 0013 D3), from APP_BASE_URL. */
  appOrigin: string;
  /** The secret of the rate limiter's keyed hash (RATE_LIMIT_KEY_SECRET). */
  rateLimitKey: string;
  /**
   * Whether public sign-up is open (SIGNUP_ENABLED, ADR 0016 D4; going-public stop 2). Off: `POST /auth/sign-up` is not registered, so
   * it answers the generic 404, and `GET /auth/options` says `signUp: false`. Registering through an invitation is not affected.
   */
  signUp: boolean;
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
   * Route plugins registered INSIDE the organization group, so the membership hook covers them (authorization foundation stop
   * 2). The production organization routes are registered by this function itself; this seam lets a test add organization
   * routes to the REAL app, like `plugins`, and main.ts cannot pass it (tools/test/api-wiring.test.ts pins the exact call).
   */
  organizationPlugins?: readonly FastifyPluginAsync[];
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
 * The route policy and the request guards are installed before any route (note N67), so a route without a declared policy cannot be
 * added and the guards also cover the generic 404. There is no CORS plugin: the browser sees one origin.
 */
export function buildApp(options: BuildAppOptions): FastifyInstance {
  const app = Fastify({
    trustProxy: trustProxyFor(options.trustProxyHops),
    // Fastify's default is a sequential counter (`req-1`), which tells a client how many requests the server has handled. A random id
    // depends on nothing about the request or the account (note N218). No client can choose it: `requestIdHeader` stays off.
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    logger: {
      ...createLoggerOptions(options.logLevel, options.rateLimitKey),
      ...(options.logStream ? { stream: options.logStream } : {}),
    },
  });

  // Before anything reads it: the limiter, and the log line of every request (going-public stop 5b, N447).
  installClientAddress(app, (options.trustProxyHops ?? 0) >= 1);
  installRoutePolicy(app);
  installSecurityHeaders(app);
  void app.register(fastifyCookie);
  installRequestGuards(app, {
    database: options.database,
    session: options.session,
    appOrigin: options.appOrigin,
  });
  installRateLimiter(app, { database: options.database, keySecret: options.rateLimitKey });
  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);

  // Liveness only: the process is up and can answer. No database, no body to validate.
  app.get("/health", { config: { policy: "public" } }, async (_request, reply) => {
    void reply.header("cache-control", "no-store");
    return healthResponseSchema.parse({ status: "ok" });
  });

  void app.register(
    authRoutes({ database: options.database, session: options.session, signUp: options.signUp }),
  );
  // The routes with no organization of the orgs-and-invites step (ADR 0011 rule 7 as amended on 2026-11-24): the person's own
  // organizations, and the invitation link's preview, accept and register.
  void app.register(myOrganizationRoutes(options.database));
  void app.register(invitationLinkRoutes(options.database));

  // ADR 0011: every organization route lives in this one group, under its one prefix. The production routes come first.
  void app.register(
    organizationGroup(app, {
      database: options.database,
      routes: [
        auditEventsRoutes(options.database),
        memberRoutes(options.database),
        invitationRoutes(options.database),
        settingsRoutes(options.database),
        projectRoutes(options.database),
        ...(options.organizationPlugins ?? []),
      ],
    }),
    { prefix: ORGANIZATION_PREFIX },
  );

  for (const plugin of options.plugins ?? []) void app.register(plugin);

  return app;
}
