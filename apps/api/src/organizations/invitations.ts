import { withOrganization, type Database } from "@saas/db";
import {
  createInvitationBodySchema,
  invitationIdParamsSchema,
  invitationResponseSchema,
  invitationsResponseSchema,
  invitationView,
} from "@saas/shared";
import type { FastifyPluginAsync } from "fastify";
import { errorBody } from "../errors.js";
import { badInputOrThrow, contextOf, refuse } from "./answers.js";

// An organization's invitations (orgs-and-invites stop 5; ADR 0014 "Flows, routes" and "Rate limits"; the data layer of stop 4a). List
// (invitation:read), create (invitation:create; 50 a day per organization and 20 an hour per actor, because each one sends an email to an
// address the caller chooses), revoke (invitation:revoke). Create's 201 is the same whether or not the address has an account (ADR 0002
// rule 5); its 409s reveal only what an admin can already see. The parsed body is handed whole to the data layer. Each invitation carries
// its role's label and `canRevoke` for the caller (stop 6b), built in packages/shared by the shared rules.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function invitationRoutes(database: Database): FastifyPluginAsync {
  return async (group) => {
    group.get(
      "/invitations",
      { config: { policy: "organization", permission: "invitation:read" } },
      async (request) => {
        const context = contextOf(request.organization);
        const rows = await withOrganization(database, context, (scope) => scope.invitations.list());
        return invitationsResponseSchema.parse({
          invitations: rows.map((row) => invitationView(row, context)),
        });
      },
    );

    group.post(
      "/invitations",
      {
        config: {
          policy: "organization",
          permission: "invitation:create",
          // Since going-public stop 6.2, also the demo's buckets: an invitation is an audited write, and a demo sends at most 10 a
          // UTC day (N450). Both count nothing for a real account.
          rateLimit: [
            "invitation-create-organization",
            "invitation-create-actor",
            "demo-write",
            "demo-invitation",
          ],
        },
      },
      async (request, reply) => {
        const body = createInvitationBodySchema.safeParse(request.body);
        if (!body.success) return reply.code(400).send(errorBody(400, request.id));
        const context = contextOf(request.organization);
        try {
          const result = await withOrganization(database, context, (scope) =>
            scope.invitations.create(body.data, { correlationId: request.id }),
          );
          if (!result.ok) return refuse(request, reply, result.reason);
          return reply
            .code(201)
            .send(invitationResponseSchema.parse(invitationView(result.invitation, context)));
        } catch (error) {
          return badInputOrThrow(error, request, reply);
        }
      },
    );

    group.delete(
      "/invitations/:invitationId",
      {
        config: {
          policy: "organization",
          permission: "invitation:revoke",
          rateLimit: ["demo-write"],
        },
      },
      async (request, reply) => {
        const params = invitationIdParamsSchema.safeParse(request.params);
        if (!params.success || !UUID.test(params.data.invitationId))
          return refuse(request, reply, "not_found");
        const context = contextOf(request.organization);
        const result = await withOrganization(database, context, (scope) =>
          scope.invitations.revoke(params.data.invitationId, { correlationId: request.id }),
        );
        return result.ok ? reply.code(204).send() : refuse(request, reply, result.reason);
      },
    );
  };
}
