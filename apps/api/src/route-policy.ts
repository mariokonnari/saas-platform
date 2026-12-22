import {
  PERMISSIONS,
  RATE_LIMIT_BUCKETS,
  type Permission,
  type RateLimitBucket,
} from "@saas/shared";
import type { FastifyInstance, RouteOptions } from "fastify";

// The route registry (auth stop 3a, ADR 0013 "Route policy minimum"; extended in the authorization foundation's stop 2,
// ADR 0011 rules 1, 5 and 7 and its amendment of 2026-11-19; the mechanism was shown in the spike, note N67).
//
// Every route declares `config: { policy }`:
//   public        reachable without a session (health, the auth entry points).
//   session       needs a valid session, and has no organization (ADR 0011 rule 7: the explicit list at the end of this file).
//   organization  under /organizations/:organizationId, registered inside the organization group, with ONE `permission` of
//                 the matrix; the group's hook checks the membership, then the permission, after the session and before a
//                 body byte is read (organizations/membership-hook.ts). `ownership: "resource"` marks a route whose
//                 permission is own-scoped: the hook admits a role that may hold it at some scope, and the handler decides
//                 with the resource it loaded (decision D5).
//   webhook       RESERVED for the Stripe step. It is refused here, so no route can claim the one policy that is later allowed
//                 to skip the CSRF check before the code that makes that safe exists.
// A route whose declaration is refused is not served: the hook throws, at the root out of the registering call, inside an
// `async` plugin out of `app.ready()`. Every message names the method and the URL and never a declared value.

export const ROUTE_POLICIES = ["public", "session", "organization"] as const;
export type RoutePolicy = (typeof ROUTE_POLICIES)[number];

/** The one prefix of organization-scoped routes (ADR 0011 rule 1). */
export const ORGANIZATION_PREFIX = "/organizations/:organizationId";

/** The only value of `ownership`: the handler loads the resource and decides with `authorize(context, permission, row)`. */
export const OWNERSHIP_VALUES = ["resource"] as const;
export type Ownership = (typeof OWNERSHIP_VALUES)[number];

declare module "fastify" {
  interface FastifyContextConfig {
    policy?: RoutePolicy;
    /** The one permission of an `organization` route (and of no other policy). */
    permission?: Permission;
    /** Only on an `organization` route whose permission is own-scoped: the handler decides with the loaded resource. */
    ownership?: Ownership;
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
  /** The declared permission as it is, or undefined. */
  permission: unknown;
  /** The declared ownership as it is, or undefined. */
  ownership: unknown;
  /** True when the route was registered inside the organization group, so its membership hook runs. */
  inOrganizationGroup: boolean;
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
  return 'declares a policy that is not "public", "session" or "organization"';
}

/** True for the organization prefix and every URL below it. */
export function isUnderOrganizationPrefix(url: string): boolean {
  return url === ORGANIZATION_PREFIX || url.startsWith(`${ORGANIZATION_PREFIX}/`);
}

const OWN_SUFFIX = ":own";

/**
 * Why an organization declaration is refused, or undefined when it is allowed (ADR 0011 rules 1 and 5, the reverse check of
 * its confirmed defaults; decisions D4 and D5). `inGroup` says whether the route is registered inside the organization group.
 * The text never contains a declared value.
 */
export function organizationProblem(
  options: Pick<RouteOptions, "url" | "config">,
  inGroup: boolean,
): string | undefined {
  const { policy, permission, ownership } = options.config ?? {};
  const underPrefix = isUnderOrganizationPrefix(options.url);

  if (policy !== "organization") {
    if (permission !== undefined)
      return 'declares a permission, which only policy "organization" may';
    if (ownership !== undefined) return 'declares ownership, which only policy "organization" may';
    if (underPrefix) {
      return `is under ${ORGANIZATION_PREFIX} but does not declare policy "organization"`;
    }
    if (options.url.startsWith("/organizations/")) {
      return `is under /organizations/ but not under ${ORGANIZATION_PREFIX}, the one organization prefix`;
    }
    if (inGroup) return 'is in the organization group but does not declare policy "organization"';
    return undefined;
  }

  if (!underPrefix) return `declares policy "organization" but is not under ${ORGANIZATION_PREFIX}`;
  if (!inGroup) {
    return 'declares policy "organization" but is not registered inside the organization group, so no membership check would run';
  }
  if (permission === undefined) return 'declares policy "organization" without a permission';
  if (typeof permission !== "string" || !(PERMISSIONS as readonly string[]).includes(permission)) {
    return "declares a permission that is not in the matrix";
  }
  const ownScoped = permission.endsWith(OWN_SUFFIX);
  if (ownership === undefined) {
    return ownScoped
      ? 'declares an own-scoped permission without ownership "resource": authorize would refuse every role before the resource is loaded'
      : undefined;
  }
  if (!(OWNERSHIP_VALUES as readonly unknown[]).includes(ownership)) {
    return 'declares an ownership other than "resource"';
  }
  return ownScoped ? undefined : "declares ownership with a permission that is not own-scoped";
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
  // The global bucket (the demo's daily cap) is counted by POST /demo's handler, after the address buckets and the storage fuse; in the
  // hook, every refused request would take one of the day's places (going-public stop 6.2, N451).
  if (declared.some((name: RateLimitBucket) => RATE_LIMIT_BUCKETS[name].key === "global")) {
    return "declares the global bucket, which only POST /demo's handler counts";
  }
  return new Set(declared).size === declared.length ? undefined : "names a rate-limit bucket twice";
}

const SAFE_ROUTE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

const registries = new WeakMap<FastifyInstance, RouteOptions[]>();

/** The organization group of each app, set by `markOrganizationGroup`, and which recorded routes were registered inside it. */
const groups = new WeakMap<FastifyInstance, FastifyInstance>();
const inGroupRoutes = new WeakSet<RouteOptions>();

/**
 * Called by the organization group with its own scope; one group per app. `onRoute` hooks run with `this` set to the instance
 * the route is registered on, and Fastify makes a child scope with `Object.create(parent)` (5.12.7: lib/route.js and
 * lib/plugin-override.js), so "inside the group" is the group itself or any scope below it. A test pins both facts.
 */
export function markOrganizationGroup(root: FastifyInstance, group: FastifyInstance): void {
  if (groups.has(root)) throw new Error("the organization group is registered twice");
  groups.set(root, group);
}

function insideGroup(root: FastifyInstance, scope: FastifyInstance): boolean {
  const group = groups.get(root);
  return (
    group !== undefined && (scope === group || Object.prototype.isPrototypeOf.call(group, scope))
  );
}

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
  app.addHook("onRoute", function checkRoute(this: FastifyInstance, options) {
    const earlier = [...recorded];
    recorded.push(options);
    const inGroup = insideGroup(app, this);
    if (inGroup) inGroupRoutes.add(options);
    const problem =
      policyProblem(options.config?.policy) ??
      organizationProblem(options, inGroup) ??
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
      permission: options.config?.permission,
      ownership: options.config?.ownership,
      inOrganizationGroup: inGroupRoutes.has(options),
    })),
  );
}

/**
 * ADR 0011 rule 7: the routes with no organization, kept on an explicit list, so adding one is a deliberate change. Each entry
 * names the purpose of rule 7 it falls under. A test diffs the real app's route table against this list, both ways
 * (apps/api/test/route-policy.test.ts). Two entries are NOT among the purposes rule 7 names; the ADR 0011 amendment of
 * 2026-11-19 adds them: `/health` (liveness, no data) and change-password (the caller's own account, ADR 0013).
 */
export const NO_ORGANIZATION_ROUTES: Readonly<Record<string, string>> = {
  "GET /health": "liveness (the ADR 0011 amendment of 2026-11-19)",
  "HEAD /health": "liveness (the ADR 0011 amendment of 2026-11-19)",
  "POST /auth/sign-up": "sign-up",
  // Going-public stop 2 (the ADR 0011 amendment of 2026-12-07): whether public sign-up is open, read by the web before it shows a link.
  // No data and no database. With SIGNUP_ENABLED false the real app has no POST /auth/sign-up; this list is then a superset, and the
  // test of the closed app (apps/api/test/sign-up-setting.test.ts) shows the one route missing.
  "GET /auth/options": "whether sign-up is open (the ADR 0011 amendment of 2026-12-07)",
  "HEAD /auth/options": "whether sign-up is open (the ADR 0011 amendment of 2026-12-07)",
  "POST /auth/verify": "email verification",
  "POST /auth/resend-verification": "email verification",
  "POST /auth/login": "login",
  "POST /auth/logout": "logout",
  "POST /auth/logout-all": "logout",
  "GET /auth/me": "the current user",
  "HEAD /auth/me": "the current user",
  "POST /auth/forgot-password": "password reset",
  "POST /auth/reset-password": "password reset",
  "POST /auth/change-password": "the caller's own account (the ADR 0011 amendment of 2026-11-19)",
  // The orgs-and-invites step (the ADR 0011 amendment of 2026-11-24; ADR 0014 "Flows, routes").
  "GET /organizations": "list my organizations",
  "HEAD /organizations": "list my organizations",
  "POST /organizations": "create an organization",
  "POST /invitations/preview":
    "an invitation link, before any session (the ADR 0011 amendment of 2026-11-24)",
  "POST /invitations/accept": "accept an invitation",
  "POST /invitations/register":
    "an invitation link, before any session (the ADR 0011 amendment of 2026-11-24)",
  // Going-public stop 6.2 (the ADR 0011 amendment of 2026-12-22; ADR 0016's amendment of 2026-12-22, C1 B): a demo is made before the
  // visitor has an organization, and "View as" acts on the caller's OWN demo, which the data layer finds from the caller's user id, never
  // from the request. Registered only when DEMO_ENABLED is on, so with it off this list is a superset (apps/api/test/demo-setting.test.ts).
  "POST /demo": "start a demo, before any organization (the ADR 0011 amendment of 2026-12-22)",
  "POST /demo/switch":
    "View as, within the caller's own demo (the ADR 0011 amendment of 2026-12-22)",
};
