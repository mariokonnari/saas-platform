import crypto, { randomBytes } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import type { FastifyInstance, InjectOptions } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { csrfTokensEqual, layerOneProblem } from "../src/auth/guards.js";
import { buildTestApp, SAME_ORIGIN, TEST_ORIGIN } from "./support/test-app.js";

// The guards with no database (auth stop 3b; ADR 0013 D3). The app's database refuses any use, so a route that answers normally here read
// no session; the same matrix on a real session is in packages/db/test/api-csrf.test.ts.

let app: FastifyInstance;
afterEach(async () => {
  await app.close();
});

function build() {
  app = buildTestApp({
    logLevel: "silent",
    plugins: [
      async (scope) => {
        scope.route({
          method: ["POST", "PUT", "PATCH", "DELETE"],
          url: "/public",
          config: { policy: "public" },
          handler: async () => ({ reached: true }),
        });
        scope.post("/needs-session", { config: { policy: "session" } }, async () => ({
          reached: true,
        }));
      },
    ],
  });
  return app;
}

const post = (options: Partial<InjectOptions> = {}) =>
  build().inject({ method: "POST", url: "/public", ...options });
const comparable = (body: string) => {
  const parsed = JSON.parse(body) as Record<string, unknown>;
  delete parsed["requestId"];
  return parsed;
};
const REFUSED = { error: { code: "csrf_rejected", message: "Request rejected" } };

describe("layer 1: fetch metadata and Origin, on every non-safe method", () => {
  it.each([
    ["Sec-Fetch-Site same-origin alone", { "sec-fetch-site": "same-origin" }],
    ["the app's Origin alone", { origin: TEST_ORIGIN }],
    ["both, agreeing", { "sec-fetch-site": "same-origin", origin: TEST_ORIGIN }],
  ])("control: %s is accepted", async (_name, headers) => {
    const response = await post({ headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ reached: true });
  });

  it.each([
    ["both headers absent", {}],
    ["a cross-site Sec-Fetch-Site", { "sec-fetch-site": "cross-site" }],
    ["a same-site Sec-Fetch-Site", { "sec-fetch-site": "same-site" }],
    ["Sec-Fetch-Site none", { "sec-fetch-site": "none" }],
    ["a foreign Origin", { origin: "https://evil.example.test" }],
    ["Origin null", { origin: "null" }],
    ["the app's host on another port", { origin: `${TEST_ORIGIN}:8080` }],
    ["the app's origin with a trailing slash", { origin: `${TEST_ORIGIN}/` }],
    [
      "cross-site with the app's Origin (D3, not OR)",
      { "sec-fetch-site": "cross-site", origin: TEST_ORIGIN },
    ],
    [
      "same-origin with a foreign Origin (D3, not OR)",
      { "sec-fetch-site": "same-origin", origin: "https://evil.example.test" },
    ],
  ])("refuses %s, with the one error shape", async (_name, headers) => {
    const response = await post({ headers });
    expect(response.statusCode).toBe(403);
    expect(comparable(response.body)).toEqual(REFUSED);
  });

  it.each(["PUT", "PATCH", "DELETE"] as const)("%s is checked too", async (method) => {
    expect((await build().inject({ method, url: "/public" })).statusCode).toBe(403);
    await app.close();
    expect(
      (await build().inject({ method, url: "/public", headers: SAME_ORIGIN })).statusCode,
    ).toBe(200);
  });

  it("a non-safe request to no route at all is refused the same way", async () => {
    const response = await build().inject({ method: "POST", url: "/no-such-route" });
    expect(response.statusCode).toBe(403);
    expect(comparable(response.body)).toEqual(REFUSED);
  });
});

describe("the content type", () => {
  it.each(["application/json", "application/json; charset=utf-8", "APPLICATION/JSON"])(
    "control: %s with a JSON body is accepted",
    async (type) => {
      const response = await post({
        headers: { ...SAME_ORIGIN, "content-type": type },
        payload: "{}",
      });
      expect(response.statusCode).toBe(200);
    },
  );

  it.each([
    "text/plain",
    "application/x-www-form-urlencoded",
    "multipart/form-data; boundary=x",
    "application/jsonp",
    "application/json-patch+json",
    "text/json",
  ])("refuses %s, with a body", async (type) => {
    const response = await post({
      headers: { ...SAME_ORIGIN, "content-type": type },
      payload: "{}",
    });
    expect(response.statusCode).toBe(403);
    expect(comparable(response.body)).toEqual(REFUSED);
  });

  it("refuses a non-JSON type even with no body", async () => {
    const response = await post({ headers: { ...SAME_ORIGIN, "content-type": "text/plain" } });
    expect(response.statusCode).toBe(403);
  });

  it("refuses a body with no Content-Type at all", async () => {
    const response = await post({ headers: SAME_ORIGIN, payload: "x=1" });
    expect(response.statusCode).toBe(403);
    expect(comparable(response.body)).toEqual(REFUSED);
  });

  it("control: no body bytes and no Content-Type are accepted", async () => {
    expect((await post({ headers: SAME_ORIGIN })).statusCode).toBe(200);
  });

  it("a body-less request still goes through layer 1: a foreign Origin is refused", async () => {
    const response = await post({ headers: { origin: "https://evil.example.test" } });
    expect(response.statusCode).toBe(403);
  });

  it("a chunked body counts as a body, so it needs a type (its size is unknown before reading)", () => {
    expect(
      layerOneProblem({ origin: TEST_ORIGIN, "transfer-encoding": "chunked" }, TEST_ORIGIN),
    ).toBe("content_type");
    expect(
      layerOneProblem({ origin: TEST_ORIGIN, "content-length": "0" }, TEST_ORIGIN),
    ).toBeUndefined();
  });
});

describe("GET, HEAD and OPTIONS are not checked, and cannot be used to bypass the check", () => {
  const FOREIGN = { origin: "https://evil.example.test", "sec-fetch-site": "cross-site" };

  it("GET and HEAD answer whatever the headers say: they run read-only handlers", async () => {
    build();
    expect((await app.inject({ method: "GET", url: "/health", headers: FOREIGN })).statusCode).toBe(
      200,
    );
    expect(
      (await app.inject({ method: "HEAD", url: "/health", headers: FOREIGN })).statusCode,
    ).toBe(200);
  });

  it("HEAD exists only for a GET: HEAD on a POST-only route finds no handler (404)", async () => {
    build();
    const response = await app.inject({ method: "HEAD", url: "/public", headers: FOREIGN });
    expect(response.statusCode).toBe(404);
  });

  it("OPTIONS finds no handler anywhere: it cannot reach the POST handler (404)", async () => {
    build();
    for (const url of ["/public", "/health", "/auth/me", "/needs-session"]) {
      expect((await app.inject({ method: "OPTIONS", url, headers: FOREIGN })).statusCode, url).toBe(
        404,
      );
    }
  });

  it("a method-override header does nothing: Fastify has no such feature, and the POST is still checked as a POST", async () => {
    const response = await post({ headers: { "x-http-method-override": "GET" } });
    expect(response.statusCode).toBe(403);
  });
});

describe("the session lookup, with a database that refuses any use", () => {
  const NAME = "__Host-sid";
  const wellFormed = () => randomBytes(32).toString("base64url");

  it("a public route with a session cookie answers without touching the database", async () => {
    build();
    const response = await app.inject({
      method: "GET",
      url: "/health",
      headers: { cookie: `${NAME}=${wellFormed()}` },
    });
    expect(response.statusCode).toBe(200);
  });

  it("a non-GET public route with a session cookie answers without touching the database", async () => {
    const response = await post({ headers: { ...SAME_ORIGIN, cookie: `${NAME}=${wellFormed()}` } });
    expect(response.statusCode).toBe(200);
  });

  it("control: a session route with a well-formed cookie DOES reach the database, and that one refuses (500)", async () => {
    build();
    const response = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: `${NAME}=${wellFormed()}` },
    });
    expect(response.statusCode).toBe(500);
  });

  it.each([
    ["no cookie", undefined],
    ["an empty value", `${NAME}=`],
    ["too short", `${NAME}=abc`],
    ["too long", `${NAME}=${"a".repeat(44)}`],
    ["characters outside base64url", `${NAME}=${"+".repeat(43)}`],
  ])("%s is one 401 with no database read, and clears the cookie", async (_name, cookie) => {
    build();
    const response = await app.inject({
      method: "GET",
      url: "/auth/me",
      ...(cookie === undefined ? {} : { headers: { cookie } }),
    });
    expect(response.statusCode).toBe(401);
    expect(comparable(response.body)).toEqual({
      error: { code: "unauthorized", message: "Authentication required" },
    });
    expect(String(response.headers["set-cookie"])).toContain(`${NAME}=;`);
  });

  it("layer 1 comes before the session: a foreign Origin on a session route is 403, not 401", async () => {
    const response = await build().inject({
      method: "POST",
      url: "/needs-session",
      headers: { origin: "https://evil.example.test" },
    });
    expect(response.statusCode).toBe(403);
  });

  it("with a same-origin request and no session, a session route is 401", async () => {
    const response = await build().inject({
      method: "POST",
      url: "/needs-session",
      headers: SAME_ORIGIN,
    });
    expect(response.statusCode).toBe(401);
  });
});

describe("the token comparison", () => {
  const token = () => randomBytes(32).toString("base64url");

  it("control: equal tokens are equal, others are not, and a missing header is not", () => {
    const value = token();
    expect(csrfTokensEqual(value, value)).toBe(true);
    expect(csrfTokensEqual(token(), value)).toBe(false);
    expect(csrfTokensEqual(`${value}x`, value)).toBe(false);
    expect(csrfTokensEqual(undefined, value)).toBe(false);
    expect(csrfTokensEqual([value], value)).toBe(false);
  });

  it("uses crypto.timingSafeEqual on two 32-byte digests, whatever the presented length (spied through the built-in module)", () => {
    const spy = vi.spyOn(crypto, "timingSafeEqual");
    syncBuiltinESMExports();
    try {
      const value = token();
      csrfTokensEqual(value.slice(0, 5), value);
      csrfTokensEqual(value, value);
      expect(spy).toHaveBeenCalledTimes(2);
      for (const [a, b] of spy.mock.calls) {
        expect((a as Uint8Array).length).toBe(32);
        expect((b as Uint8Array).length).toBe(32);
      }
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });
});
