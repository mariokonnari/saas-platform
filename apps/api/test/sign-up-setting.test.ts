import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { NO_ORGANIZATION_ROUTES, routeTable } from "../src/route-policy.js";
import { buildTestApp, SAME_ORIGIN } from "./support/test-app.js";

// Public sign-up behind SIGNUP_ENABLED (going-public stop 2; ADR 0016 D4 and its required test "The sign-up setting: off means the route
// answers 404 ... on means today's behaviour"). Off: POST /auth/sign-up is NOT REGISTERED, so it is the generic 404 of any unknown path,
// and GET /auth/options says `signUp: false`. On: the route exists and the options say `true`. The test app's database refuses any use,
// so an answer that is not a 500 here touched no database.

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});
// The demo on, so the only listed route a closed sign-up removes is sign-up itself (the demo's own setting: demo-setting.test.ts).
const build = (signUp: boolean) => {
  const app = buildTestApp({ logLevel: "silent", signUp, demo: true });
  apps.push(app);
  return app;
};
const signUpBody = { name: "A person", email: "person@example.test" };

describe("sign-up off (SIGNUP_ENABLED=false)", () => {
  it("POST /auth/sign-up is the generic 404, the same answer as a path that never existed", async () => {
    const app = build(false);
    const signUp = await app.inject({
      method: "POST",
      url: "/auth/sign-up",
      headers: SAME_ORIGIN,
      payload: signUpBody,
    });
    const never = await app.inject({
      method: "POST",
      url: "/auth/never-existed",
      headers: SAME_ORIGIN,
      payload: signUpBody,
    });
    expect(signUp.statusCode).toBe(404);
    expect(never.statusCode).toBe(404);
    const withoutId = (body: string) => ({
      ...(JSON.parse(body) as { error: object }).error,
      requestId: undefined,
    });
    expect(withoutId(signUp.body)).toEqual(withoutId(never.body));
  });

  it("the route is not in the app's table, and it is the only listed route missing", async () => {
    const app = build(false);
    await app.ready();
    const actual = routeTable(app)
      .filter((entry) => entry.policy !== "organization")
      .map((entry) => `${entry.method} ${entry.url}`);
    expect(Object.keys(NO_ORGANIZATION_ROUTES).filter((route) => !actual.includes(route))).toEqual([
      "POST /auth/sign-up",
    ]);
  });

  it("GET /auth/options says it is closed, with no database and no session", async () => {
    const response = await build(false).inject({ method: "GET", url: "/auth/options" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ signUp: false, demo: true });
  });

  it("registering through an invitation is not affected: its route still exists", async () => {
    const app = build(false);
    await app.ready();
    expect(routeTable(app).map((entry) => `${entry.method} ${entry.url}`)).toContain(
      "POST /invitations/register",
    );
  });
});

describe("control: sign-up on (SIGNUP_ENABLED=true, the default outside production)", () => {
  it("POST /auth/sign-up exists: the request reaches the route's rate limiter (503 here, because the test database refuses), not the 404", async () => {
    const response = await build(true).inject({
      method: "POST",
      url: "/auth/sign-up",
      headers: SAME_ORIGIN,
      payload: { name: "", email: "" },
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: { code: "temporarily_unavailable" } });
  });

  it("the app's table has every listed no-organization route, sign-up included", async () => {
    const app = build(true);
    await app.ready();
    const actual = routeTable(app).map((entry) => `${entry.method} ${entry.url}`);
    expect(Object.keys(NO_ORGANIZATION_ROUTES).filter((route) => !actual.includes(route))).toEqual(
      [],
    );
  });

  it("GET /auth/options says it is open", async () => {
    const response = await build(true).inject({ method: "GET", url: "/auth/options" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ signUp: true, demo: true });
  });
});
