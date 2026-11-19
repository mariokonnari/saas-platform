// THROWAWAY (runnable spike, sub-step E). A small app that wires the spike pieces together with the real logger
// and error handler of src/, so the tests exercise the same redaction and the same generic error bodies as the
// product. It is built WITHOUT listening: tests call it with `app.inject`, no port is opened.
import Fastify, { type FastifyInstance } from "fastify";
import { errorHandler, notFoundHandler } from "../src/errors.js";
import { createLoggerOptions } from "../src/logger.js";
import { registerOrganizationRoutes, type MembershipStore } from "./organization-group.js";
import { installRouteRegistry } from "./registry.js";
import { registerStripeWebhook, rawBodyParser } from "./webhook.js";

export interface SpikeAppOptions {
  memberships: MembershipStore;
  stripeSecret: string;
  logStream?: { write(line: string): void };
  /** Off only for the control that shows what catches a route with no policy when the hook does not throw. */
  throwOnMissingPolicy?: boolean;
  /** "preHandler" only for the control that shows the hook runs too late there. */
  hookStage?: "onRequest" | "preHandler";
  /** Where the raw-body parser lives. Only "plugin" is the design. */
  rawParser?: "plugin" | "root" | "none";
  /** Routes a test adds after the standard ones and before the app is ready, to break a rule on purpose. */
  extraRoutes?: (app: FastifyInstance) => void;
}

export function buildSpikeApp(options: SpikeAppOptions) {
  const app = Fastify({
    logger: {
      ...createLoggerOptions("info", "spike-only-not-a-secret"),
      ...(options.logStream ? { stream: options.logStream } : {}),
    },
  });
  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);

  // The registry goes first: Fastify's onRoute only sees routes registered after the hook.
  const registry = installRouteRegistry(app, {
    throwOnMissingPolicy: options.throwOnMissingPolicy ?? true,
  });
  app.decorateRequest("spikeOrganization", null);

  const handlerCalls: string[] = [];
  const note = (call: string) => handlerCalls.push(call);

  app.get("/spike/health", { config: { spikePolicy: { kind: "public" } } }, async () => ({
    status: "ok",
  }));

  app.post("/spike/echo", { config: { spikePolicy: { kind: "public" } } }, async (request) => ({
    type: Buffer.isBuffer(request.body) ? "Buffer" : typeof request.body,
    body: Buffer.isBuffer(request.body) ? request.body.toString("utf8") : request.body,
  }));

  app.get("/spike/me", { config: { spikePolicy: { kind: "authenticated" } } }, async (request) => {
    note("GET /spike/me");
    return { organization: request.spikeOrganization };
  });

  registerOrganizationRoutes(
    app,
    {
      memberships: options.memberships,
      ...(options.hookStage ? { stage: options.hookStage } : {}),
    },
    (group) => {
      // GET and DELETE on the SAME path: the situation of Fastify issue #1333.
      group.get(
        "/projects/:projectId",
        { config: { spikePolicy: { kind: "organization", permission: "project:read" } } },
        async (request) => {
          note("GET project");
          const { projectId } = request.params as { projectId: string };
          return {
            organizationId: request.spikeOrganization?.id,
            role: request.spikeOrganization?.role,
            projectId,
          };
        },
      );
      group.delete(
        "/projects/:projectId",
        { config: { spikePolicy: { kind: "organization", permission: "project:delete" } } },
        async (request) => {
          note("DELETE project");
          const { projectId } = request.params as { projectId: string };
          return { deleted: projectId, organizationId: request.spikeOrganization?.id };
        },
      );
      group.patch(
        "/projects/:projectId",
        { config: { spikePolicy: { kind: "organization", permission: "project:update" } } },
        async (request) => {
          note("PATCH project");
          return { organizationId: request.spikeOrganization?.id };
        },
      );
      group.post(
        "/projects",
        {
          config: { spikePolicy: { kind: "organization", permission: "project:create" } },
          schema: {
            body: {
              type: "object",
              required: ["name"],
              additionalProperties: false,
              properties: { name: { type: "string", minLength: 1 } },
            },
          },
        },
        async (request) => {
          note("POST project");
          return {
            created: (request.body as { name: string }).name,
            organizationId: request.spikeOrganization?.id,
          };
        },
      );
    },
  );

  const parser = options.rawParser ?? "plugin";
  if (parser === "root")
    app.addContentTypeParser("application/json", { parseAs: "buffer" }, rawBodyParser);
  registerStripeWebhook(app, { secret: options.stripeSecret, parser });

  options.extraRoutes?.(app);
  return { app, registry, handlerCalls };
}
