// THROWAWAY (runnable spike, step c, sub-step E; assumptions 14 and 37). The route registry: a root
// `onRoute` hook that records every route and refuses a route with no declared policy. Not product code:
// the real registry is built in the authorization foundation, from what this spike showed.
import type { FastifyInstance, RouteOptions } from "fastify";

/** ADR 0004 and ADR 0011: a route is public, authenticated with no organization, or organization-scoped. */
export type RoutePolicy =
  | { kind: "public"; auth?: "stripe-signature" }
  | { kind: "authenticated" }
  | { kind: "organization"; permission: string };

declare module "fastify" {
  interface FastifyContextConfig {
    spikePolicy?: RoutePolicy;
    /** Set only by registerOrganizationRoutes: the route went through the group that holds the membership hook. */
    viaOrganizationGroup?: boolean;
  }
}

export const ORGANIZATION_PREFIX = "/organizations/:organizationId";

/** Methods a route may use. OPTIONS, TRACE and QUERY appear when a route is registered with `all()`. */
export const ALLOWED_METHODS: readonly string[] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];

export interface RouteEntry {
  method: string;
  url: string;
  policy: RoutePolicy | undefined;
  viaOrganizationGroup: boolean;
}

function isPolicy(value: unknown): value is RoutePolicy {
  if (typeof value !== "object" || value === null) return false;
  const policy = value as { kind?: unknown; permission?: unknown };
  if (policy.kind === "public" || policy.kind === "authenticated") return true;
  return (
    policy.kind === "organization" &&
    typeof policy.permission === "string" &&
    policy.permission !== ""
  );
}

const methodsOf = (options: Pick<RouteOptions, "method">): string[] =>
  Array.isArray(options.method) ? [...options.method] : [options.method];

/** What a thrown error says: the method or methods, and the full URL including any prefix. */
export function describeRoute(options: Pick<RouteOptions, "method" | "url">): string {
  return `${methodsOf(options).join(",")} ${options.url}`;
}

export interface RegistryOptions {
  /** Throw in the hook for a route with no declared policy. Off only for the control that shows what then catches it. */
  throwOnMissingPolicy: boolean;
}

export function createRouteRegistry({ throwOnMissingPolicy }: RegistryOptions) {
  // The options objects themselves are kept, not copies: the root hook runs BEFORE a child scope's own
  // onRoute hook edits `config`, so the group's marker is only visible when the entries are read later.
  const recorded: RouteOptions[] = [];
  return {
    hook(options: RouteOptions): void {
      recorded.push(options);
      if (throwOnMissingPolicy && !isPolicy(options.config?.spikePolicy)) {
        throw new Error(`Route ${describeRoute(options)} has no declared policy`);
      }
    },
    /** One entry per method, so a method array and the HEAD route Fastify adds for a GET each appear. */
    entries(): RouteEntry[] {
      return recorded.flatMap((options) =>
        methodsOf(options).map((method) => ({
          method,
          url: options.url,
          policy: isPolicy(options.config?.spikePolicy) ? options.config.spikePolicy : undefined,
          viaOrganizationGroup: options.config?.viaOrganizationGroup === true,
        })),
      );
    },
  };
}

/** Installs the registry first. A route registered before this call is never seen. */
export function installRouteRegistry(app: FastifyInstance, options: RegistryOptions) {
  const registry = createRouteRegistry(options);
  app.addHook("onRoute", registry.hook);
  return registry;
}

/** What CI would fail on. An empty list means the route table is consistent. */
export function registryProblems(entries: RouteEntry[]): string[] {
  const problems: string[] = [];
  for (const entry of entries) {
    const route = `${entry.method} ${entry.url}`;
    const underPrefix = entry.url.startsWith(`${ORGANIZATION_PREFIX}/`);
    const kind = entry.policy?.kind;
    if (entry.policy === undefined) problems.push(`${route}: no declared policy`);
    if (!ALLOWED_METHODS.includes(entry.method)) {
      problems.push(`${route}: method ${entry.method} is not allowed`);
    }
    if (kind === "organization" && !underPrefix) {
      problems.push(`${route}: organization-scoped but not under the prefix`);
    }
    if (underPrefix && kind !== "organization") {
      problems.push(`${route}: under the organization prefix but not organization-scoped`);
    }
    if (kind === "organization" && !entry.viaOrganizationGroup) {
      problems.push(`${route}: organization-scoped without the group's pre-handler`);
    }
    if (kind !== "organization" && entry.viaOrganizationGroup) {
      problems.push(`${route}: in the group but not organization-scoped`);
    }
  }
  return problems.sort();
}
