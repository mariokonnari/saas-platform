// THROWAWAY (runnable spike, sub-step E; assumption 37, ADR 0011). One membership check for a whole group of
// routes under /organizations/:organizationId, in a plain Fastify plugin (not fastify-plugin, which would
// break encapsulation and apply the hook everywhere). Authentication is a stub: the sessions of ADR 0003
// do not exist yet, so a test names the user in a header.
import type { FastifyInstance } from "fastify";
import { errorBody } from "../src/errors.js";
import { ORGANIZATION_PREFIX } from "./registry.js";

export type Role = "owner" | "admin" | "member" | "viewer";

/**
 * The organization a request has been verified to act on. In the real design only the pre-handler can build
 * one, and a lint rule bans casting to it (ADR 0011 rule 3); the spike builds it in one place and does not
 * build the lint rule.
 */
export interface VerifiedOrganization {
  readonly id: string;
  readonly role: Role;
  readonly __brand: "verified-organization";
}

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the SPIKE group's hook (renamed from `organization`, which the real group now declares; note N303). */
    spikeOrganization: VerifiedOrganization | null;
  }
}

export interface MembershipRow {
  userId: string;
  organizationId: string;
  role: Role;
}

/** ADR 0011: ONE lookup of the user's membership in the organization, and no separate "does it exist" query. */
export interface MembershipStore {
  find(userId: string, organizationId: string): Promise<MembershipRow | undefined>;
}

/** An in-memory store that records every call, so a test can assert there was exactly one per request. */
export function createMembershipStub(rows: MembershipRow[]) {
  const calls: Array<{ userId: string; organizationId: string }> = [];
  const store: MembershipStore = {
    find(userId, organizationId) {
      calls.push({ userId, organizationId });
      return Promise.resolve(
        rows.find((row) => row.userId === userId && row.organizationId === organizationId),
      );
    },
  };
  return { store, calls };
}

export interface OrganizationGroupOptions {
  memberships: MembershipStore;
  /**
   * The lifecycle stage of the hook. "onRequest" runs before the body is parsed and validated. "preHandler"
   * is the stage the name suggests and runs after, which the spike shows is too late.
   */
  stage?: "onRequest" | "preHandler";
}

/**
 * Registers `routes` inside a child scope under the organization prefix. The scope's hook verifies the
 * membership; its own onRoute hook marks every route as organization-scoped and refuses a route whose policy
 * is not an organization policy.
 */
export function registerOrganizationRoutes(
  app: FastifyInstance,
  { memberships, stage = "onRequest" }: OrganizationGroupOptions,
  routes: (group: FastifyInstance) => void,
): void {
  void app.register(
    // An async function, not the callback style: a throw from onRoute inside a callback-style plugin is an
    // uncaught exception (the process dies), while here it makes app.ready() reject, which a test can see.
    async (group) => {
      group.addHook("onRoute", (options) => {
        if (options.config?.spikePolicy?.kind !== "organization") {
          throw new Error(
            `Route ${String(options.method)} ${options.url} is in the organization group but has no organization policy`,
          );
        }
        options.config = { ...options.config, viaOrganizationGroup: true };
      });

      group.addHook(stage, async function verifyOrganizationMembership(request, reply) {
        const userId = request.headers["x-test-user"];
        if (typeof userId !== "string" || userId === "") {
          return reply.code(401).send(errorBody(401, request.id));
        }
        const { organizationId } = request.params as { organizationId: string };
        const membership = await memberships.find(userId, organizationId);
        // One code path for a non-member and for an organization that does not exist: the store cannot tell
        // them apart, and nothing here asks it to.
        if (membership === undefined) return reply.code(404).send(errorBody(404, request.id));
        // Built from the membership row, never from the raw path parameter.
        request.spikeOrganization = {
          id: membership.organizationId,
          role: membership.role,
          __brand: "verified-organization",
        };
      });

      routes(group);
    },
    { prefix: ORGANIZATION_PREFIX },
  );
}
