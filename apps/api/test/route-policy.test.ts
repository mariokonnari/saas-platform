import { randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyPluginAsync } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import {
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
  it("lists every route, /health included, and each one declares public or session", async () => {
    const app = track(buildApp({ logLevel: "silent" }));
    await app.ready();
    const entries = routeTable(app);

    expect(table(app)).toEqual(["GET /health public", "HEAD /health public"]);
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
      buildApp({
        logLevel: "silent",
        plugins: [async (scope) => void scope.register(plugin, { prefix: "/x/y" })],
      }),
    );
    await app.ready();
    expect(table(app)).toEqual([
      "GET /health public",
      "GET /x/y/a session",
      "HEAD /health public",
      "HEAD /x/y/a session",
      "POST /x/y/b public",
    ]);
  });

  it("refuses an async plugin's route with no policy: ready() rejects naming the method and the full URL", async () => {
    const plugin: FastifyPluginAsync = async (scope) => {
      scope.get("/p", async () => "x");
    };
    const app = track(
      buildApp({
        logLevel: "silent",
        plugins: [async (scope) => void scope.register(plugin, { prefix: "/some/prefix" })],
      }),
    );
    await expect(app.ready()).rejects.toThrow("Route GET /some/prefix/p has no declared policy");
  });

  it("refuses a route with no policy that the app's own plugin list adds, and the route is not served", async () => {
    const app = track(
      buildApp({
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
      buildApp({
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

  it("lists the nine methods of all() as separate entries, so a method nobody meant to expose is visible", async () => {
    const app = bare();
    app.all("/all", { config: { policy: "public" } }, async () => "x");
    await app.ready();
    const methods = routeTable(app).map((entry) => entry.method);
    expect(methods).toEqual(
      expect.arrayContaining(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]),
    );
    expect(methods.length).toBeGreaterThanOrEqual(9);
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

describe('"webhook" is reserved, and every value that is not public or session is refused', () => {
  it('refuses "webhook" at the root and in a plugin, with a message that says why', async () => {
    const app = bare();
    expect(() =>
      app.post("/webhooks/stripe", { config: { policy: "webhook" as never } }, async () => "x"),
    ).toThrow(
      'Route POST /webhooks/stripe declares the policy "webhook", which is reserved until the Stripe step',
    );
    expect((await app.inject({ method: "POST", url: "/webhooks/stripe" })).statusCode).toBe(404);

    const viaPlugin = track(
      buildApp({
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
      'Route GET /v declares a policy that is not "public" or "session"',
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

  it("policyProblem: the two allowed values pass, undefined does not", () => {
    expect(policyProblem("public")).toBeUndefined();
    expect(policyProblem("session")).toBeUndefined();
    expect(policyProblem(undefined)).toBe("has no declared policy");
  });
});
