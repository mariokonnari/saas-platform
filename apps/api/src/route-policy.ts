import type { FastifyInstance, RouteOptions } from "fastify";

// The route policy minimum (auth stop 3a; ADR 0013 "Route policy minimum"; the mechanism was shown in the spike, note N67).
//
// Every route declares `config: { policy: "public" | "session" }`:
//   public    reachable without a session (health, the auth entry points).
//   session   needs a valid session. The session check itself is built in stop 3b; until then the declaration is what a test and
//             a reviewer can read.
//   webhook   RESERVED for the Stripe step. It is refused here, so no route can claim the one policy that is later allowed to
//             skip the CSRF check before the code that makes that safe exists.
// A route with no policy, or with a value that is not one of these, is refused when it is registered: the hook throws, and the
// route is not served. The full registry and the organization policies belong to the authorization foundation, which extends this.

export const ROUTE_POLICIES = ["public", "session"] as const;
export type RoutePolicy = (typeof ROUTE_POLICIES)[number];

declare module "fastify" {
  interface FastifyContextConfig {
    policy?: RoutePolicy;
  }
}

export interface RouteEntry {
  method: string;
  url: string;
  /** The declared value as it is, or undefined when the route declares none. Not narrowed: a bad value must be visible. */
  policy: unknown;
}

const methodsOf = (options: Pick<RouteOptions, "method">): string[] =>
  Array.isArray(options.method) ? [...options.method] : [options.method];

/** The method or methods and the full URL, including the prefix of a plugin. Never a value from the route's config. */
function describeRoute(options: Pick<RouteOptions, "method" | "url">): string {
  return `${methodsOf(options).join(",")} ${options.url}`;
}

/** Why a declared policy is refused, or undefined when it is allowed. The text never contains the declared value. */
export function policyProblem(value: unknown): string | undefined {
  if (value === undefined) return "has no declared policy";
  if (value === "webhook") {
    return 'declares the policy "webhook", which is reserved until the Stripe step';
  }
  if (typeof value === "string" && (ROUTE_POLICIES as readonly string[]).includes(value)) {
    return undefined;
  }
  return 'declares a policy that is not "public" or "session"';
}

const registries = new WeakMap<FastifyInstance, RouteOptions[]>();

/**
 * Installs the hook. It must be the first thing done to the app: a route registered before this call is never seen (note N67,
 * the negative control). Throwing here aborts the registration: at the root the throw comes out of `app.get()` itself; inside an
 * `async` plugin `app.ready()` rejects with the message. A plugin written with a callback would crash the process instead, so
 * route plugins are `async` functions.
 */
export function installRoutePolicy(app: FastifyInstance): void {
  // The options objects are kept, not copies: the root hook runs BEFORE a child scope's own onRoute hook edits `config`.
  const recorded: RouteOptions[] = [];
  registries.set(app, recorded);
  app.addHook("onRoute", (options) => {
    recorded.push(options);
    const problem = policyProblem(options.config?.policy);
    if (problem !== undefined) throw new Error(`Route ${describeRoute(options)} ${problem}`);
  });
}

/** Every route the app has registered, one entry per method (so the HEAD route Fastify adds for a GET is listed). */
export function routeTable(app: FastifyInstance): RouteEntry[] {
  const recorded = registries.get(app);
  if (recorded === undefined) throw new Error("the route policy was not installed on this app");
  return recorded.flatMap((options) =>
    methodsOf(options).map((method) => ({
      method,
      url: options.url,
      policy: options.config?.policy,
    })),
  );
}
