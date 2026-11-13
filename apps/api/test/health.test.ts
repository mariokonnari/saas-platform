import { healthResponseSchema } from "@saas/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildTestApp, SAME_ORIGIN } from "./support/test-app.js";

let app: FastifyInstance;

afterEach(async () => {
  await app.close();
});

describe("ADR 0007: GET /health", () => {
  it("answers 200 with a body the shared schema accepts", async () => {
    app = buildTestApp({ logLevel: "silent" });
    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(healthResponseSchema.parse(response.json())).toEqual({ status: "ok" });
  });

  it("is not cacheable", async () => {
    app = buildTestApp({ logLevel: "silent" });
    const response = await app.inject({ method: "GET", url: "/health" });
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("runs in-process: no listening port, no database (assumption 22, first half)", async () => {
    app = buildTestApp({ logLevel: "silent" });
    const response = await app.inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(200);
    expect(app.server.listening).toBe(false);
  });

  it("answers GET only: other methods get the generic 404", async () => {
    app = buildTestApp({ logLevel: "silent" });
    const response = await app.inject({ method: "POST", url: "/health", headers: SAME_ORIGIN });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: "not_found" } });
  });
});
