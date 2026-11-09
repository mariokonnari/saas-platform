import { withUnscoped, type Database } from "@saas/db";
import { authMeQuerySchema, authMeResponseSchema, type SessionSettings } from "@saas/shared";
import type { FastifyPluginAsync } from "fastify";
import { errorBody } from "../errors.js";
import { refuseSession } from "./guards.js";

// The auth routes (auth stop 3b: only GET /auth/me; the flows are stop 5). An `async` plugin, as the route policy requires (note N67).

export function authRoutes(options: {
  database: Database;
  session: SessionSettings;
}): FastifyPluginAsync {
  return async (scope) => {
    scope.get("/auth/me", { config: { policy: "session" } }, async (request, reply) => {
      if (!authMeQuerySchema.safeParse(request.query).success) {
        return reply.code(400).send(errorBody(400, request.id));
      }
      const identity = request.identity;
      if (identity === null) return refuseSession(request, reply, options.session);
      const user = await withUnscoped(options.database, (unscoped) =>
        unscoped.users.findById(identity.userId),
      );
      // The session row cascades with the user, so this is the moment between the two reads.
      if (user === null) return refuseSession(request, reply, options.session);
      return authMeResponseSchema.parse({
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null,
        },
        csrfToken: identity.csrfToken,
      });
    });
  };
}
