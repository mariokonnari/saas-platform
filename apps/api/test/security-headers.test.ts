import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildTestApp, SAME_ORIGIN } from "./support/test-app.js";
import { isAuthPath } from "../src/security-headers.js";

// Auth stop 3a, item 3 (ADR 0013 "Headers"): X-Content-Type-Options: nosniff on every API response, Cache-Control: no-store on
// every response under /auth, including errors and the generic 404. The routes under /auth are added to the REAL app through the
// plugin seam, because the auth routes themselves arrive in stop 3b.

let app: FastifyInstance;
afterEach(async () => {
  await app.close();
});

const routes: FastifyPluginAsync = async (scope) => {
  scope.get("/auth/ok", { config: { policy: "public" } }, async () => ({ ok: true }));
  scope.post("/auth/ok", { config: { policy: "public" } }, async () => ({ ok: true }));
  scope.get("/auth/loosened", { config: { policy: "public" } }, async (_request, reply) => {
    void reply.header("cache-control", "public, max-age=3600");
    return { ok: true };
  });
  scope.get("/auth/boom", { config: { policy: "public" } }, async () => {
    throw new Error("boom");
  });
  scope.get("/auth", { config: { policy: "public" } }, async () => ({ ok: true }));
  scope.get("/authors", { config: { policy: "public" } }, async () => ({ ok: true }));
  scope.get("/elsewhere", { config: { policy: "public" } }, async () => ({ ok: true }));
  scope.get("/elsewhere/boom", { config: { policy: "public" } }, async () => {
    throw new Error("boom");
  });
};

const build = () => {
  app = buildTestApp({ logLevel: "silent", plugins: [routes] });
  return app;
};

describe("X-Content-Type-Options: nosniff on every API response", () => {
  it.each([
    ["a 200", "GET", "/health", 200],
    ["a 200 from a plugin route", "GET", "/elsewhere", 200],
    ["the generic 404", "GET", "/no-such-route", 404],
    ["a 404 for the wrong method", "POST", "/health", 404],
    ["a 500", "GET", "/elsewhere/boom", 500],
    ["a HEAD response", "HEAD", "/health", 200],
  ])("sets it on %s", async (_name, method, url, status) => {
    const response = await build().inject({
      method: method as "GET",
      url,
      headers: SAME_ORIGIN,
    });
    expect(response.statusCode).toBe(status);
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  });
});

describe("Cache-Control: no-store under /auth", () => {
  it.each([
    ["a GET", "GET", "/auth/ok", 200],
    ["a POST", "POST", "/auth/ok", 200],
    ["a HEAD", "HEAD", "/auth/ok", 200],
    ["the path /auth itself", "GET", "/auth", 200],
    ["a query string", "GET", "/auth/ok?next=%2Fa", 200],
    ["a 404 below /auth", "GET", "/auth/no-such-route", 404],
    ["a 500 below /auth", "GET", "/auth/boom", 500],
  ])("is set on %s", async (_name, method, url, status) => {
    const response = await build().inject({
      method: method as "GET",
      url,
      headers: SAME_ORIGIN,
    });
    expect(response.statusCode).toBe(status);
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("is forced: a handler that sets a public cache header under /auth does not get it", async () => {
    const response = await build().inject({ method: "GET", url: "/auth/loosened" });
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("controls: it is NOT added outside /auth, and /authors is not under /auth", async () => {
    build();
    expect(
      (await app.inject({ method: "GET", url: "/elsewhere" })).headers["cache-control"],
    ).toBeUndefined();
    expect(
      (await app.inject({ method: "GET", url: "/authors" })).headers["cache-control"],
    ).toBeUndefined();
    expect(
      (await app.inject({ method: "GET", url: "/no-such-route" })).headers["cache-control"],
    ).toBeUndefined();
    // /health sets its own no-store (liveness must not be cached), which is a different reason.
    expect((await app.inject({ method: "GET", url: "/health" })).headers["cache-control"]).toBe(
      "no-store",
    );
  });

  it("isAuthPath: the path alone decides, and a look-alike does not match", () => {
    expect(isAuthPath("/auth")).toBe(true);
    expect(isAuthPath("/auth/")).toBe(true);
    expect(isAuthPath("/auth/login?x=1")).toBe(true);
    expect(isAuthPath("/auth?x=1")).toBe(true);
    expect(isAuthPath("/authors")).toBe(false);
    expect(isAuthPath("/x/auth/login")).toBe(false);
    expect(isAuthPath("/Auth/login")).toBe(false);
    expect(isAuthPath("/health?next=/auth/x")).toBe(false);
  });
});

describe("Referrer-Policy is not set by the API (note N205)", () => {
  it("no API response carries it: the header belongs on the page that holds the link, which the SPA's host serves", async () => {
    build();
    for (const url of ["/health", "/auth/ok", "/no-such-route", "/auth/boom"]) {
      const response = await app.inject({ method: "GET", url });
      expect(response.headers["referrer-policy"], url).toBeUndefined();
    }
  });
});

describe("the headers on the real /auth/me (landing row of stop 3a, note N205)", () => {
  it("its 401 carries no-store and nosniff", async () => {
    const response = await build().inject({ method: "GET", url: "/auth/me" });
    expect(response.statusCode).toBe(401);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  });
});
