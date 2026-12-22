import { hmacSha256 } from "@saas/core";
import { createDemoOrganization, withUnscoped, withUser, type Database } from "@saas/db";
import {
  RATE_LIMIT_BUCKETS,
  RATE_LIMIT_FAILURE_RETRY_SECONDS,
  demoStartResponseSchema,
  demoSwitchBodySchema,
  demoSwitchResponseSchema,
  type SessionSettings,
} from "@saas/shared";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { demoFullBody, errorBody, temporarilyUnavailableBody } from "../errors.js";
import { keyMaterial } from "../auth/rate-limit.js";
import { refuseSession } from "../auth/guards.js";
import { newCsrfToken, newSessionId, sessionDigest, setSessionCookie } from "../auth/session.js";
import type { StorageFuse } from "./storage-fuse.js";

// THE DEMO ROUTES (going-public stop 6.2; ADR 0016's amendments of 2026-12-22; brief notes N448 to N451; diagrams
// 0016-demo-access-sequence.mmd, 0016-demo-switch-flowchart.mmd and 0016-demo-storage-flowchart.mmd). Registered ONLY when DEMO_ENABLED is
// on (app.ts): otherwise both are the generic 404, with no bucket and no statement.
//
// POST /demo, a public route behind CSRF layer 1 (a POST, so a link preview or a crawler creates nothing), in this order:
//   1. the address buckets, 3 an hour and 10 a day per client address (the limiter's hook, before this handler);
//   2. THE STORAGE FUSE: above half of Neon's limit, or when the size cannot be read, the "demo is full" 429 with no time (storage-fuse.ts);
//   3. THE GLOBAL CAP, 20 demos a UTC day (the Q1 rule, N450), counted HERE in its own committed transaction (the owner's choice, N451):
//      only a request that passed 1 and 2 takes a place, so one address cannot use up the day; a creation that then fails still used its
//      place (conservative for storage). Full: the "demo is full" 429 with the time it reopens. The limiter's database failing: 503.
//   4. createDemoOrganization (register row 35): ONE transaction, the demo and the visitor's session (clamped to the demo's end).
// The smoke test's demos (6.4) take places in the same cap (F2).
//
// POST /demo/switch, a session route (CSRF layers 1 and 2), counted in the caller's demo-write bucket: the data layer's switchMember
// (register row 36) does every check; every refusal is ONE answer, the generic 404, and writes nothing.

const GLOBAL_KEY = "demo-start";

export function demoRoutes({
  database,
  session,
  rateLimitKey,
  fuse,
}: {
  database: Database;
  session: SessionSettings;
  rateLimitKey: string;
  fuse: StorageFuse;
}): FastifyPluginAsync {
  const unavailable = (request: FastifyRequest, reply: FastifyReply) =>
    reply
      .code(503)
      .header("retry-after", String(RATE_LIMIT_FAILURE_RETRY_SECONDS))
      .send(temporarilyUnavailableBody(request.id));

  /** The global cap's place for this request: null when one was taken, or when the cap reopens. Throws when the limiter cannot answer. */
  const takeGlobalPlace = async (): Promise<Date | null> => {
    const { max, windowSeconds } = RATE_LIMIT_BUCKETS["demo-start-global"];
    const hit = await withUnscoped(database, (scope) =>
      scope.rateLimits.hit({
        bucket: "demo-start-global",
        keyHash: hmacSha256(rateLimitKey, keyMaterial("global", GLOBAL_KEY)),
        windowSeconds,
      }),
    );
    return hit.count > max ? new Date(hit.windowStart.getTime() + windowSeconds * 1000) : null;
  };

  const nextSession = () => {
    const rawId = newSessionId();
    const csrfToken = newCsrfToken();
    return {
      rawId,
      input: {
        idHash: sessionDigest(rawId),
        csrfToken,
        idleSeconds: session.idleSeconds,
        absoluteSeconds: session.absoluteSeconds,
      },
    };
  };

  return async (scope) => {
    scope.post(
      "/demo",
      { config: { policy: "public", rateLimit: ["demo-start-address", "demo-start-address-day"] } },
      async (request, reply) => {
        // Nothing to say: an empty object or no body. Anything else is a 400, before the fuse or the cap.
        const body = request.body;
        if (
          body !== undefined &&
          body !== null &&
          !(typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 0)
        ) {
          return reply.code(400).send(errorBody(400, request.id));
        }
        if (await fuse.isFull(request.log)) {
          request.log.warn({ reason: "storage" }, "the demo is full");
          return reply.code(429).send(demoFullBody(request.id, null));
        }
        let reopensAt: Date | null;
        try {
          reopensAt = await takeGlobalPlace();
        } catch (error) {
          request.log.error({ err: error }, "the demo's global cap could not be read, refusing");
          return unavailable(request, reply);
        }
        if (reopensAt !== null) {
          request.log.warn({ reason: "global" }, "the demo is full");
          return reply
            .code(429)
            .header(
              "retry-after",
              String(Math.max(1, Math.ceil((reopensAt.getTime() - Date.now()) / 1000))),
            )
            .send(demoFullBody(request.id, reopensAt));
        }
        const next = nextSession();
        const demo = await createDemoOrganization(database, next.input, {
          correlationId: request.id,
        });
        setSessionCookie(reply, next.rawId, session);
        request.log.info({ organizationId: demo.organizationId }, "a demo started");
        return reply.code(201).send(
          demoStartResponseSchema.parse({
            organizationId: demo.organizationId,
            userId: demo.userId,
            expiresAt: demo.expiresAt.toISOString(),
            csrfToken: next.input.csrfToken,
          }),
        );
      },
    );

    scope.post(
      "/demo/switch",
      { config: { policy: "session", rateLimit: ["demo-write"] } },
      async (request, reply) => {
        const body = demoSwitchBodySchema.safeParse(request.body);
        if (!body.success) return reply.code(400).send(errorBody(400, request.id));
        const identity = request.identity;
        const presented = request.cookies[session.cookieName];
        if (identity === null || presented === undefined) {
          return refuseSession(request, reply, session);
        }
        const next = nextSession();
        const switched = await withUser(database, identity.userId, (user) =>
          user.demo.switchMember(
            body.data.userId,
            { current: sessionDigest(presented), next: next.input },
            { correlationId: request.id },
          ),
        );
        if (!switched.ok) {
          request.log.info({ reason: "refused" }, "a demo switch was refused");
          return reply.code(404).send(errorBody(404, request.id));
        }
        setSessionCookie(reply, next.rawId, session);
        return demoSwitchResponseSchema.parse({
          organizationId: switched.organizationId,
          userId: switched.userId,
          expiresAt: switched.expiresAt.toISOString(),
          csrfToken: next.input.csrfToken,
        });
      },
    );
  };
}
