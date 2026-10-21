import { describe, expect, it } from "vitest";
import { fetchHealth } from "../src/health.js";

// The web test runs in the node environment: no browser, no jsdom. fetch is the injected seam.

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("ADR 0003 and 0007: the web app's health check", () => {
  it("asks for a relative /api/health, never an absolute URL", async () => {
    const requested: string[] = [];
    await fetchHealth(async (input) => {
      requested.push(String(input));
      return jsonResponse({ status: "ok" });
    });
    expect(requested).toEqual(["/api/health"]);
  });

  it("parses the response with the schema from the shared package", async () => {
    await expect(fetchHealth(async () => jsonResponse({ status: "ok" }))).resolves.toEqual({
      status: "ok",
    });
  });

  it("ignores a field it does not know, so a later API field does not break an older page", async () => {
    await expect(
      fetchHealth(async () => jsonResponse({ status: "ok", version: "2" })),
    ).resolves.toEqual({ status: "ok" });
  });

  it.each([
    ["a wrong status value", { status: "degraded" }],
    ["a missing status", {}],
    ["a body that is not an object", "ok"],
  ])("rejects %s", async (_label, body) => {
    await expect(fetchHealth(async () => jsonResponse(body))).rejects.toThrow();
  });

  it("rejects a non-2xx response without reading its body", async () => {
    await expect(fetchHealth(async () => jsonResponse({ status: "ok" }, 502))).rejects.toThrow(
      "health check failed with status 502",
    );
  });

  it("rejects a body that is not JSON", async () => {
    await expect(fetchHealth(async () => new Response("<html>"))).rejects.toThrow();
  });
});
