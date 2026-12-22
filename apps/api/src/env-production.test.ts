import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EnvError, loadEnv } from "./env.js";

// Going-public stop 2 (ADR 0016; notes N427, N431, N435): the API's three new production refinements. Each refusal names the variable and
// NEVER prints a value; the database password in every URL here is a run-time sentinel (CLAUDE.md rule 15, note N84). Each refusal has its
// control: the same value accepted outside production, or the right value accepted in production.

const password = () => randomBytes(12).toString("hex");
const url = (secret: string, query = "") =>
  `postgres://saas_runtime:${secret}@db.example.test:5432/app${query}`;

const production = (overrides: Record<string, string | undefined> = {}) => {
  const source: Record<string, string> = {
    NODE_ENV: "production",
    RUNTIME_DATABASE_URL: url(password(), "?sslmode=verify-full"),
    APP_BASE_URL: "https://app.example.test",
    RATE_LIMIT_KEY_SECRET: randomBytes(32).toString("base64url"),
    TRUSTED_PROXY_HOPS: "2",
    SIGNUP_ENABLED: "false",
    DEMO_ENABLED: "false",
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete source[key];
    else source[key] = value;
  }
  return source;
};
const development = (overrides: Record<string, string | undefined> = {}) => {
  const source = production(overrides);
  source["NODE_ENV"] = "development";
  return source;
};

function messageOf(source: Record<string, string>): string {
  try {
    loadEnv(source);
  } catch (error) {
    if (error instanceof EnvError) return error.message;
    throw error;
  }
  throw new Error("expected loadEnv to throw an EnvError");
}

describe("control: a complete production configuration", () => {
  it("is accepted, with the proxy count and the sign-up setting read", () => {
    const env = loadEnv(production());
    expect(env.TRUSTED_PROXY_HOPS).toBe(2);
    expect(env.SIGNUP_ENABLED).toBe(false);
    expect(loadEnv(production({ SIGNUP_ENABLED: "true" })).SIGNUP_ENABLED).toBe(true);
  });
});

describe("TRUSTED_PROXY_HOPS in production: required, and at least 1 (Caddy stands in front, D6)", () => {
  it("missing is refused, naming the variable", () => {
    expect(messageOf(production({ TRUSTED_PROXY_HOPS: undefined }))).toMatch(
      /TRUSTED_PROXY_HOPS: is required in production/,
    );
  });

  it("0 is refused", () => {
    expect(messageOf(production({ TRUSTED_PROXY_HOPS: "0" }))).toMatch(
      /TRUSTED_PROXY_HOPS: must be at least 1 in production/,
    );
  });

  it("control: 1 is accepted in production, and missing or 0 outside it", () => {
    expect(loadEnv(production({ TRUSTED_PROXY_HOPS: "1" })).TRUSTED_PROXY_HOPS).toBe(1);
    expect(
      loadEnv(development({ TRUSTED_PROXY_HOPS: undefined })).TRUSTED_PROXY_HOPS,
    ).toBeUndefined();
    expect(loadEnv(development({ TRUSTED_PROXY_HOPS: "0" })).TRUSTED_PROXY_HOPS).toBe(0);
  });
});

describe("SIGNUP_ENABLED (ADR 0016 D4): required in production, true or false only", () => {
  it("missing is refused in production, naming the variable", () => {
    expect(messageOf(production({ SIGNUP_ENABLED: undefined }))).toMatch(
      /SIGNUP_ENABLED: is required in production/,
    );
  });

  it("control: missing outside production means open, today's behaviour", () => {
    expect(loadEnv(development({ SIGNUP_ENABLED: undefined })).SIGNUP_ENABLED).toBe(true);
  });

  it.each(["", "1", "0", "yes", "no", "TRUE", "False", " true"])(
    '%j is refused in every environment (z.coerce.boolean would read "false" as true)',
    (value) => {
      expect(messageOf(production({ SIGNUP_ENABLED: value }))).toMatch(
        /SIGNUP_ENABLED: must be true or false/,
      );
      expect(messageOf(development({ SIGNUP_ENABLED: value }))).toMatch(
        /SIGNUP_ENABLED: must be true or false/,
      );
    },
  );

  it("the refused value is never printed", () => {
    const value = password();
    const message = messageOf(production({ SIGNUP_ENABLED: value }));
    expect(message).toContain("SIGNUP_ENABLED");
    expect(message).not.toContain(value);
  });
});

describe("DEMO_ENABLED (going-public stop 6.2): required in production, true or false only, off by default elsewhere", () => {
  it("missing is refused in production, naming the variable", () => {
    expect(messageOf(production({ DEMO_ENABLED: undefined }))).toMatch(
      /DEMO_ENABLED: is required in production/,
    );
  });

  it("control: both values are read in production, and missing outside production means off, today's behaviour", () => {
    expect(loadEnv(production()).DEMO_ENABLED).toBe(false);
    expect(loadEnv(production({ DEMO_ENABLED: "true" })).DEMO_ENABLED).toBe(true);
    expect(loadEnv(development({ DEMO_ENABLED: undefined })).DEMO_ENABLED).toBe(false);
    expect(loadEnv(development({ DEMO_ENABLED: "true" })).DEMO_ENABLED).toBe(true);
  });

  it.each(["", "1", "yes", "TRUE", " true"])("%j is refused in every environment", (value) => {
    expect(messageOf(production({ DEMO_ENABLED: value }))).toMatch(
      /DEMO_ENABLED: must be true or false/,
    );
    expect(messageOf(development({ DEMO_ENABLED: value }))).toMatch(
      /DEMO_ENABLED: must be true or false/,
    );
  });

  it("the refused value is never printed", () => {
    const value = password();
    const message = messageOf(production({ DEMO_ENABLED: value }));
    expect(message).toContain("DEMO_ENABLED");
    expect(message).not.toContain(value);
  });
});

describe("RUNTIME_DATABASE_URL in production: exactly one sslmode=verify-full (F4, N431: TLS ends at Neon's proxy, so it is checked here)", () => {
  it.each([
    ["no sslmode at all", ""],
    ["sslmode=disable", "?sslmode=disable"],
    [
      "sslmode=require (pg reads it as verify-full today, but warns that will change)",
      "?sslmode=require",
    ],
    ["sslmode=verify-ca (the certificate, not the name)", "?sslmode=verify-ca"],
    ["sslmode=prefer", "?sslmode=prefer"],
    ["sslmode=no-verify", "?sslmode=no-verify"],
    ["verify-full then disable (pg keeps the LAST one)", "?sslmode=verify-full&sslmode=disable"],
    ["disable then verify-full", "?sslmode=disable&sslmode=verify-full"],
    ["verify-full twice", "?sslmode=verify-full&sslmode=verify-full"],
    ["a second sslmode hidden by an escape in its name", "?sslmode=verify-full&ssl%6Dode=disable"],
    ["another case (VERIFY-FULL)", "?sslmode=VERIFY-FULL"],
    // A name that cannot be decoded might be `sslmode`, so it is refused. (A malformed escape in another parameter's VALUE is accepted:
    // that value is never read. The first version of this case put it there and failed, rightly; see N435.)
    ["a malformed escape in a parameter's name", "?sslmode=verify-full&%E0%A4%A=disable"],
    ["verify-full only in the fragment", "#sslmode=verify-full"],
  ])("refuses %s, naming the variable and never printing the password", (_case, query) => {
    const secret = password();
    const message = messageOf(production({ RUNTIME_DATABASE_URL: url(secret, query) }));
    expect(message).toMatch(
      /RUNTIME_DATABASE_URL: must carry sslmode=verify-full exactly once in production/,
    );
    expect(message).not.toContain(secret);
  });

  it("control: verify-full is accepted among other parameters, and an escaped name that decodes to it counts", () => {
    expect(() =>
      loadEnv(
        production({
          RUNTIME_DATABASE_URL: url(password(), "?application_name=api&sslmode=verify-full"),
        }),
      ),
    ).not.toThrow();
    expect(() =>
      loadEnv(production({ RUNTIME_DATABASE_URL: url(password(), "?ssl%6Dode=verify-full") })),
    ).not.toThrow();
  });

  it("control: a malformed escape in another parameter's value is accepted (it is never read, and pg tolerates it)", () => {
    expect(() =>
      loadEnv(
        production({ RUNTIME_DATABASE_URL: url(password(), "?sslmode=verify-full&x=%E0%A4%A") }),
      ),
    ).not.toThrow();
  });

  it("control: outside production a local URL without TLS is accepted", () => {
    expect(() => loadEnv(development({ RUNTIME_DATABASE_URL: url(password()) }))).not.toThrow();
  });
});
