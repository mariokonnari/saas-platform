import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { installRouteRegistry, registryProblems, type RouteEntry } from "../../spike/registry.js";
import { appCloser, buildFixtureApp } from "./support.js";

// Runnable spike, sub-step E, items 1 and 2 (assumption 14, checklist S8): can CI enumerate every route and
// its declared policy, how do HEAD and OPTIONS appear, and what stops a route that has no policy?
// Only `app.inject` is used: no port is opened.

const closer = appCloser();
afterEach(() => closer.closeAll());

const table = (entries: RouteEntry[]) =>
  entries
    .map((entry) => `${entry.method} ${entry.url} ${entry.policy?.kind ?? "NO POLICY"}`)
    .sort();

describe("14a: a root onRoute hook enumerates every route, with its method, URL and policy", () => {
  it("lists every route of the app, including nested plugins and the prefix of the group", async () => {
    const { app, registry } = buildFixtureApp();
    closer.track(app);
    await app.ready();
    expect(table(registry.entries())).toEqual(
      [
        "DELETE /organizations/:organizationId/projects/:projectId organization",
        "GET /organizations/:organizationId/projects/:projectId organization",
        "HEAD /organizations/:organizationId/projects/:projectId organization",
        "PATCH /organizations/:organizationId/projects/:projectId organization",
        "POST /organizations/:organizationId/projects organization",
        "GET /spike/health public",
        "HEAD /spike/health public",
        "POST /spike/echo public",
        "GET /spike/me authenticated",
        "HEAD /spike/me authenticated",
        "POST /webhooks/stripe public",
      ].sort(),
    );
    expect(registryProblems(registry.entries())).toEqual([]);
  });

  it("HEAD: Fastify adds one HEAD route for every GET route, and the hook sees it with the GET's policy", async () => {
    const { app, registry } = buildFixtureApp();
    closer.track(app);
    await app.ready();
    const entries = registry.entries();
    const gets = entries.filter((entry) => entry.method === "GET");
    const heads = entries.filter((entry) => entry.method === "HEAD");
    expect(heads).toHaveLength(gets.length);
    for (const get of gets) {
      const head = heads.find((entry) => entry.url === get.url);
      expect(head, `a HEAD route for ${get.url}`).toBeDefined();
      expect(head!.policy).toEqual(get.policy); // the same config object, so the same policy
      expect(head!.viaOrganizationGroup).toBe(get.viaOrganizationGroup);
    }
    // And there is no HEAD route for a route that has no GET.
    expect(heads.some((entry) => entry.url === "/spike/echo")).toBe(false);
  });

  it("HEAD requests work, and HEAD on a POST-only route is the generic 404", async () => {
    const { app } = buildFixtureApp();
    closer.track(app);
    await app.ready();
    const head = await app.inject({ method: "HEAD", url: "/spike/health" });
    expect(head.statusCode).toBe(200);
    expect(head.body).toBe("");
    const headOnPost = await app.inject({ method: "HEAD", url: "/spike/echo" });
    expect(headOnPost.statusCode).toBe(404);
  });

  it("exposeHeadRoutes: false is the switch that removes the HEAD routes (and then the hook does not see them)", async () => {
    const app = closer.track(Fastify({ exposeHeadRoutes: false }));
    const registry = installRouteRegistry(app, { throwOnMissingPolicy: true });
    app.get("/g", { config: { spikePolicy: { kind: "public" } } }, async () => "x");
    await app.ready();
    expect(table(registry.entries())).toEqual(["GET /g public"]);
  });

  it("OPTIONS: no OPTIONS route exists, none is enumerated, and a real OPTIONS request gets the generic 404", async () => {
    const { app, registry } = buildFixtureApp();
    closer.track(app);
    await app.ready();
    expect(registry.entries().some((entry) => entry.method === "OPTIONS")).toBe(false);
    const response = await app.inject({ method: "OPTIONS", url: "/spike/health" });
    expect(response.statusCode).toBe(404);
    expect(JSON.parse(response.body).error.code).toBe("not_found");
    expect(response.headers["allow"]).toBeUndefined();
  });

  it("all() is the one way OPTIONS (and TRACE) appear: ONE onRoute call with a method list, and the registry flags the methods", async () => {
    const app = closer.track(Fastify());
    const registry = installRouteRegistry(app, { throwOnMissingPolicy: true });
    app.all("/everything", { config: { spikePolicy: { kind: "public" } } }, async () => "x");
    await app.ready();
    const methods = registry.entries().map((entry) => entry.method);
    expect(methods).toEqual(
      expect.arrayContaining(["GET", "HEAD", "POST", "DELETE", "OPTIONS", "TRACE"]),
    );
    const flagged = registryProblems(registry.entries());
    expect(flagged.some((problem) => problem.includes("method OPTIONS is not allowed"))).toBe(true);
    expect(flagged.some((problem) => problem.includes("method TRACE is not allowed"))).toBe(true);
    expect(flagged.some((problem) => problem.includes("method GET is not allowed"))).toBe(false);
  });

  it("a route with a method array appears once per method, plus the HEAD route", async () => {
    const app = closer.track(Fastify());
    const registry = installRouteRegistry(app, { throwOnMissingPolicy: true });
    app.route({
      method: ["GET", "DELETE"],
      url: "/multi",
      config: { spikePolicy: { kind: "public" } },
      handler: async () => "x",
    });
    await app.ready();
    expect(table(registry.entries())).toEqual([
      "DELETE /multi public",
      "GET /multi public",
      "HEAD /multi public",
    ]);
  });

  it("NEGATIVE CONTROL: a hook installed after a route is registered never sees that route", async () => {
    // A bare app: the real buildApp installs the real route policy first (stop 3a), which would refuse the spike policy.
    const app = closer.track(Fastify());
    app.get("/early", async () => "x");
    const registry = installRouteRegistry(app, { throwOnMissingPolicy: true }); // too late for /early
    app.get("/late", { config: { spikePolicy: { kind: "public" } } }, async () => "x");
    await app.ready();
    const seen = table(registry.entries());
    expect(seen).toContain("GET /late public");
    expect(seen.some((line) => line.includes("/early"))).toBe(false); // the route exists, and the registry does not know it
    expect((await app.inject({ url: "/early" })).statusCode).toBe(200);
  });
});

describe("14b and 14d: a route with no declared policy", () => {
  it("throwing in onRoute makes a root-level registration throw at once, naming the method and the URL", () => {
    expect(() =>
      buildFixtureApp({
        extraRoutes: (app) => {
          app.get("/nopolicy", async () => "x");
        },
      }),
    ).toThrow("Route GET /nopolicy has no declared policy");
  });

  it("inside a plugin it makes app.ready() reject, naming the full URL with the prefix", async () => {
    const { app } = buildFixtureApp({
      extraRoutes: (app) => {
        void app.register(
          async (scope) => {
            scope.get("/p", async () => "x");
          },
          { prefix: "/some/prefix" },
        );
      },
    });
    closer.track(app);
    await expect(app.ready()).rejects.toThrow("Route GET /some/prefix/p has no declared policy");
  });

  it("a method array is named as a list", () => {
    expect(() =>
      buildFixtureApp({
        extraRoutes: (app) => {
          app.route({ method: ["GET", "POST"], url: "/both", handler: async () => "x" });
        },
      }),
    ).toThrow("Route GET,POST /both has no declared policy");
  });

  it.each([
    ["an unknown kind", { kind: "bogus" }],
    ["an organization policy with no permission", { kind: "organization" }],
    ["an organization policy with an empty permission", { kind: "organization", permission: "" }],
    ["null", null],
    ["a string", "public"],
  ])("a malformed policy (%s) is refused like a missing one", (_label, policy) => {
    expect(() =>
      buildFixtureApp({
        extraRoutes: (app) => {
          app.get("/bad", { config: { policy } as never }, async () => "x");
        },
      }),
    ).toThrow("Route GET /bad has no declared policy");
  });

  it("if the exception is swallowed, the route is NOT served (404), and the registry still lists it with no policy", async () => {
    const { app, registry } = buildFixtureApp({
      extraRoutes: (app) => {
        try {
          app.get("/swallowed", async () => "unprotected");
        } catch {
          // Someone caught the error to keep the app starting.
        }
      },
    });
    closer.track(app);
    await app.ready();
    expect((await app.inject({ url: "/swallowed" })).statusCode).toBe(404);
    expect(registryProblems(registry.entries())).toContain("GET /swallowed: no declared policy");
  });

  it("CONTROL: if the hook does not throw, the app starts and SERVES the route, and only the registry test catches it", async () => {
    const { app, registry } = buildFixtureApp({
      throwOnMissingPolicy: false,
      extraRoutes: (app) => {
        app.get("/nopolicy", async () => "served without a policy");
      },
    });
    closer.track(app);
    await app.ready(); // startup is not aborted
    const response = await app.inject({ url: "/nopolicy" });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("served without a policy");
    expect(registryProblems(registry.entries())).toEqual([
      "GET /nopolicy: no declared policy",
      "HEAD /nopolicy: no declared policy",
    ]);
  });
});
