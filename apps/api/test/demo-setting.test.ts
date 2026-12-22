import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { NO_ORGANIZATION_ROUTES, routeTable } from "../src/route-policy.js";
import { buildTestApp, SAME_ORIGIN } from "./support/test-app.js";

// The demo behind DEMO_ENABLED (going-public stop 6.2; ADR 0016's amendment of 2026-12-22, guard (2); mutation M15). Off: POST /demo and
// POST /demo/switch are NOT REGISTERED, so each is the generic 404 of any unknown path, with no bucket and no statement, and GET
// /auth/options says `demo: false`. On: both exist and the options say `true`. The test app's database refuses any use, so an answer that
// is not a 500 or a 503 here touched no database.

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});
const build = (demo: boolean) => {
  const app = buildTestApp({ logLevel: "silent", demo });
  apps.push(app);
  return app;
};
const DEMO_ROUTES = ["POST /demo", "POST /demo/switch"];

describe("the demo off (DEMO_ENABLED=false, the default outside production)", () => {
  it.each(["/demo", "/demo/switch"])(
    "POST %s is the generic 404, the same answer as a path that never existed",
    async (url) => {
      const app = build(false);
      const demo = await app.inject({ method: "POST", url, headers: SAME_ORIGIN, payload: {} });
      const never = await app.inject({
        method: "POST",
        url: "/demo/never-existed",
        headers: SAME_ORIGIN,
        payload: {},
      });
      expect(demo.statusCode).toBe(404);
      expect(never.statusCode).toBe(404);
      const withoutId = (body: string) => (JSON.parse(body) as { error: object }).error;
      expect(withoutId(demo.body)).toEqual(withoutId(never.body));
    },
  );

  it("neither route is in the app's table: they are the only listed routes missing (sign-up is on here)", async () => {
    const app = build(false);
    await app.ready();
    const actual = routeTable(app).map((entry) => `${entry.method} ${entry.url}`);
    expect(Object.keys(NO_ORGANIZATION_ROUTES).filter((route) => !actual.includes(route))).toEqual(
      DEMO_ROUTES,
    );
  });

  it("GET /auth/options says the demo is not offered, with no database and no session", async () => {
    const response = await build(false).inject({ method: "GET", url: "/auth/options" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ signUp: true, demo: false });
  });
});

describe("control: the demo on (DEMO_ENABLED=true)", () => {
  it("POST /demo exists: the request reaches the route's rate limiter (503 here, because the test database refuses), not the 404", async () => {
    const response = await build(true).inject({
      method: "POST",
      url: "/demo",
      headers: SAME_ORIGIN,
      payload: {},
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: { code: "temporarily_unavailable" } });
  });

  it("POST /demo/switch exists: with no session it is the session guard's 401, not the 404", async () => {
    const response = await build(true).inject({
      method: "POST",
      url: "/demo/switch",
      headers: SAME_ORIGIN,
      payload: {},
    });
    expect(response.statusCode).toBe(401);
  });

  it("the app's table has both, with their buckets: the address ones on POST /demo, the demo's write bucket on the switch", async () => {
    const app = build(true);
    await app.ready();
    const demo = routeTable(app)
      .filter((entry) => DEMO_ROUTES.includes(`${entry.method} ${entry.url}`))
      .map(
        (entry) => `${entry.method} ${entry.url} ${entry.policy} [${entry.rateLimit.join(",")}]`,
      );
    expect(demo).toEqual([
      "POST /demo public [demo-start-address,demo-start-address-day]",
      "POST /demo/switch session [demo-write]",
    ]);
  });

  it("GET /auth/options says the demo is offered", async () => {
    const response = await build(true).inject({ method: "GET", url: "/auth/options" });
    expect(response.json()).toEqual({ signUp: true, demo: true });
  });
});
