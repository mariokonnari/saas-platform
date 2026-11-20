import { DataError, withOrganization, type AuditListOptions, type Database } from "@saas/db";
import { auditEventsQuerySchema, auditEventsResponseSchema } from "@saas/shared";
import type { FastifyPluginAsync } from "fastify";
import { errorBody } from "../errors.js";

// The organization's audit log, read (authorization foundation stop 3; the owner's decision D1, note N297; the landing row
// "The audit query route"; ADR 0010 "Reading the log", ADR 0011 rules 1 to 5). Think of a ledger kept at reception: the
// desk (the group's hook) has already checked that you belong to this organization and that your role may open the ledger
// (`audit:read`: owners and admins). This handler only turns the page you asked for and hands it over.
//
// Read it for four rules:
//   1. THE ORGANIZATION COMES FROM THE CONTEXT, NEVER FROM THE REQUEST. The hook built `request.organization` from the
//      membership row of the path's id; nothing in the query string can name another organization (the schema refuses an
//      unknown parameter, and the data layer refuses an unknown option).
//   2. THE QUERY STRING IS THE OPTIONS, ONE TO ONE (packages/shared/src/audit-api.ts). A value the schema refuses and a value
//      only the data layer refuses (`INVALID_INPUT`: 30 February, a cursor it could not have made) get the SAME 400 body,
//      the generic one, which names no parameter and no value.
//   3. THE READ IS ALONE IN ITS OWN SHORT TRANSACTION. One `withOrganization` holding one `scope.audit.list` and nothing
//      else, and it has COMMITTED before the answer is sent: an open read holds ACCESS SHARE on the audit tables, so a
//      maintenance run that has work would wait for it (note N274). A test holds the COMMIT on the wire and sees no answer
//      until it is let through.
//   4. NO LOG LINE NAMES A PERSON. The page holds the actors' and targets' email addresses and names (that is what the log is
//      for); this file logs nothing, and a failure leaves as a fixed message. A test reads the child's log for run-time
//      sentinels.
// `Cache-Control: no-store` is forced on every response under /organizations by security-headers.ts.

export function auditEventsRoutes(database: Database): FastifyPluginAsync {
  return async (group) => {
    group.get(
      "/audit-events",
      { config: { policy: "organization", permission: "audit:read" } },
      async (request, reply) => {
        const query = auditEventsQuerySchema.safeParse(request.query);
        if (!query.success) return reply.code(400).send(errorBody(400, request.id));
        const context = request.organization;
        // The group's hook sets the context before any handler runs; reaching here without one is a bug in the hooks.
        if (context === null) throw new Error("an organization route ran without its context");

        // One to one: each parameter given becomes the option of the same name; one left out stays left out.
        const { limit, cursor, action, actorUserId, occurredFrom, occurredBefore } = query.data;
        const options: AuditListOptions = {
          ...(limit === undefined ? {} : { limit }),
          ...(cursor === undefined ? {} : { cursor }),
          ...(action === undefined ? {} : { action }),
          ...(actorUserId === undefined ? {} : { actorUserId }),
          ...(occurredFrom === undefined ? {} : { occurredFrom }),
          ...(occurredBefore === undefined ? {} : { occurredBefore }),
        };

        let page;
        try {
          page = await withOrganization(database, context, (scope) => scope.audit.list(options));
        } catch (error) {
          if (error instanceof DataError && error.code === "INVALID_INPUT") {
            return reply.code(400).send(errorBody(400, request.id));
          }
          throw error;
        }
        // The answer is exactly the published shape: a field the data layer might add later is not sent by accident.
        const body = auditEventsResponseSchema.safeParse(page);
        if (!body.success) throw new Error("an audit page did not match its response schema");
        return body.data;
      },
    );
  };
}
