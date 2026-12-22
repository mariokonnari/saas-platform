import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyPluginAsync, RouteOptions } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import {
  NO_ORGANIZATION_ROUTES,
  ORGANIZATION_PREFIX,
  organizationProblem,
  routeTable,
} from "../src/route-policy.js";
import { isOrganizationPath } from "../src/security-headers.js";
import { buildTestApp, SAME_ORIGIN } from "./support/test-app.js";

// The registry's organization policy and the organization group, with no database (authorization foundation stop 2; ADR 0011
// rules 1, 5 and 7 and its amendment of 2026-11-19; the plan's section 4). Every refusal is proved on the REAL app, through the
// two seams of buildApp: `organizationPlugins` registers inside the group, `plugins` at the root. A refused route is shown not
// to be served, and every refusal has a control beside it that is served. The membership and the permission themselves need
// real sessions and real memberships: packages/db/test/api-organizations.test.ts runs them through the child API.

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close().catch(() => undefined)));
});

function build(options: { organization?: FastifyPluginAsync[]; root?: FastifyPluginAsync[] } = {}) {
  const app = buildTestApp({
    logLevel: "silent",
    // The demo on, as production runs it from 6.5: the list of rule 7 holds its two routes (going-public stop 6.2).
    demo: true,
    organizationPlugins: options.organization ?? [],
    plugins: options.root ?? [],
  });
  apps.push(app);
  return app;
}

const inGroup =
  (register: (group: FastifyInstance) => void): FastifyPluginAsync =>
  async (group) =>
    register(group);
const atRoot = inGroup;
const ok = async () => ({ reached: true });
const ORG = (path: string) => `/organizations/${randomUUID()}${path}`;

describe("organization routes are declared with one permission of the matrix, inside the group, under the prefix", () => {
  it("control: a GET and a POST with a permission are accepted, listed with the full URL, the permission and the group, and the automatic HEAD with them", async () => {
    const app = build({
      organization: [
        inGroup((group) => {
          group.get(
            "/things",
            { config: { policy: "organization", permission: "audit:read" } },
            ok,
          );
          group.post(
            "/things",
            { config: { policy: "organization", permission: "project:create" } },
            ok,
          );
        }),
      ],
    });
    await app.ready();
    // Since stop 3 the real app has its own organization route; this test is about the two added here.
    const mine = routeTable(app).filter(
      (entry) => entry.policy === "organization" && entry.url.endsWith("/things"),
    );
    expect(
      mine
        .map((e) => `${e.method} ${e.url} ${String(e.permission)} ${e.inOrganizationGroup}`)
        .sort(),
    ).toEqual([
      `GET ${ORGANIZATION_PREFIX}/things audit:read true`,
      `HEAD ${ORGANIZATION_PREFIX}/things audit:read true`,
      `POST ${ORGANIZATION_PREFIX}/things project:create true`,
    ]);
  });

  it("control: a route in a plugin nested inside the group counts as inside it (Fastify's child scope inherits from the group)", async () => {
    const app = build({
      organization: [
        async (group) => {
          await group.register(
            async (nested) => {
              nested.get(
                "/x",
                { config: { policy: "organization", permission: "member:read" } },
                ok,
              );
            },
            { prefix: "/deeper" },
          );
        },
      ],
    });
    await app.ready();
    const entry = routeTable(app).find((e) => e.url === `${ORGANIZATION_PREFIX}/deeper/x`);
    expect(entry?.inOrganizationGroup).toBe(true);
  });

  it.each([
    ["no permission", {}, 'declares policy "organization" without a permission'],
    [
      "an unknown permission",
      { permission: "project:update" },
      "declares a permission that is not in the matrix",
    ],
    [
      "a permission of another case",
      { permission: "Audit:read" },
      "declares a permission that is not in the matrix",
    ],
    [
      "a permission that is not a string",
      { permission: 1 },
      "declares a permission that is not in the matrix",
    ],
    [
      "a prototype key as permission",
      { permission: "constructor" },
      "declares a permission that is not in the matrix",
    ],
    [
      "an own-scoped permission without ownership",
      { permission: "project:update:own" },
      'declares an own-scoped permission without ownership "resource"',
    ],
    [
      "ownership with a permission that is not own-scoped",
      { permission: "project:update:any", ownership: "resource" },
      "declares ownership with a permission that is not own-scoped",
    ],
    [
      "an ownership other than resource",
      { permission: "project:update:own", ownership: "row" },
      'declares an ownership other than "resource"',
    ],
  ])(
    "refuses an organization route with %s, and ready() rejects naming the route",
    async (_name, extra, message) => {
      const app = build({
        organization: [
          inGroup((group) => {
            group.get("/refused", { config: { policy: "organization", ...extra } as never }, ok);
          }),
        ],
      });
      await expect(app.ready()).rejects.toThrow(
        `Route GET ${ORGANIZATION_PREFIX}/refused ${message}`,
      );
    },
  );

  it("control: an own-scoped permission WITH ownership resource is accepted", async () => {
    const app = build({
      organization: [
        inGroup((group) => {
          group.patch(
            "/owned-things/:thingId",
            {
              config: {
                policy: "organization",
                permission: "project:update:own",
                ownership: "resource",
              },
            },
            ok,
          );
        }),
      ],
    });
    await app.ready();
    // By its URL: the real app has PATCH routes of its own since orgs-and-invites stop 5, and its own `PATCH …/projects/:projectId`
    // since projects stop 3, so this control registers a URL no real route has.
    const entry = routeTable(app).find(
      (e) => e.method === "PATCH" && e.url === `${ORGANIZATION_PREFIX}/owned-things/:thingId`,
    );
    expect(entry?.ownership).toBe("resource");
  });

  it("never puts a declared permission or ownership in the message", () => {
    const sentinel = `leak-${randomBytes(12).toString("hex")}`;
    for (const config of [
      { policy: "organization", permission: sentinel },
      { policy: "organization", permission: "project:update:own", ownership: sentinel },
      { policy: "public", permission: sentinel },
    ]) {
      const problem = organizationProblem(
        { url: `${ORGANIZATION_PREFIX}/x`, config } as unknown as Pick<
          RouteOptions,
          "url" | "config"
        >,
        true,
      );
      expect(problem).toBeDefined();
      expect(problem).not.toContain(sentinel);
    }
  });
});

describe("the three-way check (ADR 0011 rule 5 and its reverse): prefix, policy and group agree, or the route is refused", () => {
  it.each(["public", "session"] as const)(
    "refuses a %s route inside the group (it is under the prefix), and it is not served",
    async (policy) => {
      const app = build({
        organization: [inGroup((group) => void group.get("/open", { config: { policy } }, ok))],
      });
      await expect(app.ready()).rejects.toThrow(
        `Route GET ${ORGANIZATION_PREFIX}/open is under ${ORGANIZATION_PREFIX} but does not declare policy "organization"`,
      );
    },
  );

  it("refuses a session route at the ROOT whose URL is under the prefix: no hook would check its membership", async () => {
    const app = build({
      root: [
        atRoot(
          (scope) =>
            void scope.get(`${ORGANIZATION_PREFIX}/sneaky`, { config: { policy: "session" } }, ok),
        ),
      ],
    });
    await expect(app.ready()).rejects.toThrow(
      `Route GET ${ORGANIZATION_PREFIX}/sneaky is under ${ORGANIZATION_PREFIX} but does not declare policy "organization"`,
    );
  });

  it("refuses an organization route at the root, under the right URL: it is outside the group, so no membership check would run", async () => {
    const app = build({
      root: [
        atRoot(
          (scope) =>
            void scope.get(
              `${ORGANIZATION_PREFIX}/outside`,
              { config: { policy: "organization", permission: "audit:read" } },
              ok,
            ),
        ),
      ],
    });
    await expect(app.ready()).rejects.toThrow(
      `Route GET ${ORGANIZATION_PREFIX}/outside declares policy "organization" but is not registered inside the organization group`,
    );
  });

  it("refuses an organization route at the root outside the prefix", async () => {
    const app = build({
      root: [
        atRoot(
          (scope) =>
            void scope.get(
              "/projects",
              { config: { policy: "organization", permission: "project:read" } },
              ok,
            ),
        ),
      ],
    });
    await expect(app.ready()).rejects.toThrow(
      `Route GET /projects declares policy "organization" but is not under ${ORGANIZATION_PREFIX}`,
    );
  });

  it("refuses a route under /organizations/ with another parameter name: there is ONE organization prefix", async () => {
    const app = build({
      root: [
        atRoot(
          (scope) =>
            void scope.get("/organizations/:orgId/x", { config: { policy: "session" } }, ok),
        ),
      ],
    });
    await expect(app.ready()).rejects.toThrow(
      `Route GET /organizations/:orgId/x is under /organizations/ but not under ${ORGANIZATION_PREFIX}`,
    );
  });

  it.each([
    [
      "a permission",
      { policy: "session", permission: "audit:read" },
      'declares a permission, which only policy "organization" may',
    ],
    [
      "ownership",
      { policy: "public", ownership: "resource" },
      'declares ownership, which only policy "organization" may',
    ],
  ])("refuses a no-organization route that declares %s", async (_name, config, message) => {
    const app = build({
      root: [atRoot((scope) => void scope.get("/plain", { config: config as never }, ok))],
    });
    await expect(app.ready()).rejects.toThrow(`Route GET /plain ${message}`);
  });

  it("a refused organization route is not served, and its control beside it is (a request, not only the thrown error)", async () => {
    const refused = build({
      root: [
        atRoot(
          (scope) =>
            void scope.get(
              `${ORGANIZATION_PREFIX}/outside`,
              { config: { policy: "organization", permission: "audit:read" } },
              ok,
            ),
        ),
      ],
    });
    await expect(refused.ready()).rejects.toThrow();

    const served = build({
      organization: [
        inGroup(
          (group) =>
            void group.get(
              "/inside",
              { config: { policy: "organization", permission: "audit:read" } },
              ok,
            ),
        ),
      ],
    });
    // No cookie: the session guard answers 401, which proves the route exists and is guarded (a refused route would be the 404).
    const response = await served.inject({ method: "GET", url: ORG("/inside") });
    expect(response.statusCode).toBe(401);
  });

  it("control: the organization list routes of the future (/organizations itself) are not under the prefix and stay possible", () => {
    expect(
      organizationProblem(
        { url: "/organizations", config: { policy: "session" } } as Pick<
          RouteOptions,
          "url" | "config"
        >,
        false,
      ),
    ).toBeUndefined();
  });
});

describe("ADR 0011 rule 7: the routes with no organization are an explicit list, and the real app has exactly those", () => {
  it("the real app's no-organization routes equal the list, both ways", async () => {
    const app = build();
    await app.ready();
    const actual = routeTable(app)
      .filter((entry) => entry.policy !== "organization")
      .map((entry) => `${entry.method} ${entry.url}`)
      .sort();
    expect(actual).toEqual(Object.keys(NO_ORGANIZATION_ROUTES).sort());
  });

  it("the real app's organization routes are exactly the audit log read (stop 3), the routes of orgs-and-invites stop 5 and the projects routes (projects stop 3), each behind its one permission, inside the group; the rename alone declares ownership", async () => {
    const app = build();
    await app.ready();
    expect(
      routeTable(app)
        .filter((entry) => entry.policy === "organization")
        .map(
          (e) =>
            `${e.method} ${e.url} ${String(e.permission)} ${String(e.ownership)} ${e.inOrganizationGroup}`,
        )
        .sort(),
    ).toEqual([
      `DELETE ${ORGANIZATION_PREFIX}/invitations/:invitationId invitation:revoke undefined true`,
      `DELETE ${ORGANIZATION_PREFIX}/members/:userId member:remove undefined true`,
      `DELETE ${ORGANIZATION_PREFIX}/membership member:leave undefined true`,
      `DELETE ${ORGANIZATION_PREFIX}/projects/:projectId project:delete undefined true`,
      `GET ${ORGANIZATION_PREFIX}/audit-events audit:read undefined true`,
      `GET ${ORGANIZATION_PREFIX}/invitations invitation:read undefined true`,
      `GET ${ORGANIZATION_PREFIX}/members member:read undefined true`,
      `GET ${ORGANIZATION_PREFIX}/membership organization:read undefined true`,
      `GET ${ORGANIZATION_PREFIX}/projects project:read undefined true`,
      `GET ${ORGANIZATION_PREFIX}/projects/:projectId project:read undefined true`,
      `GET ${ORGANIZATION_PREFIX}/settings settings:read undefined true`,
      `HEAD ${ORGANIZATION_PREFIX}/audit-events audit:read undefined true`,
      `HEAD ${ORGANIZATION_PREFIX}/invitations invitation:read undefined true`,
      `HEAD ${ORGANIZATION_PREFIX}/members member:read undefined true`,
      `HEAD ${ORGANIZATION_PREFIX}/membership organization:read undefined true`,
      `HEAD ${ORGANIZATION_PREFIX}/projects project:read undefined true`,
      `HEAD ${ORGANIZATION_PREFIX}/projects/:projectId project:read undefined true`,
      `HEAD ${ORGANIZATION_PREFIX}/settings settings:read undefined true`,
      `PATCH ${ORGANIZATION_PREFIX}/members/:userId member:update_role undefined true`,
      `PATCH ${ORGANIZATION_PREFIX}/projects/:projectId project:update:own resource true`,
      `PATCH ${ORGANIZATION_PREFIX}/settings settings:update undefined true`,
      `POST ${ORGANIZATION_PREFIX}/invitations invitation:create undefined true`,
      `POST ${ORGANIZATION_PREFIX}/projects project:create undefined true`,
    ]);
    // With no session, the real route answers with the session guard's 401, and a path under the prefix that no route matches
    // with the generic 404.
    expect((await app.inject({ method: "GET", url: ORG("/audit-events") })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: ORG("/nothing") })).statusCode).toBe(404);
  });

  it("CONTROL: a no-organization route that is not on the list makes the diff fail (the test can fail)", async () => {
    const app = build({
      root: [atRoot((scope) => void scope.get("/extra", { config: { policy: "public" } }, ok))],
    });
    await app.ready();
    const actual = routeTable(app)
      .filter((entry) => entry.policy !== "organization")
      .map((entry) => `${entry.method} ${entry.url}`);
    expect(actual).toContain("GET /extra");
    expect(Object.keys(NO_ORGANIZATION_ROUTES)).not.toContain("GET /extra");
  });

  it("every entry names a purpose, and the two that rule 7 does not name point at the ADR 0011 amendment", () => {
    for (const [route, purpose] of Object.entries(NO_ORGANIZATION_ROUTES)) {
      expect(purpose.length, route).toBeGreaterThan(3);
    }
    const added = Object.entries(NO_ORGANIZATION_ROUTES)
      .filter(([, purpose]) => purpose.includes("amendment of 2026-11-19"))
      .map(([route]) => route)
      .sort();
    expect(added).toEqual(["GET /health", "HEAD /health", "POST /auth/change-password"]);
  });
});

describe("the group on the real app, before any membership: the session first, then nothing leaks a difference", () => {
  const withRoutes = () =>
    build({
      organization: [
        inGroup((group) => {
          group.get(
            "/things",
            { config: { policy: "organization", permission: "audit:read" } },
            ok,
          );
          group.post(
            "/things",
            { config: { policy: "organization", permission: "project:create" } },
            ok,
          );
        }),
      ],
    });

  it.each([
    ["a well-formed id", () => randomUUID()],
    ["a malformed id", () => "not-a-uuid"],
  ])(
    "no session on an organization route is the session guard's 401, for %s, GET, HEAD and POST (the database is never asked: it refuses any use here)",
    async (_name, id) => {
      const app = withRoutes();
      for (const method of ["GET", "HEAD", "POST"] as const) {
        const response = await app.inject({
          method,
          url: `/organizations/${id()}/things`,
          headers: { ...SAME_ORIGIN, "content-type": "application/json" },
          ...(method === "POST" ? { payload: "{" } : {}),
        });
        expect(response.statusCode, method).toBe(401);
      }
    },
  );

  it("a stranger's malformed JSON with no session is still the 401, not a 400: nothing is parsed before the guards", async () => {
    const response = await withRoutes().inject({
      method: "POST",
      url: ORG("/things"),
      headers: { ...SAME_ORIGIN, "content-type": "application/json" },
      payload: "{not json",
    });
    expect(response.statusCode).toBe(401);
  });

  it("Cache-Control: no-store is forced on every response under /organizations: the 401, the generic 404 and an OPTIONS", async () => {
    const app = withRoutes();
    const responses = [
      await app.inject({ method: "GET", url: ORG("/things") }),
      await app.inject({ method: "GET", url: ORG("/unknown") }),
      await app.inject({ method: "OPTIONS", url: ORG("/things") }),
    ];
    for (const response of responses) expect(response.headers["cache-control"]).toBe("no-store");
    // Control: outside both namespaces the header is not set.
    expect((await app.inject({ method: "GET", url: "/health" })).headers["cache-control"]).toBe(
      "no-store",
    );
    expect(
      (await app.inject({ method: "GET", url: "/elsewhere" })).headers["cache-control"],
    ).toBeUndefined();
  });

  it("isOrganizationPath: the namespace and below, not a look-alike", () => {
    expect(isOrganizationPath("/organizations")).toBe(true);
    expect(isOrganizationPath("/organizations/x?y=1")).toBe(true);
    expect(isOrganizationPath("/organizationsx")).toBe(false);
    expect(isOrganizationPath("/x/organizations/y")).toBe(false);
  });

  it("OPTIONS on an organization URL has no route: the generic 404, the same body as any unknown route (the member's case is in the HTTP suite)", async () => {
    const app = withRoutes();
    const options = await app.inject({ method: "OPTIONS", url: ORG("/things") });
    const unknown = await app.inject({ method: "GET", url: "/no-such-route" });
    expect(options.statusCode).toBe(404);
    const strip = (body: string) => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      delete parsed["requestId"];
      return parsed;
    };
    expect(strip(options.body)).toEqual(strip(unknown.body));
    expect(strip(options.body)).toEqual({ error: { code: "not_found", message: "Not found" } });
  });

  it("the group is registered once: a second registration of it is refused", async () => {
    const { organizationGroup } = await import("../src/organizations/group.js");
    // Control: the real app, which registers it once, is ready.
    const app = withRoutes();
    await expect(app.ready()).resolves.toBeDefined();
    const second = buildTestApp({ logLevel: "silent" });
    apps.push(second);
    void second.register(
      organizationGroup(second, { database: { close: async () => undefined }, routes: [] }),
      {
        prefix: "/organizations/:organizationId",
      },
    );
    await expect(second.ready()).rejects.toThrow("the organization group is registered twice");
  });
});

describe("the route plugins of both seams are async functions (landing row of notes N67 and N68)", () => {
  it("a callback-style plugin is a type error in organizationPlugins and in plugins (tsc -b checks this file: an unneeded @ts-expect-error fails it)", () => {
    // In a callback-style plugin a throw from the registry's onRoute is an uncaught exception that kills the process; in an
    // async one it makes ready() reject (note N67). The seams are typed FastifyPluginAsync, so the callback form cannot be passed.
    const callback = (_scope: FastifyInstance, _options: unknown, done: (error?: Error) => void) =>
      done();
    const options: Parameters<typeof buildTestApp>[0] = {
      logLevel: "silent",
      // @ts-expect-error a callback-style plugin is not a FastifyPluginAsync
      organizationPlugins: [callback],
      // @ts-expect-error the same for the root seam
      plugins: [callback],
    };
    expect(options.logLevel).toBe("silent");
  });
});
