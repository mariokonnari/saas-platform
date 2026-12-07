import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { EnvError, loadEnv } from "./env.js";

const example = parseEnv(readFileSync(new URL("../../../.env.example", import.meta.url), "utf8"));
const runtimeUrl = "postgres://runtime:pw@127.0.0.1:5432/db";
const mail = {
  MAIL_TRANSPORT: "smtp",
  SMTP_HOST: "127.0.0.1",
  SMTP_PORT: "1025",
  SMTP_SECURE: "none",
  MAIL_FROM: "no-reply@example.test",
  APP_BASE_URL: "http://127.0.0.1:5180",
} as const;
const base = { RUNTIME_DATABASE_URL: runtimeUrl, ...mail };
const production = {
  ...base,
  NODE_ENV: "production",
  // Going-public stop 2: production needs exactly one sslmode=verify-full (tested below).
  RUNTIME_DATABASE_URL: `${runtimeUrl}?sslmode=verify-full`,
  SMTP_SECURE: "tls",
  APP_BASE_URL: "https://app.example.test",
} as const;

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
      ...base,
      MIGRATION_DATABASE_URL: "postgres://migration:pw@127.0.0.1:5432/db",
      ERASURE_DATABASE_URL: "postgres://erasure:pw@127.0.0.1:5432/db",
      ADMIN_DATABASE_URL: "postgres://admin:pw-admin@127.0.0.1:5432/db",
    });
    // The admin credential (register row 20) is never exposed, and the committed example holds it too.
    expect(Object.keys(env)).not.toContain("ADMIN_DATABASE_URL");
    expect(example["ADMIN_DATABASE_URL"]).toBeDefined();
    expect(Object.keys(loadEnv(example))).not.toContain("ADMIN_DATABASE_URL");
    expect(Object.keys(env).sort()).toEqual([
      "APP_BASE_URL",
      "LOG_LEVEL",
      "MAIL_FROM",
      "MAIL_TRANSPORT",
      "NODE_ENV",
      "RUNTIME_DATABASE_URL",
      "SHUTDOWN_TIMEOUT_MS",
      "SMTP_HOST",
      "SMTP_PORT",
      "SMTP_SECURE",
    ]);
    expect(env.LOG_LEVEL).toBe("info");
    expect(env.SHUTDOWN_TIMEOUT_MS).toBe(10_000);
  });

  it("rejects a shutdown timeout outside the allowed range without printing it", () => {
    const message = messageOf(() => loadEnv({ ...base, SHUTDOWN_TIMEOUT_MS: "5" }));
    expect(message).toContain("SHUTDOWN_TIMEOUT_MS");
  });

  it("fails fast and names the variable when RUNTIME_DATABASE_URL is missing", () => {
    expect(messageOf(() => loadEnv({}))).toContain("RUNTIME_DATABASE_URL");
  });

  it("does not read a generic DATABASE_URL", () => {
    expect(messageOf(() => loadEnv({ ...mail, DATABASE_URL: runtimeUrl }))).toContain(
      "RUNTIME_DATABASE_URL",
    );
  });

  it("rejects a non-postgres URL without printing the value", () => {
    const message = messageOf(() =>
      loadEnv({ ...mail, RUNTIME_DATABASE_URL: "mysql://user:hunter2-secret@host/db" }),
    );
    expect(message).toContain("RUNTIME_DATABASE_URL");
    expect(message).not.toContain("hunter2-secret");
    expect(message).not.toContain("mysql://");
  });
});

describe("sub-step 6: the mail settings", () => {
  it("defaults to development, the smtp transport and starttls", () => {
    const env = loadEnv({ ...base, SMTP_SECURE: undefined });
    expect(env.NODE_ENV).toBe("development");
    expect(env.MAIL_TRANSPORT).toBe("smtp");
    expect(env.SMTP_SECURE).toBe("starttls");
    expect(env.SMTP_PORT).toBe(1025);
  });

  it("accepts the memory transport without an SMTP host, outside production", () => {
    expect(() =>
      loadEnv({
        RUNTIME_DATABASE_URL: runtimeUrl,
        MAIL_TRANSPORT: "memory",
        MAIL_FROM: mail.MAIL_FROM,
        APP_BASE_URL: mail.APP_BASE_URL,
      }),
    ).not.toThrow();
  });

  it.each([
    ["MAIL_FROM", { MAIL_FROM: undefined }],
    ["APP_BASE_URL", { APP_BASE_URL: undefined }],
    ["SMTP_HOST", { SMTP_HOST: undefined }],
    ["SMTP_PORT", { SMTP_PORT: undefined }],
    ["SMTP_PORT", { SMTP_PORT: "70000" }],
    ["SMTP_PORT", { SMTP_PORT: "abc" }],
    ["SMTP_SECURE", { SMTP_SECURE: "maybe" }],
    ["MAIL_TRANSPORT", { MAIL_TRANSPORT: "carrier-pigeon" }],
    ["NODE_ENV", { NODE_ENV: "staging" }],
    ["MAIL_FROM", { MAIL_FROM: "Name <a@example.test>" }],
    ["MAIL_FROM", { MAIL_FROM: "not-an-address" }],
    ["APP_BASE_URL", { APP_BASE_URL: "/relative" }],
    ["APP_BASE_URL", { APP_BASE_URL: "javascript:alert(1)" }],
    ["APP_BASE_URL", { APP_BASE_URL: "https://user:pw@app.example.test" }],
    ["SMTP_PASSWORD", { SMTP_USER: "user" }],
    ["SMTP_PASSWORD", { SMTP_PASSWORD: "pw" }],
  ])("rejects an invalid %s and names it", (name, change) => {
    expect(messageOf(() => loadEnv({ ...base, ...change }))).toContain(name);
  });

  it("accepts the user and the password together", () => {
    const env = loadEnv({ ...base, SMTP_USER: "user", SMTP_PASSWORD: "pw" });
    expect(env.SMTP_USER).toBe("user");
  });

  it("accepts a complete production configuration", () => {
    expect(() => loadEnv(production)).not.toThrow();
  });

  it.each([
    ["the memory transport", "MAIL_TRANSPORT", { MAIL_TRANSPORT: "memory" }],
    ["plain-text SMTP", "SMTP_SECURE", { SMTP_SECURE: "none" }],
    ["an http base URL", "APP_BASE_URL", { APP_BASE_URL: "http://app.example.test" }],
    // Going-public stop 2 (notes N427, N431): TLS with the certificate and the name checked, on the client side.
    [
      "a database URL without sslmode",
      "RUNTIME_DATABASE_URL",
      { RUNTIME_DATABASE_URL: runtimeUrl },
    ],
    [
      "a database URL with sslmode=require",
      "RUNTIME_DATABASE_URL",
      { RUNTIME_DATABASE_URL: `${runtimeUrl}?sslmode=require` },
    ],
    [
      "a database URL whose second sslmode turns TLS off",
      "RUNTIME_DATABASE_URL",
      { RUNTIME_DATABASE_URL: `${runtimeUrl}?sslmode=verify-full&sslmode=disable` },
    ],
    // pg keeps the LAST sslmode, so this one connects with verify-full; it is refused anyway, because "exactly once" leaves no reading
    // to guess. Added after the mutation proof of N435: "the last one wins" passed every worker test until this case.
    [
      "a database URL with two sslmode values, verify-full last",
      "RUNTIME_DATABASE_URL",
      { RUNTIME_DATABASE_URL: `${runtimeUrl}?sslmode=disable&sslmode=verify-full` },
    ],
  ])("production refuses %s", (_name, variable, change) => {
    const message = messageOf(() => loadEnv({ ...production, ...change }));
    expect(message).toContain(variable);
    // The same value is fine outside production: the refusal is the production rule, not the value.
    expect(() => loadEnv({ ...production, ...change, NODE_ENV: "development" })).not.toThrow();
  });

  it("an invalid configuration prints names and rules only: a run-time sentinel in every variable never appears", () => {
    const sentinel = `sentinel-${randomBytes(12).toString("hex")}`;
    const everything = Object.fromEntries(
      [
        "NODE_ENV",
        "RUNTIME_DATABASE_URL",
        "LOG_LEVEL",
        "SHUTDOWN_TIMEOUT_MS",
        "MAIL_TRANSPORT",
        "SMTP_HOST",
        "SMTP_PORT",
        "SMTP_SECURE",
        "SMTP_USER",
        "SMTP_PASSWORD",
        "MAIL_FROM",
        "APP_BASE_URL",
      ].map((name) => [name, sentinel]),
    );
    const message = messageOf(() => loadEnv(everything));
    expect(message).not.toContain(sentinel);
    for (const name of [
      "NODE_ENV",
      "RUNTIME_DATABASE_URL",
      "SMTP_PORT",
      "SMTP_SECURE",
      "MAIL_FROM",
      "MAIL_TRANSPORT",
    ]) {
      expect(message).toContain(name);
    }
    // A sentinel password inside an otherwise well-formed URL, and a base URL that holds one.
    const password = randomBytes(12).toString("hex");
    const withPassword = messageOf(() =>
      loadEnv({
        ...base,
        RUNTIME_DATABASE_URL: `mysql://user:${password}@host/db`,
        APP_BASE_URL: `https://user:${password}@app.example.test`,
        SMTP_PASSWORD: password,
      }),
    );
    expect(withPassword).not.toContain(password);
    // The cross-field rules (here APP_BASE_URL) run once every single field is valid, so they are checked on their own.
    const baseUrlOnly = messageOf(() =>
      loadEnv({ ...base, APP_BASE_URL: `https://user:${password}@app.example.test` }),
    );
    expect(baseUrlOnly).toContain("APP_BASE_URL");
    expect(baseUrlOnly).not.toContain(password);
  });

  it("has no JOBS_CONCURRENCY: the concurrency of a queue is its policy in the registry (note N179)", () => {
    expect(Object.keys(loadEnv({ ...base, JOBS_CONCURRENCY: "9" }))).not.toContain(
      "JOBS_CONCURRENCY",
    );
  });
});

describe("going-public stop 2: the database URL's TLS rule never prints the URL", () => {
  it("a refused production URL names the variable and not its run-time password", () => {
    const secret = randomBytes(12).toString("hex");
    const message = messageOf(() =>
      loadEnv({
        ...production,
        RUNTIME_DATABASE_URL: `postgres://saas_runtime:${secret}@db.example.test/app`,
      }),
    );
    expect(message).toMatch(
      /RUNTIME_DATABASE_URL: must carry sslmode=verify-full exactly once in production/,
    );
    expect(message).not.toContain(secret);
  });
});
