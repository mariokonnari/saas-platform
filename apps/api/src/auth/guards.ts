import { timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { sha256 } from "@saas/core";
import { withUnscoped, type Database } from "@saas/db";
import { CSRF_HEADER, type SessionSettings } from "@saas/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { csrfRejectedBody, errorBody } from "../errors.js";
import { clearSessionCookie, isWellFormedSessionId, sessionDigest } from "./session.js";

// The guards of every request (auth stop 3b; ADR 0013 D3, diagram 0013-request-guards.mmd). One hook, in this order, BEFORE the body is
// read:
//
//   1. CSRF layer 1, on every method except GET, HEAD and OPTIONS, public routes and the generic 404 included: `Sec-Fetch-Site`, if
//      present, must be `same-origin`; `Origin`, if present, must equal the app's origin; if BOTH are absent the request is refused; and
//      the body must be JSON. A request with no body bytes may omit Content-Type, and still goes through every other check.
//   2. The session, on `policy: "session"` and `policy: "organization"` routes only: read the cookie, hash it, ask the database. A
//      public route never reaches this line, so it never reads the session table. An organization route's membership hook runs
//      after this one (organizations/membership-hook.ts), so an organization request with no session gets this 401 first.
//      No cookie, a malformed one, an unknown, deleted or expired session: one identical 401
//      that clears the cookie. The database's clock decides expiry (`findValid`).
//   3. CSRF layer 2, on a session or organization route with a non-safe method: `X-CSRF-Token`, compared in constant time with the session's token.
//
// `preParsing` and not `onRequest`: @fastify/cookie fills `request.cookies` in its own onRequest hook, which is added when the plugin
// loads, after this hook would be. `preParsing` still runs before a single body byte is read.

export interface RequestIdentity {
  userId: string;
  /** Only for the CSRF check and for GET /auth/me. It is a secret: never log it. */
  csrfToken: string;
}

declare module "fastify" {
  interface FastifyRequest {
    /** Set on a `policy: "session"` or `"organization"` route once the session is proven; null everywhere else. */
    identity: RequestIdentity | null;
  }
}

export interface GuardOptions {
  database: Database;
  session: SessionSettings;
  appOrigin: string;
}

/** The policies whose routes need a valid session. */
const SESSION_POLICIES: ReadonlySet<unknown> = new Set(["session", "organization"]);

/** GET, HEAD and OPTIONS change nothing (a route audit holds that), so ADR 0013 D3 does not check them. */
const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

const JSON_MEDIA_TYPE = /^application\/json\s*(?:;.*)?$/i;

/** True when the request carries body bytes, or may: a chunked body's size is unknown here, so it counts as a body. */
function hasBody(headers: IncomingHttpHeaders): boolean {
  if (headers["transfer-encoding"] !== undefined) return true;
  const length = headers["content-length"];
  return length !== undefined && length !== "0";
}

function contentTypeAllowed(headers: IncomingHttpHeaders): boolean {
  const type = headers["content-type"];
  return type === undefined ? !hasBody(headers) : JSON_MEDIA_TYPE.test(type);
}

/** Why layer 1 refuses a request, as a fixed code for the log, or undefined when it passes. */
export function layerOneProblem(
  headers: IncomingHttpHeaders,
  appOrigin: string,
): "no_origin_headers" | "fetch_site" | "origin" | "content_type" | undefined {
  const fetchSite = headers["sec-fetch-site"];
  const origin = headers.origin;
  if (fetchSite === undefined && origin === undefined) return "no_origin_headers";
  if (fetchSite !== undefined && fetchSite !== "same-origin") return "fetch_site";
  if (origin !== undefined && origin !== appOrigin) return "origin";
  return contentTypeAllowed(headers) ? undefined : "content_type";
}

/** Both sides are hashed to one length first, so the comparison time says nothing about the length (ADR 0013 D3 step 4). */
export function csrfTokensEqual(presented: unknown, stored: string): boolean {
  if (typeof presented !== "string") return false;
  return timingSafeEqual(sha256(presented), sha256(stored));
}

function refuseCsrf(request: FastifyRequest, reply: FastifyReply, reason: string): FastifyReply {
  request.log.warn({ reason }, "csrf check refused a request");
  return reply.code(403).send(csrfRejectedBody(request.id));
}

/** The one 401 of a session route: whatever was wrong, the same status, body and cleared cookie. */
export function refuseSession(
  request: FastifyRequest,
  reply: FastifyReply,
  session: SessionSettings,
): FastifyReply {
  clearSessionCookie(reply, session);
  return reply.code(401).send(errorBody(401, request.id));
}

async function findIdentity(
  request: FastifyRequest,
  { database, session }: GuardOptions,
): Promise<RequestIdentity | null> {
  const rawId = request.cookies[session.cookieName];
  if (rawId === undefined || !isWellFormedSessionId(rawId)) return null;
  const found = await withUnscoped(database, (scope) =>
    scope.sessions.findValid(sessionDigest(rawId), {
      touchEverySeconds: session.touchSeconds,
      idleSeconds: session.idleSeconds,
    }),
  );
  return found === null ? null : { userId: found.userId, csrfToken: found.csrfToken };
}

export function installRequestGuards(app: FastifyInstance, options: GuardOptions): void {
  app.decorateRequest("identity", null);
  app.addHook("preParsing", async (request, reply, payload) => {
    const config = request.routeOptions.config;
    const checked = !SAFE_METHODS.has(request.method) && config?.csrf !== "exempt";
    if (checked) {
      const problem = layerOneProblem(request.headers, options.appOrigin);
      if (problem !== undefined) return refuseCsrf(request, reply, problem);
    }
    if (SESSION_POLICIES.has(config?.policy)) {
      const identity = await findIdentity(request, options);
      if (identity === null) return refuseSession(request, reply, options.session);
      if (checked && !csrfTokensEqual(request.headers[CSRF_HEADER], identity.csrfToken)) {
        return refuseCsrf(request, reply, "token");
      }
      request.identity = identity;
    }
    return payload;
  });
}
