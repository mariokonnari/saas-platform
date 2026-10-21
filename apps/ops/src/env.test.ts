import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { EnvError, loadErasureEnv, loadMigrationEnv } from "./env.js";

const example = parseEnv(readFileSync(new URL("../../../.env.example", import.meta.url), "utf8"));
const migrationUrl = "postgres://migration:pw@127.0.0.1:5432/db";
const erasureUrl = "postgres://erasure:pw@127.0.0.1:5432/db";
const runtimeUrl = "postgres://runtime:pw@127.0.0.1:5432/db";

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof EnvError) return error.message;
    throw error;
  }
  throw new Error("expected the loader to throw an EnvError");
}

describe("ADR 0007: ops environment", () => {
  it(".env.example satisfies both ops schemas", () => {
    expect(() => loadMigrationEnv(example)).not.toThrow();
    expect(() => loadErasureEnv(example)).not.toThrow();
  });

  it("least privilege: the migrate loader needs no erasure or runtime URL and exposes neither", () => {
    const env = loadMigrationEnv({ MIGRATION_DATABASE_URL: migrationUrl });
    expect(Object.keys(env).sort()).toEqual(["LOG_LEVEL", "MIGRATION_DATABASE_URL"]);
    const withOthers = loadMigrationEnv({
      MIGRATION_DATABASE_URL: migrationUrl,
      ERASURE_DATABASE_URL: erasureUrl,
      RUNTIME_DATABASE_URL: runtimeUrl,
    });
    expect(Object.keys(withOthers).sort()).toEqual(["LOG_LEVEL", "MIGRATION_DATABASE_URL"]);
  });

  it("least privilege: the erasure loader needs no migration or runtime URL and exposes neither", () => {
    const env = loadErasureEnv({ ERASURE_DATABASE_URL: erasureUrl });
    expect(Object.keys(env).sort()).toEqual(["ERASURE_DATABASE_URL", "LOG_LEVEL"]);
    const withOthers = loadErasureEnv({
      ERASURE_DATABASE_URL: erasureUrl,
      MIGRATION_DATABASE_URL: migrationUrl,
      RUNTIME_DATABASE_URL: runtimeUrl,
    });
    expect(Object.keys(withOthers).sort()).toEqual(["ERASURE_DATABASE_URL", "LOG_LEVEL"]);
  });

  it("each loader fails fast and names its own variable, and ignores a generic DATABASE_URL", () => {
    expect(messageOf(() => loadMigrationEnv({ DATABASE_URL: migrationUrl }))).toContain(
      "MIGRATION_DATABASE_URL",
    );
    expect(messageOf(() => loadErasureEnv({ DATABASE_URL: erasureUrl }))).toContain(
      "ERASURE_DATABASE_URL",
    );
    expect(messageOf(() => loadMigrationEnv({ ERASURE_DATABASE_URL: erasureUrl }))).toContain(
      "MIGRATION_DATABASE_URL",
    );
  });

  it("rejects a non-postgres URL without printing the value", () => {
    const message = messageOf(() =>
      loadErasureEnv({ ERASURE_DATABASE_URL: "mysql://user:hunter2-secret@host/db" }),
    );
    expect(message).toContain("ERASURE_DATABASE_URL");
    expect(message).not.toContain("hunter2-secret");
    expect(message).not.toContain("mysql://");
  });

  it("the database URLs in .env.example match the compose settings (user, password, port, database)", () => {
    for (const key of ["RUNTIME_DATABASE_URL", "MIGRATION_DATABASE_URL", "ERASURE_DATABASE_URL"]) {
      const url = new URL(example[key] ?? "");
      expect(url.username, key).toBe(example["POSTGRES_USER"]);
      expect(url.password, key).toBe(example["POSTGRES_PASSWORD"]);
      expect(url.port, key).toBe(example["POSTGRES_PORT"]);
      expect(url.pathname, key).toBe(`/${example["POSTGRES_DB"]}`);
    }
  });
});
