import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { ROLE_NAMES } from "@saas/db/ops";
import { EnvError, loadBootstrapEnv, loadErasureEnv, loadMigrationEnv } from "./env.js";

const example = parseEnv(readFileSync(new URL("../../../.env.example", import.meta.url), "utf8"));
const migrationUrl = "postgres://migration:pw@127.0.0.1:5432/db";
const erasureUrl = "postgres://erasure:pw@127.0.0.1:5432/db";
const runtimeUrl = "postgres://runtime:pw@127.0.0.1:5432/db";
const adminUrl = "postgres://admin:pw-admin@127.0.0.1:5432/db";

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
  it(".env.example satisfies all three ops schemas", () => {
    expect(() => loadMigrationEnv(example)).not.toThrow();
    expect(() => loadErasureEnv(example)).not.toThrow();
    expect(() => loadBootstrapEnv(example)).not.toThrow();
  });

  it("least privilege: the migrate loader needs no erasure or runtime URL and exposes neither", () => {
    const env = loadMigrationEnv({ MIGRATION_DATABASE_URL: migrationUrl });
    expect(Object.keys(env).sort()).toEqual(["LOG_LEVEL", "MIGRATION_DATABASE_URL"]);
    const withOthers = loadMigrationEnv({
      MIGRATION_DATABASE_URL: migrationUrl,
      ERASURE_DATABASE_URL: erasureUrl,
      RUNTIME_DATABASE_URL: runtimeUrl,
      ADMIN_DATABASE_URL: adminUrl,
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
      ADMIN_DATABASE_URL: adminUrl,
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

  it("the bootstrap loader is the one that needs and exposes the admin credential (register row 20)", () => {
    const all = {
      ADMIN_DATABASE_URL: adminUrl,
      RUNTIME_DATABASE_URL: runtimeUrl,
      MIGRATION_DATABASE_URL: migrationUrl,
      ERASURE_DATABASE_URL: erasureUrl,
    };
    expect(Object.keys(loadBootstrapEnv(all)).sort()).toEqual([
      "ADMIN_DATABASE_URL",
      "ERASURE_DATABASE_URL",
      "LOG_LEVEL",
      "MIGRATION_DATABASE_URL",
      "RUNTIME_DATABASE_URL",
    ]);
    // Negative control: without the admin URL the bootstrap loader fails and names the variable only.
    const without = (name: string) =>
      Object.fromEntries(Object.entries(all).filter(([key]) => key !== name));
    const withoutAdmin = without("ADMIN_DATABASE_URL");
    const message = messageOf(() => loadBootstrapEnv(withoutAdmin));
    expect(message).toContain("ADMIN_DATABASE_URL");
    expect(message).not.toContain("pw-admin");
    // ...and so does each of the three role URLs.
    for (const name of ["RUNTIME", "MIGRATION", "ERASURE"]) {
      const rest = without(`${name}_DATABASE_URL`);
      expect(
        messageOf(() => loadBootstrapEnv(rest)),
        name,
      ).toContain(`${name}_DATABASE_URL`);
    }
  });

  it("rejects a non-postgres admin URL without printing the value", () => {
    const message = messageOf(() =>
      loadBootstrapEnv({
        ADMIN_DATABASE_URL: "mysql://root:hunter2-secret@host/db",
        RUNTIME_DATABASE_URL: runtimeUrl,
        MIGRATION_DATABASE_URL: migrationUrl,
        ERASURE_DATABASE_URL: erasureUrl,
      }),
    );
    expect(message).toContain("ADMIN_DATABASE_URL");
    expect(message).not.toContain("hunter2-secret");
    expect(message).not.toContain("mysql://");
  });

  it(".env.example: the admin URL is the compose user, and the three role URLs are three different roles on the same server and database", () => {
    const admin = new URL(example["ADMIN_DATABASE_URL"] ?? "");
    expect(admin.username).toBe(example["POSTGRES_USER"]);
    expect(admin.password).toBe(example["POSTGRES_PASSWORD"]);
    expect(admin.port).toBe(example["POSTGRES_PORT"]);
    expect(admin.pathname).toBe(`/${example["POSTGRES_DB"]}`);

    const kinds = {
      RUNTIME: ROLE_NAMES.runtime,
      MIGRATION: ROLE_NAMES.migration,
      ERASURE: ROLE_NAMES.erasure,
    };
    const passwords = new Set([admin.password]);
    for (const [kind, role] of Object.entries(kinds)) {
      const url = new URL(example[`${kind}_DATABASE_URL`] ?? "");
      expect(url.username, kind).toBe(role); // the migrations name these roles
      expect(url.hostname, kind).toBe(admin.hostname);
      expect(url.port, kind).toBe(admin.port);
      expect(url.pathname, kind).toBe(admin.pathname);
      expect(url.password, `${kind} password`).not.toBe("");
      passwords.add(url.password);
    }
    // Four different passwords: a role whose password is another's is not a separate credential.
    expect(passwords.size).toBe(4);
  });
});
