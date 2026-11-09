import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { createLogCapture } from "../log-capture.js";
import { createMembershipStub, type MembershipRow } from "../../spike/organization-group.js";
import { buildSpikeApp, type SpikeAppOptions } from "../../spike/spike-app.js";

// Fixtures for the Fastify spike tests (sub-step E). Two organizations and three people, all fake.

export const ORG_A = "11111111-1111-4111-8111-111111111111";
export const ORG_B = "22222222-2222-4222-8222-222222222222";
/** A well-formed organization id that exists nowhere. */
export const ORG_UNKNOWN = "99999999-9999-4999-8999-999999999999";

export const MEMBERSHIPS: MembershipRow[] = [
  { userId: "alice", organizationId: ORG_A, role: "owner" },
  { userId: "bob", organizationId: ORG_A, role: "member" },
  { userId: "carol", organizationId: ORG_B, role: "owner" },
];

export const FAKE_SECRET = `whsec_${randomBytes(16).toString("hex")}`;

export function authenticatedAs(user: string): Record<string, string> {
  return { "x-test-user": user };
}

/** Builds the spike app with the fixture memberships and a log capture. It is not ready yet. */
export function buildFixtureApp(options: Partial<SpikeAppOptions> = {}) {
  const store = createMembershipStub(MEMBERSHIPS);
  const log = createLogCapture();
  const built = buildSpikeApp({
    memberships: store.store,
    stripeSecret: FAKE_SECRET,
    logStream: log.stream,
    ...options,
  });
  return { ...built, memberships: store, log };
}

/** What a response says, without the request id (which is different for every request by design). */
export function comparable(response: {
  statusCode: number;
  body: string;
  headers: Record<string, unknown>;
}) {
  const body = JSON.parse(response.body) as { requestId?: string };
  const { requestId: _requestId, ...rest } = body;
  return {
    status: response.statusCode,
    body: rest,
    contentType: response.headers["content-type"],
    contentLength: Number(response.headers["content-length"]) - String(_requestId ?? "").length,
  };
}

/** Closes every app a test opened. */
export function appCloser() {
  const apps: FastifyInstance[] = [];
  return {
    track<T extends FastifyInstance>(app: T): T {
      apps.push(app);
      return app;
    },
    async closeAll() {
      await Promise.all(apps.splice(0).map((app) => app.close().catch(() => undefined)));
    },
  };
}
