import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { DEFAULT_API_HOST, DEFAULT_API_PORT, DEFAULT_WEB_PORT } from "@saas/shared";
import { describe, expect, it } from "vitest";
import { apiProxyTarget, EnvError, loadDevServerEnv, stripApiPrefix } from "../vite.env.js";

const example = parseEnv(readFileSync(new URL("../../../.env.example", import.meta.url), "utf8"));

describe("ADR 0003: the web dev server and its proxy", () => {
  it(".env.example satisfies the dev server schema", () => {
    expect(loadDevServerEnv(example)).toEqual({
      WEB_PORT: DEFAULT_WEB_PORT,
      API_HOST: DEFAULT_API_HOST,
      API_PORT: DEFAULT_API_PORT,
    });
  });

  it("least privilege: reads only its own three variables, even when database URLs are present", () => {
    const env = loadDevServerEnv({
      RUNTIME_DATABASE_URL: "postgres://runtime:pw@127.0.0.1:5432/db",
      MIGRATION_DATABASE_URL: "postgres://migration:pw@127.0.0.1:5432/db",
    });
    expect(Object.keys(env).sort()).toEqual(["API_HOST", "API_PORT", "WEB_PORT"]);
  });

  it("points the proxy at the API's host and port", () => {
    expect(apiProxyTarget({ API_HOST: "127.0.0.1", API_PORT: 3100 })).toBe("http://127.0.0.1:3100");
    expect(apiProxyTarget({ API_HOST: "::1", API_PORT: 3100 })).toBe("http://[::1]:3100");
  });

  it("rejects an invalid port without printing it", () => {
    expect(() => loadDevServerEnv({ WEB_PORT: "999999-LEAK" })).toThrow(EnvError);
    try {
      loadDevServerEnv({ WEB_PORT: "999999-LEAK" });
    } catch (error) {
      expect((error as Error).message).toContain("WEB_PORT");
      expect((error as Error).message).not.toContain("999999-LEAK");
    }
  });

  it.each([
    ["/api/health", "/health"],
    ["/api/organizations/5/projects?limit=2", "/organizations/5/projects?limit=2"],
    ["/api", "/"],
    ["/api?x=1", "/?x=1"],
    // Not the /api prefix: a different first segment that merely starts with the same letters.
    ["/apiary/health", "/apiary/health"],
    ["/health", "/health"],
  ])("removes the /api prefix: %s becomes %s", (before, after) => {
    expect(stripApiPrefix(before)).toBe(after);
  });
});
