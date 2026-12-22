import { withUser, type Database } from "@saas/db";
import {
  createOrganizationBodySchema,
  myOrganizationsResponseSchema,
  myOrganizationsView,
  organizationResponseSchema,
} from "@saas/shared";
import type { FastifyPluginAsync } from "fastify";
import { demoAccountBody, errorBody } from "../errors.js";
import { badInputOrThrow } from "./answers.js";

// The person's own organizations (orgs-and-invites stop 5; register rows 10 and 11; ADR 0011 rule 7 as amended on 2026-11-24): no
// organization yet, a session. Both run through withUser, bound to the session's user and to nothing a request can name: user A can
// neither list nor create into anything of user B. Creating is limited to 10 a day per user (ADR 0014 "Rate limits").
// A demo account may not create an organization (going-public stop 6.2, M12): it would be a real organization, outside the demo's
// bounds, made by a visitor with no account. The check is in the SAME transaction as the create (a demo membership never ends).

/** Identity of a session route: the guard proved it before any handler; reaching here without one is a bug in the hooks. */
const userOf = (identity: { userId: string } | null): string => {
  if (identity === null) throw new Error("a session route ran without its identity");
  return identity.userId;
};

export function myOrganizationRoutes(database: Database): FastifyPluginAsync {
  return async (app) => {
    app.get("/organizations", { config: { policy: "session" } }, async (request) => {
      const rows = await withUser(database, userOf(request.identity), (scope) =>
        scope.myOrganizations.list(),
      );
      return myOrganizationsResponseSchema.parse(myOrganizationsView(rows));
    });

    app.post(
      "/organizations",
      { config: { policy: "session", rateLimit: ["organization-create-user"] } },
      async (request, reply) => {
        const body = createOrganizationBodySchema.safeParse(request.body);
        if (!body.success) return reply.code(400).send(errorBody(400, request.id));
        try {
          const organization = await withUser(database, userOf(request.identity), async (scope) =>
            (await scope.demo.identity()) === null
              ? scope.myOrganizations.create(body.data, { correlationId: request.id })
              : null,
          );
          if (organization === null) return reply.code(403).send(demoAccountBody(request.id));
          return reply.code(201).send(
            organizationResponseSchema.parse({
              id: organization.id,
              name: organization.name,
              createdAt: organization.createdAt.toISOString(),
              updatedAt: organization.updatedAt.toISOString(),
            }),
          );
        } catch (error) {
          return badInputOrThrow(error, request, reply);
        }
      },
    );
  };
}
