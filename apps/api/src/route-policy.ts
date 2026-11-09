import { RATE_LIMIT_BUCKETS, type RateLimitBucket } from "@saas/shared";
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
    /** Only a `webhook` route may say this (ADR 0013 D3), and `webhook` is refused until the Stripe step, so today no route can. */
    csrf?: "exempt";
    /** The buckets this route counts in (ADR 0013 D4), named from RATE_LIMIT_BUCKETS. */
    rateLimit?: readonly RateLimitBucket[];
  }
}

export interface RouteEntry {
  method: string;
  url: string;
  /** The declared value as it is, or undefined when the route declares none. Not narrowed: a bad value must be visible. */
  policy: unknown;
  /** `safe`: GET and HEAD, which ADR 0013 D3 does not check. `exempt`: declared, which no route can be today. `checked`: everything else. */
  csrf: "safe" | "exempt" | "checked";
  /** The buckets the route counts in; empty when it declares none. */
  rateLimit: readonly string[];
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

/**
 * Why a route's CSRF declaration is refused, or undefined when it is allowed (ADR 0013 D3). Only `policy: "webhook"` may be exempt, and
 * the policy check refuses "webhook" first, so today every exemption is refused. The text never contains the declared value.
 */
export function csrfDeclarationProblem(policy: unknown, csrf: unknown): string | undefined {
  if (csrf === undefined) return undefined;
  if (csrf !== "exempt") return 'declares a csrf setting other than "exempt"';
  return policy === "webhook"
    ? undefined
    : 'declares csrf "exempt", which only policy "webhook" may';
}

/**
 * Why a route's methods are refused, or undefined when they are allowed (the owner's decision, note N214). ADR 0013 D3 does not check
 * GET, HEAD or OPTIONS, so a route written for HEAD or OPTIONS would be a handler that runs with no CSRF check. Only the HEAD that Fastify
 * adds for a GET may exist: it is the one with a single method, on the URL of a GET already seen, sharing that GET's config object
 * (note N67). `all()` and a method list naming either are refused too.
 */
export function methodProblem(
  options: Pick<RouteOptions, "method" | "url" | "config">,
  earlier: readonly RouteOptions[],
): string | undefined {
  const methods = methodsOf(options);
  if (methods.includes("OPTIONS")) return "is registered for OPTIONS, which no route may be";
  if (!methods.includes("HEAD")) return undefined;
  const automatic =
    methods.length === 1 &&
    earlier.some(
      (route) =>
        methodsOf(route).includes("GET") &&
        route.url === options.url &&
        route.config === options.config,
    );
  return automatic
    ? undefined
    : "is registered for HEAD, which only Fastify's own HEAD for a GET may be";
}

/** Why a route's rate-limit declaration is refused, or undefined when it is allowed. The text never contains a declared name. */
export function rateLimitProblem(declared: unknown): string | undefined {
  if (declared === undefined) return undefined;
  if (!Array.isArray(declared) || declared.length === 0) {
    return "declares a rateLimit that is not a non-empty list of buckets";
  }
  if (
    declared.some((name) => typeof name !== "string" || !Object.hasOwn(RATE_LIMIT_BUCKETS, name))
  ) {
    return "names a rate-limit bucket that does not exist";
  }
  return new Set(declared).size === declared.length ? undefined : "names a rate-limit bucket twice";
}

const SAFE_ROUTE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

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
    const earlier = [...recorded];
    recorded.push(options);
    const problem =
      policyProblem(options.config?.policy) ??
      csrfDeclarationProblem(options.config?.policy, options.config?.csrf) ??
      methodProblem(options, earlier) ??
      rateLimitProblem(options.config?.rateLimit);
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
      csrf: SAFE_ROUTE_METHODS.has(method)
        ? ("safe" as const)
        : options.config?.csrf === "exempt"
          ? ("exempt" as const)
          : ("checked" as const),
      rateLimit: options.config?.rateLimit ?? [],
    })),
  );
}
