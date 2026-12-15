import { randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyPluginAsync } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildTestApp } from "./support/test-app.js";
import {
  csrfDeclarationProblem,
  installRoutePolicy,
  policyProblem,
  ROUTE_POLICIES,
  routeTable,
} from "../src/route-policy.js";

// Auth stop 3a, item 2 (ADR 0013 "Route policy minimum"; the mechanism of note N67). Every route declares "public" or "session";
// an onRoute hook refuses a route without one; "webhook" is reserved and refused until the Stripe step. A route that is not
// served is proved by a request, not only by the thrown error.

const apps: FastifyInstance[] = [];
const track = <T extends FastifyInstance>(app: T): T => {
  apps.push(app);
  return app;
};
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close().catch(() => undefined)));
});

const bare = () => {
  const app = track(Fastify());
  installRoutePolicy(app);
  return app;
};

const table = (app: FastifyInstance) =>
  routeTable(app)
    .map((entry) => `${entry.method} ${entry.url} ${String(entry.policy)}`)
    .sort();

describe("the real app: every route declares a policy", () => {
  it("lists every route, /health and the audit log read included, and each one declares public, session or organization", async () => {
    const app = track(buildTestApp({ logLevel: "silent" }));
    await app.ready();
    const entries = routeTable(app);

    expect(table(app)).toEqual([
      "DELETE /organizations/:organizationId/invitations/:invitationId organization",
      "DELETE /organizations/:organizationId/members/:userId organization",
      "DELETE /organizations/:organizationId/membership organization",
      "DELETE /organizations/:organizationId/projects/:projectId organization",
      "GET /auth/me session",
      "GET /auth/options public",
      "GET /health public",
      "GET /organizations session",
      "GET /organizations/:organizationId/audit-events organization",
      "GET /organizations/:organizationId/invitations organization",
      "GET /organizations/:organizationId/members organization",
      "GET /organizations/:organizationId/membership organization",
      "GET /organizations/:organizationId/projects organization",
      "GET /organizations/:organizationId/projects/:projectId organization",
      "GET /organizations/:organizationId/settings organization",
      "HEAD /auth/me session",
      "HEAD /auth/options public",
      "HEAD /health public",
      "HEAD /organizations session",
      "HEAD /organizations/:organizationId/audit-events organization",
      "HEAD /organizations/:organizationId/invitations organization",
      "HEAD /organizations/:organizationId/members organization",
      "HEAD /organizations/:organizationId/membership organization",
      "HEAD /organizations/:organizationId/projects organization",
      "HEAD /organizations/:organizationId/projects/:projectId organization",
      "HEAD /organizations/:organizationId/settings organization",
      "PATCH /organizations/:organizationId/members/:userId organization",
      "PATCH /organizations/:organizationId/projects/:projectId organization",
      "PATCH /organizations/:organizationId/settings organization",
      "POST /auth/change-password session",
      "POST /auth/forgot-password public",
      "POST /auth/login public",
      "POST /auth/logout session",
      "POST /auth/logout-all session",
      "POST /auth/resend-verification public",
      "POST /auth/reset-password public",
      "POST /auth/sign-up public",
      "POST /auth/verify public",
      "POST /invitations/accept session",
      "POST /invitations/preview public",
      "POST /invitations/register public",
      "POST /organizations session",
      "POST /organizations/:organizationId/invitations organization",
      "POST /organizations/:organizationId/projects organization",
    ]);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(ROUTE_POLICIES, `${entry.method} ${entry.url}`).toContain(entry.policy);
    }
  });

  it("includes the routes of a plugin, with the prefix it was registered under", async () => {
    const plugin: FastifyPluginAsync = async (scope) => {
      scope.get("/a", { config: { policy: "session" } }, async () => "a");
      scope.post("/b", { config: { policy: "public" } }, async () => "b");
    };
    const app = track(
      buildTestApp({
        logLevel: "silent",
        plugins: [async (scope) => void scope.register(plugin, { prefix: "/x/y" })],
      }),
    );
    await app.ready();
    expect(table(app)).toEqual([
      "DELETE /organizations/:organizationId/invitations/:invitationId organization",
      "DELETE /organizations/:organizationId/members/:userId organization",
      "DELETE /organizations/:organizationId/membership organization",
      "DELETE /organizations/:organizationId/projects/:projectId organization",
      "GET /auth/me session",
      "GET /auth/options public",
      "GET /health public",
      "GET /organizations session",
      "GET /organizations/:organizationId/audit-events organization",
      "GET /organizations/:organizationId/invitations organization",
      "GET /organizations/:organizationId/members organization",
      "GET /organizations/:organizationId/membership organization",
      "GET /organizations/:organizationId/projects organization",
      "GET /organizations/:organizationId/projects/:projectId organization",
      "GET /organizations/:organizationId/settings organization",
      "GET /x/y/a session",
      "HEAD /auth/me session",
      "HEAD /auth/options public",
      "HEAD /health public",
      "HEAD /organizations session",
      "HEAD /organizations/:organizationId/audit-events organization",
      "HEAD /organizations/:organizationId/invitations organization",
      "HEAD /organizations/:organizationId/members organization",
      "HEAD /organizations/:organizationId/membership organization",
      "HEAD /organizations/:organizationId/projects organization",
      "HEAD /organizations/:organizationId/projects/:projectId organization",
      "HEAD /organizations/:organizationId/settings organization",
      "HEAD /x/y/a session",
      "PATCH /organizations/:organizationId/members/:userId organization",
      "PATCH /organizations/:organizationId/projects/:projectId organization",
      "PATCH /organizations/:organizationId/settings organization",
      "POST /auth/change-password session",
      "POST /auth/forgot-password public",
      "POST /auth/login public",
      "POST /auth/logout session",
      "POST /auth/logout-all session",
      "POST /auth/resend-verification public",
      "POST /auth/reset-password public",
      "POST /auth/sign-up public",
      "POST /auth/verify public",
      "POST /invitations/accept session",
      "POST /invitations/preview public",
      "POST /invitations/register public",
      "POST /organizations session",
      "POST /organizations/:organizationId/invitations organization",
      "POST /organizations/:organizationId/projects organization",
      "POST /x/y/b public",
    ]);
  });

  it("refuses an async plugin's route with no policy: ready() rejects naming the method and the full URL", async () => {
    const plugin: FastifyPluginAsync = async (scope) => {
      scope.get("/p", async () => "x");
    };
    const app = track(
      buildTestApp({
        logLevel: "silent",
        plugins: [async (scope) => void scope.register(plugin, { prefix: "/some/prefix" })],
      }),
    );
    await expect(app.ready()).rejects.toThrow("Route GET /some/prefix/p has no declared policy");
  });

  it("refuses a route with no policy that the app's own plugin list adds, and the route is not served", async () => {
    const app = track(
      buildTestApp({
        logLevel: "silent",
        plugins: [
          async (scope) => {
            scope.get("/no-policy", async () => ({ leaked: true }));
          },
        ],
      }),
    );
    await expect(app.ready()).rejects.toThrow("Route GET /no-policy has no declared policy");
  });

  it("control: the same plugin with a policy is served", async () => {
    const app = track(
      buildTestApp({
        logLevel: "silent",
        plugins: [
          async (scope) => {
            scope.get("/with-policy", { config: { policy: "public" } }, async () => ({ ok: 1 }));
          },
        ],
      }),
    );
    const response = await app.inject({ method: "GET", url: "/with-policy" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: 1 });
  });
});

describe("the hook, on a bare app", () => {
  it("throws out of the registering call at the root, and the route is then not served (404)", async () => {
    const app = bare();
    expect(() => app.get("/no-policy", async () => "x")).toThrow(
      "Route GET /no-policy has no declared policy",
    );
    const response = await app.inject({ method: "GET", url: "/no-policy" });
    expect(response.statusCode).toBe(404);
  });

  it("names every method of a route registered for several", () => {
    const app = bare();
    expect(() =>
      app.route({ method: ["GET", "POST"], url: "/m", handler: async () => "x" }),
    ).toThrow("Route GET,POST /m has no declared policy");
  });

  it("accepts public and session, and a HEAD route that Fastify adds for a GET carries the GET's policy", async () => {
    const app = bare();
    app.get("/p", { config: { policy: "public" } }, async () => "p");
    app.get("/s", { config: { policy: "session" } }, async () => "s");
    await app.ready();
    expect(table(app)).toEqual([
      "GET /p public",
      "GET /s session",
      "HEAD /p public",
      "HEAD /s session",
    ]);
  });

  it("negative control: a route registered BEFORE the hook is installed is never seen (so buildApp installs it first)", async () => {
    const app = track(Fastify());
    app.get("/early", async () => "x");
    installRoutePolicy(app);
    app.get("/late", { config: { policy: "public" } }, async () => "x");
    await app.ready();
    expect(table(app)).toEqual(["GET /late public", "HEAD /late public"]);
    expect((await app.inject({ method: "GET", url: "/early" })).statusCode).toBe(200);
  });

  it("routeTable on an app without the hook is an error, not an empty list", () => {
    const app = track(Fastify());
    expect(() => routeTable(app)).toThrow("the route policy was not installed on this app");
  });
});

describe('"webhook" is reserved, and every value that is not public, session or organization is refused', () => {
  it('refuses "webhook" at the root and in a plugin, with a message that says why', async () => {
    const app = bare();
    expect(() =>
      app.post("/webhooks/stripe", { config: { policy: "webhook" as never } }, async () => "x"),
    ).toThrow(
      'Route POST /webhooks/stripe declares the policy "webhook", which is reserved until the Stripe step',
    );
    expect((await app.inject({ method: "POST", url: "/webhooks/stripe" })).statusCode).toBe(404);

    const viaPlugin = track(
      buildTestApp({
        logLevel: "silent",
        plugins: [
          async (scope) => {
            scope.post("/hook", { config: { policy: "webhook" as never } }, async () => "x");
          },
        ],
      }),
    );
    await expect(viaPlugin.ready()).rejects.toThrow("reserved until the Stripe step");
  });

  it.each([
    ["an unknown word", "admin"],
    ["a different case", "Public"],
    ["an empty string", ""],
    ["with a space", "public "],
    ["null", null],
    ["a number", 1],
    ["true", true],
    ["an object", { kind: "public" }],
    ["an array", ["public"]],
  ])("refuses %s", (_name, value) => {
    const app = bare();
    expect(() => app.get("/v", { config: { policy: value as never } }, async () => "x")).toThrow(
      'Route GET /v declares a policy that is not "public", "session" or "organization"',
    );
  });

  it("never puts the declared value in the message", () => {
    const sentinel = `leak-${randomBytes(12).toString("hex")}`;
    expect(policyProblem(sentinel)).not.toContain(sentinel);
    const app = bare();
    let message = "";
    try {
      app.get("/leak", { config: { policy: sentinel as never } }, async () => "x");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("Route GET /leak");
    expect(message).not.toContain(sentinel);
  });

  it("policyProblem: the three allowed values pass, undefined does not", () => {
    expect(policyProblem("public")).toBeUndefined();
    expect(policyProblem("session")).toBeUndefined();
    expect(policyProblem("organization")).toBeUndefined();
    expect(policyProblem(undefined)).toBe("has no declared policy");
  });
});

describe("CSRF exemptions (ADR 0013 D3): only policy webhook may be exempt, and webhook is refused until Stripe", () => {
  it.each(["public", "session"] as const)(
    'refuses csrf "exempt" on a %s route, and the route is not served',
    async (policy) => {
      const app = bare();
      expect(() => app.post("/x", { config: { policy, csrf: "exempt" } }, async () => "x")).toThrow(
        'Route POST /x declares csrf "exempt", which only policy "webhook" may',
      );
      expect((await app.inject({ method: "POST", url: "/x" })).statusCode).toBe(404);
    },
  );

  it("refuses a csrf value other than exempt, without printing it", () => {
    const sentinel = `leak-${randomBytes(12).toString("hex")}`;
    const app = bare();
    let message = "";
    try {
      app.post("/x", { config: { policy: "public", csrf: sentinel as never } }, async () => "x");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('declares a csrf setting other than "exempt"');
    expect(message).not.toContain(sentinel);
  });

  it("webhook with an exemption is still refused, by the webhook rule, until the Stripe step", () => {
    const app = bare();
    expect(() =>
      app.post("/w", { config: { policy: "webhook" as never, csrf: "exempt" } }, async () => "x"),
    ).toThrow("reserved until the Stripe step");
  });

  it("csrfDeclarationProblem: the one combination the future Stripe route will use is allowed, and no other", () => {
    expect(csrfDeclarationProblem("webhook", "exempt")).toBeUndefined();
    expect(csrfDeclarationProblem("public", undefined)).toBeUndefined();
    expect(csrfDeclarationProblem("public", "exempt")).toBeDefined();
    expect(csrfDeclarationProblem("session", "exempt")).toBeDefined();
  });

  it("the real app lists every route with its CSRF status, and the exempt list is empty", async () => {
    const app = track(
      buildTestApp({
        logLevel: "silent",
        plugins: [
          async (scope) => {
            scope.post("/p", { config: { policy: "public" } }, async () => "p");
          },
        ],
      }),
    );
    await app.ready();
    const status = routeTable(app)
      .map((entry) => `${entry.method} ${entry.url} ${entry.csrf}`)
      .sort();
    expect(status).toEqual([
      "DELETE /organizations/:organizationId/invitations/:invitationId checked",
      "DELETE /organizations/:organizationId/members/:userId checked",
      "DELETE /organizations/:organizationId/membership checked",
      "DELETE /organizations/:organizationId/projects/:projectId checked",
      "GET /auth/me safe",
      "GET /auth/options safe",
      "GET /health safe",
      "GET /organizations safe",
      "GET /organizations/:organizationId/audit-events safe",
      "GET /organizations/:organizationId/invitations safe",
      "GET /organizations/:organizationId/members safe",
      "GET /organizations/:organizationId/membership safe",
      "GET /organizations/:organizationId/projects safe",
      "GET /organizations/:organizationId/projects/:projectId safe",
      "GET /organizations/:organizationId/settings safe",
      "HEAD /auth/me safe",
      "HEAD /auth/options safe",
      "HEAD /health safe",
      "HEAD /organizations safe",
      "HEAD /organizations/:organizationId/audit-events safe",
      "HEAD /organizations/:organizationId/invitations safe",
      "HEAD /organizations/:organizationId/members safe",
      "HEAD /organizations/:organizationId/membership safe",
      "HEAD /organizations/:organizationId/projects safe",
      "HEAD /organizations/:organizationId/projects/:projectId safe",
      "HEAD /organizations/:organizationId/settings safe",
      "PATCH /organizations/:organizationId/members/:userId checked",
      "PATCH /organizations/:organizationId/projects/:projectId checked",
      "PATCH /organizations/:organizationId/settings checked",
      "POST /auth/change-password checked",
      "POST /auth/forgot-password checked",
      "POST /auth/login checked",
      "POST /auth/logout checked",
      "POST /auth/logout-all checked",
      "POST /auth/resend-verification checked",
      "POST /auth/reset-password checked",
      "POST /auth/sign-up checked",
      "POST /auth/verify checked",
      "POST /invitations/accept checked",
      "POST /invitations/preview checked",
      "POST /invitations/register checked",
      "POST /organizations checked",
      "POST /organizations/:organizationId/invitations checked",
      "POST /organizations/:organizationId/projects checked",
      "POST /p checked",
    ]);
    expect(routeTable(app).filter((entry) => entry.csrf === "exempt")).toEqual([]);
  });
});

describe("HEAD and OPTIONS: only Fastify's own HEAD for a GET may exist (the owner's decision, note N214)", () => {
  it.each([
    [
      "app.head",
      (app: FastifyInstance) => app.head("/x", { config: { policy: "public" } }, async () => "x"),
      "HEAD",
    ],
    [
      "app.options",
      (app: FastifyInstance) =>
        app.options("/x", { config: { policy: "public" } }, async () => "x"),
      "OPTIONS",
    ],
    [
      "a method list naming HEAD",
      (app: FastifyInstance) =>
        app.route({
          method: ["GET", "HEAD"],
          url: "/x",
          config: { policy: "public" },
          handler: async () => "x",
        }),
      "HEAD",
    ],
    [
      "a method list naming OPTIONS",
      (app: FastifyInstance) =>
        app.route({
          method: ["POST", "OPTIONS"],
          url: "/x",
          config: { policy: "public" },
          handler: async () => "x",
        }),
      "OPTIONS",
    ],
    [
      "all()",
      (app: FastifyInstance) => app.all("/x", { config: { policy: "public" } }, async () => "x"),
      "OPTIONS",
    ],
  ])("refuses %s", (_name, register, method) => {
    expect(() => register(bare())).toThrow(`is registered for ${method}`);
  });

  it("refuses a HEAD written after a GET on the same path, with its own handler: only the GET's automatic HEAD may exist", () => {
    const app = bare();
    app.get("/x", { config: { policy: "public" } }, async () => "x");
    expect(() =>
      app.head("/x", { config: { policy: "public" } }, async () => "own handler"),
    ).toThrow("Route HEAD /x is registered for HEAD");
  });

  it("refuses a HEAD written BEFORE its GET: no GET has been seen, so it cannot be the automatic one", () => {
    const app = bare();
    expect(() => app.head("/y", { config: { policy: "public" } }, async () => "x")).toThrow(
      "Route HEAD /y is registered for HEAD",
    );
  });

  it("control: Fastify's own HEAD for a GET is allowed, and it is listed, also under a prefix", async () => {
    const app = bare();
    app.get("/g", { config: { policy: "public" } }, async () => "g");
    await app.register(
      async (scope) => {
        scope.get("/a", { config: { policy: "session" } }, async () => "a");
      },
      { prefix: "/p" },
    );
    await app.ready();
    expect(table(app)).toEqual([
      "GET /g public",
      "GET /p/a session",
      "HEAD /g public",
      "HEAD /p/a session",
    ]);
  });
});
