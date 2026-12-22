import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import {
  DEFAULT_API_HOST,
  DEFAULT_API_PORT,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  DEFAULT_WEB_PORT,
} from "@saas/shared";
import { describe, expect, it } from "vitest";
import { EnvError, loadEnv } from "./env.js";

const example = parseEnv(readFileSync(new URL("../../../.env.example", import.meta.url), "utf8"));
const runtimeUrl = "postgres://runtime:pw@127.0.0.1:5432/db";
const appBaseUrl = "http://127.0.0.1:5180";
const rateLimitKey = randomBytes(32).toString("base64url");

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof EnvError) return error.message;
    throw error;
  }
  throw new Error("expected loadEnv to throw an EnvError");
}

describe("ADR 0007: api environment", () => {
  it(".env.example satisfies the api schema", () => {
    expect(() => loadEnv(example)).not.toThrow();
  });

  it("least privilege: exposes only its own variables, even when others are present", () => {
    const env = loadEnv({
      RUNTIME_DATABASE_URL: runtimeUrl,
      APP_BASE_URL: appBaseUrl,
      RATE_LIMIT_KEY_SECRET: rateLimitKey,
      MIGRATION_DATABASE_URL: "postgres://migration:pw@127.0.0.1:5432/db",
      ERASURE_DATABASE_URL: "postgres://erasure:pw@127.0.0.1:5432/db",
      ADMIN_DATABASE_URL: "postgres://admin:pw-admin@127.0.0.1:5432/db",
    });
    // The admin credential (register row 20) is never exposed, and the committed example holds it too.
    expect(Object.keys(env)).not.toContain("ADMIN_DATABASE_URL");
    expect(example["ADMIN_DATABASE_URL"]).toBeDefined();
    expect(Object.keys(loadEnv(example))).not.toContain("ADMIN_DATABASE_URL");
    expect(Object.keys(env).sort()).toEqual([
      "API_HOST",
      "API_PORT",
      "APP_BASE_URL",
      "DEMO_ENABLED",
      "LOG_LEVEL",
      "NODE_ENV",
      "RATE_LIMIT_KEY_SECRET",
      "RUNTIME_DATABASE_URL",
      "SESSION_ABSOLUTE_SECONDS",
      "SESSION_COOKIE_NAME",
      "SESSION_IDLE_SECONDS",
      "SESSION_TOUCH_SECONDS",
      "SHUTDOWN_TIMEOUT_MS",
      "SIGNUP_ENABLED",
    ]);
    expect(env.LOG_LEVEL).toBe("info");
  });

  it("ADR 0003: defaults to loopback and a non-conflicting port, shared with the web dev proxy", () => {
    const env = loadEnv({
      RUNTIME_DATABASE_URL: runtimeUrl,
      APP_BASE_URL: appBaseUrl,
      RATE_LIMIT_KEY_SECRET: rateLimitKey,
    });
    expect(env.API_HOST).toBe(DEFAULT_API_HOST);
    expect(env.API_PORT).toBe(DEFAULT_API_PORT);
    expect(env.SHUTDOWN_TIMEOUT_MS).toBe(DEFAULT_SHUTDOWN_TIMEOUT_MS);
    // The committed example must not drift from the defaults the web proxy also uses.
    expect(example["API_HOST"]).toBe(DEFAULT_API_HOST);
    expect(example["API_PORT"]).toBe(String(DEFAULT_API_PORT));
    expect(example["WEB_PORT"]).toBe(String(DEFAULT_WEB_PORT));
  });

  it("reads the port from the environment as a number", () => {
    expect(
      loadEnv({
        RUNTIME_DATABASE_URL: runtimeUrl,
        APP_BASE_URL: appBaseUrl,
        RATE_LIMIT_KEY_SECRET: rateLimitKey,
        API_PORT: "4200",
      }).API_PORT,
    ).toBe(4200);
  });

  it.each(["80", "70000", "abc", "3100.5", ""])(
    "rejects the port %j without printing it",
    (port) => {
      const message = messageOf(() =>
        loadEnv({
          RUNTIME_DATABASE_URL: runtimeUrl,
          APP_BASE_URL: appBaseUrl,
          RATE_LIMIT_KEY_SECRET: rateLimitKey,
          API_PORT: port,
        }),
      );
      expect(message).toContain("API_PORT");
      if (port !== "") expect(message).not.toContain(port);
    },
  );

  it("fails fast and names the variable when RUNTIME_DATABASE_URL is missing", () => {
    expect(messageOf(() => loadEnv({}))).toContain("RUNTIME_DATABASE_URL");
  });

  it("does not read a generic DATABASE_URL", () => {
    expect(messageOf(() => loadEnv({ DATABASE_URL: runtimeUrl }))).toContain(
      "RUNTIME_DATABASE_URL",
    );
  });

  it("rejects a non-postgres URL without printing the value", () => {
    const message = messageOf(() =>
      loadEnv({ RUNTIME_DATABASE_URL: "mysql://user:hunter2-secret@host/db" }),
    );
    expect(message).toContain("RUNTIME_DATABASE_URL");
    expect(message).not.toContain("hunter2-secret");
    expect(message).not.toContain("mysql://");
  });

  it("rejects an invalid LOG_LEVEL without printing the value", () => {
    const message = messageOf(() =>
      loadEnv({
        RUNTIME_DATABASE_URL: runtimeUrl,
        APP_BASE_URL: appBaseUrl,
        RATE_LIMIT_KEY_SECRET: rateLimitKey,
        LOG_LEVEL: "verbose-secret",
      }),
    );
    expect(message).toContain("LOG_LEVEL");
    expect(message).not.toContain("verbose-secret");
  });
});
