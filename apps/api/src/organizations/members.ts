import { withOrganization, type Database } from "@saas/db";
import {
  changeRoleBodySchema,
  memberListView,
  membersResponseSchema,
  membershipResponseSchema,
  membershipView,
  userIdParamsSchema,
} from "@saas/shared";
import type { FastifyPluginAsync } from "fastify";
import { errorBody } from "../errors.js";
import { badInputOrThrow, contextOf, refuse } from "./answers.js";

// The caller's membership and the organization's members (orgs-and-invites stop 5; ADR 0014 "Flows, routes"; ADR 0002 rules 4 and 7 to 9;
// ADR 0004 and its amendment of 2026-11-24, D10 and D13). The group's hook has checked the session, the membership and the route's ONE
// permission; each handler runs one transaction of the organization scope and turns its result into HTTP through answers.ts.
//
// No file of apps/*/src reads a role (the guard of tools/src/policy/authorization-reach.ts): the responses are built by the view builders
// of packages/shared, and the role of a role change is the parsed body, handed whole to the data layer (the owner's decision, N365).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function memberRoutes(database: Database): FastifyPluginAsync {
  return async (group) => {
    // The caller's own role and the permissions authorize grants it (D10: every role). Nothing is read from the database: the context
    // is the membership row the hook read for this request.
    group.get(
      "/membership",
      { config: { policy: "organization", permission: "organization:read" } },
      async (request) =>
        membershipResponseSchema.parse(membershipView(contextOf(request.organization))),
    );

    // The member list: user id, name, role and joined date for every member; the address only for a role holding member:read_email
    // (D13), decided by authorize in memberListView, never by a role name.
    group.get(
      "/members",
      { config: { policy: "organization", permission: "member:read" } },
      async (request) => {
        const context = contextOf(request.organization);
        const members = await withOrganization(database, context, (scope) =>
          scope.memberships.list(),
        );
        return membersResponseSchema.parse({ members: memberListView(members, context) });
      },
    );

    group.patch(
      "/members/:userId",
      {
        config: {
          policy: "organization",
          permission: "member:update_role",
          rateLimit: ["demo-write"],
        },
      },
      async (request, reply) => {
        const params = userIdParamsSchema.safeParse(request.params);
        const body = changeRoleBodySchema.safeParse(request.body);
        if (!body.success) return reply.code(400).send(errorBody(400, request.id));
        if (!params.success || !UUID.test(params.data.userId))
          return refuse(request, reply, "not_found");
        const context = contextOf(request.organization);
        try {
          const result = await withOrganization(database, context, (scope) =>
            scope.memberships.changeRole(params.data.userId, body.data, {
              correlationId: request.id,
            }),
          );
          return result.ok ? reply.code(204).send() : refuse(request, reply, result.reason);
        } catch (error) {
          return badInputOrThrow(error, request, reply);
        }
      },
    );

    group.delete(
      "/members/:userId",
      {
        config: { policy: "organization", permission: "member:remove", rateLimit: ["demo-write"] },
      },
      async (request, reply) => {
        const params = userIdParamsSchema.safeParse(request.params);
        if (!params.success || !UUID.test(params.data.userId))
          return refuse(request, reply, "not_found");
        const context = contextOf(request.organization);
        const result = await withOrganization(database, context, (scope) =>
          scope.memberships.remove(params.data.userId, { correlationId: request.id }),
        );
        return result.ok ? reply.code(204).send() : refuse(request, reply, result.reason);
      },
    );

    // Leaving (member:leave, every role): the caller's own membership; the last owner cannot (409 last_owner, D11's stated limit).
    group.delete(
      "/membership",
      { config: { policy: "organization", permission: "member:leave", rateLimit: ["demo-write"] } },
      async (request, reply) => {
        const context = contextOf(request.organization);
        const result = await withOrganization(database, context, (scope) =>
          scope.memberships.leave({ correlationId: request.id }),
        );
        return result.ok ? reply.code(204).send() : refuse(request, reply, result.reason);
      },
    );
  };
}
