import { withOrganization, type Database } from "@saas/db";
import { renameOrganizationBodySchema, settingsResponseSchema } from "@saas/shared";
import type { FastifyPluginAsync } from "fastify";
import { errorBody } from "../errors.js";
import { badInputOrThrow, contextOf, refuse } from "./answers.js";

// The organization's settings (orgs-and-invites stop 5; ADR 0014 "Flows, routes"): read (settings:read) and rename (settings:update), which
// records organization.settings_changed {changed: ["name"]} (ADR 0010 rule 14: which setting changed, never its value).

export function settingsRoutes(database: Database): FastifyPluginAsync {
  return async (group) => {
    group.get(
      "/settings",
      { config: { policy: "organization", permission: "settings:read" } },
      async (request, reply) => {
        const context = contextOf(request.organization);
        const organization = await withOrganization(database, context, (scope) =>
          scope.organization.get(),
        );
        if (organization === null) return refuse(request, reply, "not_found");
        return settingsResponseSchema.parse({ name: organization.name });
      },
    );

    group.patch(
      "/settings",
      {
        config: {
          policy: "organization",
          permission: "settings:update",
          rateLimit: ["demo-write"],
        },
      },
      async (request, reply) => {
        const body = renameOrganizationBodySchema.safeParse(request.body);
        if (!body.success) return reply.code(400).send(errorBody(400, request.id));
        const context = contextOf(request.organization);
        try {
          const result = await withOrganization(database, context, (scope) =>
            scope.organization.rename(body.data, { correlationId: request.id }),
          );
          return result.ok ? reply.code(204).send() : refuse(request, reply, result.reason);
        } catch (error) {
          return badInputOrThrow(error, request, reply);
        }
      },
    );
  };
}
