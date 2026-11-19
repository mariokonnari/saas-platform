import { verifyMembership, type Database, type VerifiedContext } from "@saas/db";
import { authorize, holdsAtSomeScope, type OwnedResource } from "@saas/shared";
import type { FastifyReply, FastifyRequest, preParsingAsyncHookHandler } from "fastify";
import { errorBody } from "../errors.js";

// The door of every organization route (ADR 0011 rules 2 to 4, its amendment of 2026-11-19; ADR 0004 rule 1; decisions D2, D4
// and D5 of the authorization foundation, note N297). Think of a building's reception: the root guards already checked your
// badge (the session); this desk asks ONE question, "is this person a member of this organization?", and either gives you a
// visitor pass for this visit only, or tells you the floor does not exist. Then it reads the sign on the door you asked for (the
// route's permission) and lets you in or says "not for you".
//
// One `preParsing` hook of the organization group, in this order:
//   1. the root guards have run (CSRF, then the session: a request with no session never reaches this line, so the 401 comes
//      first and no membership statement runs);
//   2. `verifyMembership` ONCE, with the session's user and the path's id. An unknown organization and a non-member both run
//      exactly one membership statement and get the same 404 as an unknown route; a malformed id runs none and gets the same 404;
//   3. the permission of the route: `authorize(context, permission)`, or, on a route that declares `ownership: "resource"`,
//      `holdsAtSomeScope(role, permission)`, because `authorize` with no resource refuses an `:own` permission to every role
//      (ADR 0004 rule 3). A member without it gets ONE fixed 403 body that never names the permission (D4);
//   4. the context is set on the REQUEST and nowhere else, so it lives exactly as long as the request (landing row "A
//      VerifiedContext lives for one request"; a scan in tools enforces it), and the next request asks the database again.
// `preParsing` and not `onRequest` (D2, R2 of note N296): the session is resolved in a root `preParsing` hook, because
// @fastify/cookie fills the cookies in its own `onRequest` hook. `preParsing` still runs before a single body byte is read, and
// this hook never reads the payload stream: it returns it untouched (a test holds the body back and gets the 404 anyway).
//
// This file is the ONLY caller of `verifyMembership` outside packages/db and the tests (register row 23; tools scan).

declare module "fastify" {
  interface FastifyRequest {
    /** Set by the organization group's hook, for this request only. Null on every route outside the group. */
    organization: VerifiedContext | null;
  }
}

/** Requests whose own-scoped route has asked about its resource. Module-private, so nothing else can mark one. */
const resourceChecked = new WeakSet<FastifyRequest>();

/** Why the hook refused, as a fixed code for the log. Never sent to the client. */
type Refusal = "not_a_member" | "permission";

function refuse(
  request: FastifyRequest,
  reply: FastifyReply,
  status: 403 | 404,
  reason: Refusal,
): FastifyReply {
  request.log.info({ reason }, "organization request refused");
  return reply.code(status).send(errorBody(status, request.id));
}

/** The hook, bound to the runtime database. */
export function membershipHook(database: Database): preParsingAsyncHookHandler {
  return async function verifyOrganizationMembership(request, reply, payload) {
    const identity = request.identity;
    // The root guard refuses an organization route without a session before this hook runs. Reaching here without one is a
    // bug in the order of the hooks, so it fails loudly (a 500 from the error handler) rather than guessing.
    if (identity === null) throw new Error("the organization hook ran without a session");
    const raw = (request.params as { organizationId?: unknown }).organizationId;
    const context = await verifyMembership(
      database,
      identity.userId,
      typeof raw === "string" ? raw : "",
    );
    if (context === null) return refuse(request, reply, 404, "not_a_member");

    const { permission, ownership } = request.routeOptions.config;
    if (permission === undefined) throw new Error("an organization route without a permission");
    const allowed =
      ownership === "resource"
        ? holdsAtSomeScope(context.role, permission)
        : authorize(context, permission);
    if (!allowed) return refuse(request, reply, 403, "permission");

    request.organization = context;
    return payload;
  };
}

/**
 * The one way the handler of an own-scoped route decides (decision D5): `authorize(context, the route's permission, resource)`
 * with the resource it loaded. It also records that the question was asked; the group's `onSend` turns a success of an
 * own-scoped route that never asked into a 500 (`ownershipGuard`). Throws on a route that does not declare ownership.
 */
export function authorizeOwnedResource(request: FastifyRequest, resource: OwnedResource): boolean {
  const { permission, ownership } = request.routeOptions.config;
  const context = request.organization;
  if (ownership !== "resource" || permission === undefined || context === null) {
    throw new Error(
      "authorizeOwnedResource is only for an organization route that declares ownership",
    );
  }
  resourceChecked.add(request);
  return authorize(context, permission, resource);
}

/**
 * The group's `onSend`: an own-scoped route that answers with a success without having called `authorizeOwnedResource` gets a
 * 500 instead, so a handler that forgets the resource check fails closed (decision D5). STATED LIMIT: it proves that the
 * question was asked, not that the right resource was passed, and it acts on the answer, after the handler ran: a handler
 * that writes must ask before it writes, which the tests of each such route show.
 */
export async function ownershipGuard(
  request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown,
): Promise<unknown> {
  if (request.routeOptions.config?.ownership !== "resource") return payload;
  if (reply.statusCode >= 400 || resourceChecked.has(request)) return payload;
  request.log.error(
    { reason: "ownership_unchecked" },
    "an own-scoped route answered without checking its resource",
  );
  void reply.code(500);
  return JSON.stringify(errorBody(500, request.id));
}
