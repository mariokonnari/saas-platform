import Fastify from "fastify";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import {
  createMembershipStub,
  registerOrganizationRoutes,
  type VerifiedOrganization,
} from "../../spike/organization-group.js";
import { registryProblems } from "../../spike/registry.js";
import {
  ORG_A,
  ORG_B,
  ORG_UNKNOWN,
  appCloser,
  authenticatedAs,
  buildFixtureApp,
  comparable,
} from "./support.js";

// Runnable spike, sub-step E, item 3 (assumption 37, checklist S9, ADR 0011): ONE hook for a whole group of
// routes under /organizations/:organizationId, in a plain plugin, with GET and DELETE on the same path
// (Fastify issue #1333). Membership comes from an in-memory stub with two organizations. Only `app.inject`.

const closer = appCloser();
afterEach(() => closer.closeAll());

async function ready(options: Parameters<typeof buildFixtureApp>[0] = {}) {
  const built = buildFixtureApp(options);
  closer.track(built.app);
  await built.app.ready();
  return built;
}

const project = (organizationId: string, projectId = "p-1") =>
  `/organizations/${organizationId}/projects/${projectId}`;

describe("a member gets through, and the handler sees the organization the hook verified", () => {
  it("lets an owner of organization A read, and the handler reads the verified organization, not the path", async () => {
    const { app, handlerCalls, memberships } = await ready();
    const response = await app.inject({ url: project(ORG_A), headers: authenticatedAs("alice") });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ organizationId: ORG_A, role: "owner", projectId: "p-1" });
    expect(handlerCalls).toEqual(["GET project"]);
    expect(memberships.calls).toEqual([{ userId: "alice", organizationId: ORG_A }]); // exactly one lookup
  });

  it("gives the role of the membership row: a member is a member", async () => {
    const { app } = await ready();
    const response = await app.inject({ url: project(ORG_A), headers: authenticatedAs("bob") });
    expect(response.json().role).toBe("member");
  });

  it("the verified context is a branded type: a plain string or a bare object is not assignable to it (checked by tsc)", () => {
    expectTypeOf<string>().not.toMatchTypeOf<VerifiedOrganization>();
    expectTypeOf<{ id: string; role: "owner" }>().not.toMatchTypeOf<VerifiedOrganization>();
    expect(true).toBe(true);
  });
});

describe("GET and DELETE on the SAME path under a parametric prefix (Fastify issue #1333)", () => {
  it("the app builds and becomes ready: no duplicate-route error and no crash", async () => {
    const { app, registry } = await ready();
    const onThePath = registry
      .entries()
      .filter((entry) => entry.url === "/organizations/:organizationId/projects/:projectId")
      .map((entry) => entry.method)
      .sort();
    expect(onThePath).toEqual(["DELETE", "GET", "HEAD", "PATCH"]);
    expect(
      app.hasRoute({ method: "GET", url: "/organizations/:organizationId/projects/:projectId" }),
    ).toBe(true);
    expect(
      app.hasRoute({ method: "DELETE", url: "/organizations/:organizationId/projects/:projectId" }),
    ).toBe(true);
  });

  it("each method reaches its own handler, for a member", async () => {
    const { app, handlerCalls } = await ready();
    const headers = authenticatedAs("alice");
    expect(
      (await app.inject({ method: "GET", url: project(ORG_A), headers })).json(),
    ).toMatchObject({ projectId: "p-1" });
    expect((await app.inject({ method: "DELETE", url: project(ORG_A), headers })).json()).toEqual({
      deleted: "p-1",
      organizationId: ORG_A,
    });
    expect((await app.inject({ method: "PATCH", url: project(ORG_A), headers })).statusCode).toBe(
      200,
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/organizations/${ORG_A}/projects`,
          headers: { ...headers, "content-type": "application/json" },
          payload: { name: "New" },
        })
      ).json(),
    ).toEqual({ created: "New", organizationId: ORG_A });
    expect(handlerCalls).toEqual([
      "GET project",
      "DELETE project",
      "PATCH project",
      "POST project",
    ]);
  });

  it("the hook covers each of them: a non-member is refused on every method of the shared path", async () => {
    const { app, handlerCalls } = await ready();
    for (const method of ["GET", "DELETE", "PATCH"] as const) {
      const response = await app.inject({
        method,
        url: project(ORG_A),
        headers: authenticatedAs("carol"),
      });
      expect(response.statusCode, method).toBe(404);
    }
    expect(handlerCalls).toEqual([]);
  });
});

describe("a non-member and an unknown organization get IDENTICAL 404 responses (ADR 0011 rules 4 and 5)", () => {
  const cases: Array<[string, string, string]> = [
    ["a non-member of an existing organization", "carol", ORG_A],
    ["a member of another organization asking for this one", "alice", ORG_B],
    ["a well-formed organization id that does not exist", "carol", ORG_UNKNOWN],
    ["a malformed organization id", "alice", "not-a-uuid"],
  ];

  it("returns the same status, the same body and the same headers, and never runs the handler", async () => {
    const { app, handlerCalls } = await ready();
    const responses = [];
    for (const [, user, organization] of cases) {
      const response = await app.inject({
        url: project(organization),
        headers: authenticatedAs(user),
      });
      expect(response.statusCode).toBe(404);
      responses.push(comparable(response));
    }
    for (const other of responses.slice(1)) expect(other).toEqual(responses[0]);
    expect(responses[0]!.body).toEqual({ error: { code: "not_found", message: "Not found" } });
    expect(handlerCalls).toEqual([]);
  });

  it("takes the same code path: exactly one membership lookup per request, and no second query", async () => {
    const { app, memberships } = await ready();
    for (const [, user, organization] of cases) {
      await app.inject({ url: project(organization), headers: authenticatedAs(user) });
    }
    expect(memberships.calls).toEqual(
      cases.map(([, user, organization]) => ({ userId: user, organizationId: organization })),
    );
    // The store has one method, `find`. There is no way for the hook to ask whether the organization exists.
    expect(Object.keys(memberships.store)).toEqual(["find"]);
  });

  it("holds for EVERY organization-scoped route, found through the registry, and for every method", async () => {
    const { app, registry, handlerCalls, memberships } = await ready();
    const scoped = registry
      .entries()
      .filter((entry) => entry.policy?.kind === "organization" && entry.method !== "HEAD");
    expect(scoped.length).toBeGreaterThanOrEqual(4);
    const urlFor = (url: string, organization: string) =>
      url.replace(":organizationId", organization).replace(":projectId", "p-1");

    const asCarol = (entry: (typeof scoped)[number], organization: string) =>
      app.inject({
        method: entry.method as "GET" | "POST" | "PATCH" | "DELETE",
        url: urlFor(entry.url, organization),
        headers: { ...authenticatedAs("carol"), "content-type": "application/json" },
        ...(entry.method === "POST" ? { payload: { name: "x" } } : {}),
      });

    for (const entry of scoped) {
      const asNonMember = await asCarol(entry, ORG_A);
      const asUnknown = await asCarol(entry, ORG_UNKNOWN);
      expect(asNonMember.statusCode, `${entry.method} ${entry.url}`).toBe(404);
      expect(comparable(asNonMember), `${entry.method} ${entry.url}`).toEqual(
        comparable(asUnknown),
      );
    }
    expect(handlerCalls).toEqual([]);
    expect(memberships.calls).toHaveLength(scoped.length * 2);
  });

  it("an unauthenticated request gets 401 BEFORE any membership lookup", async () => {
    const { app, memberships } = await ready();
    const response = await app.inject({ url: project(ORG_A) });
    expect(response.statusCode).toBe(401);
    expect(memberships.calls).toEqual([]);
  });
});

describe("the hook runs before the body is parsed, which is why it is an onRequest hook", () => {
  const malformed = { "content-type": "application/json" };

  it("a non-member sending malformed JSON or an invalid body still gets the 404", async () => {
    const { app } = await ready();
    const headers = { ...authenticatedAs("carol"), ...malformed };
    const bad = await app.inject({
      method: "POST",
      url: `/organizations/${ORG_A}/projects`,
      headers,
      payload: "{broken",
    });
    const invalid = await app.inject({
      method: "POST",
      url: `/organizations/${ORG_A}/projects`,
      headers,
      payload: {},
    });
    expect([bad.statusCode, invalid.statusCode]).toEqual([404, 404]);
  });

  it("a member with a malformed or invalid body gets a 400, as any caller should", async () => {
    const { app } = await ready();
    const headers = { ...authenticatedAs("alice"), ...malformed };
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/organizations/${ORG_A}/projects`,
          headers,
          payload: "{broken",
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/organizations/${ORG_A}/projects`,
          headers,
          payload: {},
        })
      ).statusCode,
    ).toBe(400);
  });

  it("CONTROL: the same hook at the preHandler stage runs too late, and a non-member gets 400 instead of 404", async () => {
    const { app } = await ready({ hookStage: "preHandler" });
    const headers = { ...authenticatedAs("carol"), ...malformed };
    const bad = await app.inject({
      method: "POST",
      url: `/organizations/${ORG_A}/projects`,
      headers,
      payload: "{broken",
    });
    const invalid = await app.inject({
      method: "POST",
      url: `/organizations/${ORG_A}/projects`,
      headers,
      payload: {},
    });
    expect([bad.statusCode, invalid.statusCode]).toEqual([400, 400]); // the body was parsed and validated for a stranger
  });
});

describe("a route OUTSIDE the group does not run the hook and cannot see the organization (negative control)", () => {
  it("a public route works with no user at all: the group's hook would have answered 401", async () => {
    const { app, memberships } = await ready();
    const response = await app.inject({ url: "/spike/health" });
    expect(response.statusCode).toBe(200);
    expect(memberships.calls).toEqual([]);
  });

  it("an authenticated route outside the group sees organization = null, and the store is never asked", async () => {
    const { app, memberships, handlerCalls } = await ready();
    const response = await app.inject({ url: "/spike/me", headers: authenticatedAs("alice") });
    expect(response.json()).toEqual({ organization: null });
    expect(handlerCalls).toEqual(["GET /spike/me"]);
    expect(memberships.calls).toEqual([]);
  });

  it("the hook does not leak out of its plugin: a request to a group route does not change what a later outside route sees", async () => {
    const { app } = await ready();
    await app.inject({ url: project(ORG_A), headers: authenticatedAs("alice") });
    const outside = await app.inject({ url: "/spike/me", headers: authenticatedAs("alice") });
    expect(outside.json()).toEqual({ organization: null });
  });
});

describe("the registry marks the group's routes organization-scoped and the others not", () => {
  it("every route under the prefix is organization-scoped through the group, and no other route is", async () => {
    const { registry } = await ready();
    const entries = registry.entries();
    const scoped = entries.filter((entry) => entry.policy?.kind === "organization");
    const outside = entries.filter((entry) => entry.policy?.kind !== "organization");
    expect(scoped.length).toBeGreaterThan(0);
    expect(scoped.every((entry) => entry.url.startsWith("/organizations/:organizationId/"))).toBe(
      true,
    );
    expect(scoped.every((entry) => entry.viaOrganizationGroup)).toBe(true);
    expect(outside.every((entry) => !entry.viaOrganizationGroup)).toBe(true);
    expect(outside.some((entry) => entry.url.startsWith("/organizations/"))).toBe(false);
    expect(registryProblems(entries)).toEqual([]);
  });

  it("CONTROL: a route under the prefix registered OUTSIDE the group is flagged, and it really is unprotected", async () => {
    const ran: string[] = [];
    const { app, registry } = await ready({
      extraRoutes: (root) => {
        root.get(
          "/organizations/:organizationId/leaky",
          { config: { spikePolicy: { kind: "organization", permission: "project:read" } } },
          async () => {
            ran.push("leaky handler ran");
            return { leaked: true };
          },
        );
      },
    });
    expect(registryProblems(registry.entries())).toEqual([
      "GET /organizations/:organizationId/leaky: organization-scoped without the group's pre-handler",
      "HEAD /organizations/:organizationId/leaky: organization-scoped without the group's pre-handler",
    ]);
    // Carol is not a member of organization A, and the route answers her anyway: this is the leak CI must catch.
    const response = await app.inject({
      url: `/organizations/${ORG_A}/leaky`,
      headers: authenticatedAs("carol"),
    });
    expect(response.statusCode).toBe(200);
    expect(ran).toEqual(["leaky handler ran"]);
  });

  it("CONTROL: a PUBLIC route under the prefix is flagged (it is not organization-scoped)", async () => {
    const { registry } = await ready({
      extraRoutes: (root) => {
        root.get(
          "/organizations/:organizationId/open",
          { config: { spikePolicy: { kind: "public" } } },
          async () => "x",
        );
      },
    });
    expect(registryProblems(registry.entries())).toEqual([
      "GET /organizations/:organizationId/open: under the organization prefix but not organization-scoped",
      "HEAD /organizations/:organizationId/open: under the organization prefix but not organization-scoped",
    ]);
  });

  it("CONTROL: an organization policy outside the prefix is flagged twice (wrong place, and no hook)", async () => {
    const { registry } = await ready({
      extraRoutes: (root) => {
        root.get(
          "/elsewhere",
          { config: { spikePolicy: { kind: "organization", permission: "project:read" } } },
          async () => "x",
        );
      },
    });
    const problems = registryProblems(registry.entries());
    expect(problems).toContain("GET /elsewhere: organization-scoped but not under the prefix");
    expect(problems).toContain(
      "GET /elsewhere: organization-scoped without the group's pre-handler",
    );
  });

  it("CONTROL: a public route registered INSIDE the group is refused when it is registered", async () => {
    // The group refuses it through its own scoped onRoute hook, shown on a group built directly.
    const direct = closer.track(Fastify());
    registerOrganizationRoutes(direct, { memberships: createMembershipStub([]).store }, (group) => {
      group.get("/x", { config: { spikePolicy: { kind: "public" } } }, async () => "x");
    });
    await expect(direct.ready()).rejects.toThrow(
      "is in the organization group but has no organization policy",
    );
  });
});
