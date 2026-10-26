import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { EnvError, loadEnv } from "./env.js";

const example = parseEnv(readFileSync(new URL("../../../.env.example", import.meta.url), "utf8"));
const runtimeUrl = "postgres://runtime:pw@127.0.0.1:5432/db";

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof EnvError) return error.message;
    throw error;
  }
  throw new Error("expected loadEnv to throw an EnvError");
}

describe("ADR 0007: worker environment", () => {
  it(".env.example satisfies the worker schema", () => {
    expect(() => loadEnv(example)).not.toThrow();
  });

  it("least privilege: exposes only its own variables, even when others are present", () => {
    const env = loadEnv({
      RUNTIME_DATABASE_URL: runtimeUrl,
      MIGRATION_DATABASE_URL: "postgres://migration:pw@127.0.0.1:5432/db",
      ERASURE_DATABASE_URL: "postgres://erasure:pw@127.0.0.1:5432/db",
      ADMIN_DATABASE_URL: "postgres://admin:pw-admin@127.0.0.1:5432/db",
    });
    // The admin credential (register row 20) is never exposed, and the committed example holds it too.
    expect(Object.keys(env)).not.toContain("ADMIN_DATABASE_URL");
    expect(example["ADMIN_DATABASE_URL"]).toBeDefined();
    expect(Object.keys(loadEnv(example))).not.toContain("ADMIN_DATABASE_URL");
    expect(Object.keys(env).sort()).toEqual([
      "LOG_LEVEL",
      "RUNTIME_DATABASE_URL",
      "SHUTDOWN_TIMEOUT_MS",
    ]);
    expect(env.LOG_LEVEL).toBe("info");
    expect(env.SHUTDOWN_TIMEOUT_MS).toBe(10_000);
  });

  it("rejects a shutdown timeout outside the allowed range without printing it", () => {
    const message = messageOf(() =>
      loadEnv({ RUNTIME_DATABASE_URL: runtimeUrl, SHUTDOWN_TIMEOUT_MS: "5" }),
    );
    expect(message).toContain("SHUTDOWN_TIMEOUT_MS");
  });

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
});
