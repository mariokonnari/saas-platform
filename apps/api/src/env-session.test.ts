import { randomBytes } from "node:crypto";
import {
  RATE_LIMIT_KEY_SECRET_DEV_VALUE,
  SESSION_ABSOLUTE_SECONDS_DEFAULT,
  SESSION_COOKIE_NAME_DEFAULT,
  SESSION_IDLE_SECONDS_DEFAULT,
  SESSION_TOUCH_SECONDS_DEFAULT,
} from "@saas/shared";
import { describe, expect, it } from "vitest";
import { appOriginFrom, EnvError, loadEnv, sessionSettingsFrom } from "./env.js";

// Auth stop 3a, item 8: the session and cookie settings of the API environment. They fail at startup, name the variable and the
// rule, and NEVER print a value. The values that must not appear are made at run time (CLAUDE.md rule 15, note N84).

const runtimeUrl = "postgres://runtime:pw@127.0.0.1:5432/db";
const rateLimitKey = randomBytes(32).toString("base64url");
const base = {
  RUNTIME_DATABASE_URL: runtimeUrl,
  APP_BASE_URL: "http://127.0.0.1:5180",
  RATE_LIMIT_KEY_SECRET: rateLimitKey,
};
// Going-public stop 2: production also needs TRUSTED_PROXY_HOPS, SIGNUP_ENABLED and a verify-full URL, and since stop 6.2 DEMO_ENABLED
// (env-production.test.ts tests them).
const production = {
  ...base,
  NODE_ENV: "production",
  APP_BASE_URL: "https://app.example.test",
  RUNTIME_DATABASE_URL: `${runtimeUrl}?sslmode=verify-full`,
  TRUSTED_PROXY_HOPS: "2",
  SIGNUP_ENABLED: "false",
  DEMO_ENABLED: "false",
};
const sentinel = () => randomBytes(12).toString("hex");

function messageOf(source: Record<string, string>): string {
  try {
    loadEnv(source);
  } catch (error) {
    if (error instanceof EnvError) return error.message;
    throw error;
  }
  throw new Error("expected loadEnv to throw an EnvError");
}

describe("the defaults are the ADR's", () => {
  it("7 days idle, 30 days absolute, a 5-minute touch interval, the __Host-sid cookie, no proxy trusted", () => {
    const env = loadEnv(base);
    expect(env.SESSION_COOKIE_NAME).toBe("__Host-sid");
    expect(env.SESSION_IDLE_SECONDS).toBe(604_800);
    expect(env.SESSION_ABSOLUTE_SECONDS).toBe(2_592_000);
    expect(env.SESSION_TOUCH_SECONDS).toBe(300);
    expect(env.TRUSTED_PROXY_HOPS).toBeUndefined();
    expect(env.NODE_ENV).toBe("development");
    // And the constants are the same numbers (so a change of one is a visible change of this test).
    expect(SESSION_COOKIE_NAME_DEFAULT).toBe("__Host-sid");
    expect(SESSION_IDLE_SECONDS_DEFAULT).toBe(7 * 24 * 3600);
    expect(SESSION_ABSOLUTE_SECONDS_DEFAULT).toBe(30 * 24 * 3600);
    expect(SESSION_TOUCH_SECONDS_DEFAULT).toBe(5 * 60);
  });

  it("production accepts the defaults", () => {
    expect(() => loadEnv(production)).not.toThrow();
  });
});

describe("valid settings are read as numbers and names", () => {
  it("reads every setting", () => {
    const env = loadEnv({
      ...base,
      SESSION_COOKIE_NAME: "dev-sid",
      SESSION_IDLE_SECONDS: "3600",
      SESSION_ABSOLUTE_SECONDS: "7200",
      SESSION_TOUCH_SECONDS: "30",
      TRUSTED_PROXY_HOPS: "2",
    });
    expect(env).toMatchObject({
      SESSION_COOKIE_NAME: "dev-sid",
      SESSION_IDLE_SECONDS: 3600,
      SESSION_ABSOLUTE_SECONDS: 7200,
      SESSION_TOUCH_SECONDS: 30,
      TRUSTED_PROXY_HOPS: 2,
    });
  });

  it("TRUSTED_PROXY_HOPS 0 is read as 0 (no proxy), and 10 is the most", () => {
    expect(loadEnv({ ...base, TRUSTED_PROXY_HOPS: "0" }).TRUSTED_PROXY_HOPS).toBe(0);
    expect(loadEnv({ ...base, TRUSTED_PROXY_HOPS: "10" }).TRUSTED_PROXY_HOPS).toBe(10);
  });
});

describe("an invalid setting fails at startup, names the variable, and never prints the value", () => {
  it.each([
    ["SESSION_COOKIE_NAME", (s: string) => `${s}=;`],
    ["SESSION_COOKIE_NAME", (s: string) => `${s} ${s}`],
    ["SESSION_COOKIE_NAME", (s: string) => `${s}\n${s}`],
    ["SESSION_COOKIE_NAME", (s: string) => s.repeat(4)],
    ["SESSION_IDLE_SECONDS", (s: string) => `x${s}`],
    ["SESSION_IDLE_SECONDS", (s: string) => `1e3${s}`],
    ["SESSION_ABSOLUTE_SECONDS", (s: string) => `-${s}`],
    ["SESSION_ABSOLUTE_SECONDS", (s: string) => `0x${s}`],
    ["SESSION_TOUCH_SECONDS", (s: string) => `1.5${s}`],
    ["SESSION_TOUCH_SECONDS", (s: string) => ` 5${s}`],
    ["TRUSTED_PROXY_HOPS", (s: string) => `true${s}`],
    ["TRUSTED_PROXY_HOPS", (s: string) => `1${s}`],
    ["TRUSTED_PROXY_HOPS", (s: string) => `-${s}`],
  ])("%s with a malformed value", (variable, make) => {
    const value = make(sentinel());
    const message = messageOf({ ...base, [variable]: value });
    expect(message).toContain(variable);
    expect(message).not.toContain(value);
    expect(message).not.toContain(value.trim());
  });

  it.each([
    ["an empty cookie name", { SESSION_COOKIE_NAME: "" }, "SESSION_COOKIE_NAME"],
    ["an empty idle lifetime", { SESSION_IDLE_SECONDS: "" }, "SESSION_IDLE_SECONDS"],
    ["an empty absolute lifetime", { SESSION_ABSOLUTE_SECONDS: "" }, "SESSION_ABSOLUTE_SECONDS"],
    ["an empty touch interval", { SESSION_TOUCH_SECONDS: "" }, "SESSION_TOUCH_SECONDS"],
    ["an empty proxy count (not read as 0)", { TRUSTED_PROXY_HOPS: "" }, "TRUSTED_PROXY_HOPS"],
    ["a lifetime of a few seconds", { SESSION_IDLE_SECONDS: "5" }, "SESSION_IDLE_SECONDS"],
    [
      "a lifetime of centuries",
      { SESSION_ABSOLUTE_SECONDS: "9999999999" },
      "SESSION_ABSOLUTE_SECONDS",
    ],
    ["more than ten proxies", { TRUSTED_PROXY_HOPS: "11" }, "TRUSTED_PROXY_HOPS"],
    ["true as the proxy count", { TRUSTED_PROXY_HOPS: "true" }, "TRUSTED_PROXY_HOPS"],
    ["a NODE_ENV that is not one of the three", { NODE_ENV: "staging" }, "NODE_ENV"],
  ])("rejects %s", (_name, change, variable) => {
    expect(messageOf({ ...base, ...change })).toContain(variable);
  });

  it("every message lists ALL the invalid variables, one line each", () => {
    const message = messageOf({
      ...base,
      SESSION_COOKIE_NAME: "a b",
      SESSION_IDLE_SECONDS: "x",
      TRUSTED_PROXY_HOPS: "99",
    });
    for (const variable of ["SESSION_COOKIE_NAME", "SESSION_IDLE_SECONDS", "TRUSTED_PROXY_HOPS"]) {
      expect(message).toContain(variable);
    }
  });
});

describe("rules that need two settings", () => {
  it("the idle lifetime may not be longer than the absolute one", () => {
    const message = messageOf({
      ...base,
      SESSION_IDLE_SECONDS: "7200",
      SESSION_ABSOLUTE_SECONDS: "3600",
    });
    expect(message).toContain("SESSION_IDLE_SECONDS");
    expect(message).toContain("SESSION_ABSOLUTE_SECONDS");
  });

  it("the touch interval may not be longer than the idle lifetime", () => {
    expect(
      messageOf({ ...base, SESSION_IDLE_SECONDS: "600", SESSION_TOUCH_SECONDS: "601" }),
    ).toContain("SESSION_TOUCH_SECONDS");
  });

  it("equal values are fine (the boundary)", () => {
    expect(() =>
      loadEnv({ ...base, SESSION_IDLE_SECONDS: "3600", SESSION_ABSOLUTE_SECONDS: "3600" }),
    ).not.toThrow();
    expect(() =>
      loadEnv({ ...base, SESSION_IDLE_SECONDS: "600", SESSION_TOUCH_SECONDS: "600" }),
    ).not.toThrow();
  });
});

describe("production refinements", () => {
  it("refuses a cookie name without the __Host- prefix, naming the variable and never the name", () => {
    const name = `sid${sentinel()}`;
    const message = messageOf({ ...production, SESSION_COOKIE_NAME: name });
    expect(message).toContain("SESSION_COOKIE_NAME");
    expect(message).toContain("__Host-");
    expect(message).not.toContain(name);
  });

  it("accepts another __Host- name in production, and any valid name outside it", () => {
    expect(() => loadEnv({ ...production, SESSION_COOKIE_NAME: "__Host-other" })).not.toThrow();
    expect(() => loadEnv({ ...base, NODE_ENV: "test", SESSION_COOKIE_NAME: "sid" })).not.toThrow();
    expect(() => loadEnv({ ...base, SESSION_COOKIE_NAME: "sid" })).not.toThrow();
  });

  it("refuses a longer idle lifetime than the ADR's 7 days, a longer absolute one than 30 days, and a touch interval under a minute", () => {
    const idle = messageOf({
      ...production,
      SESSION_IDLE_SECONDS: "9876543",
      SESSION_ABSOLUTE_SECONDS: "9876543",
    });
    expect(idle).toContain("SESSION_IDLE_SECONDS");
    expect(idle).not.toContain("9876543");

    const absolute = messageOf({ ...production, SESSION_ABSOLUTE_SECONDS: "9876543" });
    expect(absolute).toContain("SESSION_ABSOLUTE_SECONDS");
    expect(absolute).not.toContain("9876543");

    const touch = messageOf({ ...production, SESSION_TOUCH_SECONDS: "59" });
    expect(touch).toContain("SESSION_TOUCH_SECONDS");
  });

  it("the same settings are accepted outside production", () => {
    expect(() =>
      loadEnv({
        ...base,
        NODE_ENV: "development",
        SESSION_IDLE_SECONDS: "9876543",
        SESSION_ABSOLUTE_SECONDS: "9876543",
        SESSION_TOUCH_SECONDS: "1",
      }),
    ).not.toThrow();
  });

  it("the ADR's values are exactly at the production limit (the boundary is accepted)", () => {
    expect(() =>
      loadEnv({
        ...production,
        SESSION_IDLE_SECONDS: "604800",
        SESSION_ABSOLUTE_SECONDS: "2592000",
        SESSION_TOUCH_SECONDS: "60",
      }),
    ).not.toThrow();
  });
});

describe("APP_BASE_URL and the settings the guards read (auth stop 3b)", () => {
  it("is required, and the message names it", () => {
    expect(
      messageOf({ RUNTIME_DATABASE_URL: runtimeUrl, RATE_LIMIT_KEY_SECRET: rateLimitKey }),
    ).toContain("APP_BASE_URL");
  });

  it("production refuses http, naming the variable and never the value", () => {
    const value = `http://${sentinel()}.example.test`;
    const message = messageOf({ ...production, APP_BASE_URL: value });
    expect(message).toContain("APP_BASE_URL");
    expect(message).not.toContain(value);
  });

  it("control: http is accepted outside production", () => {
    expect(() => loadEnv({ ...base, APP_BASE_URL: "http://127.0.0.1:5180" })).not.toThrow();
  });

  it("the origin is the scheme, host and port, with no path or trailing slash", () => {
    const env = loadEnv({ ...base, APP_BASE_URL: "https://app.example.test:8443/some/path/" });
    expect(appOriginFrom(env)).toBe("https://app.example.test:8443");
  });

  it("a malformed value is refused and not printed", () => {
    const value = `not a url ${sentinel()}`;
    const message = messageOf({ ...base, APP_BASE_URL: value });
    expect(message).toContain("APP_BASE_URL");
    expect(message).not.toContain(value);
  });

  it("sessionSettingsFrom carries the four settings", () => {
    expect(sessionSettingsFrom(loadEnv(base))).toEqual({
      cookieName: "__Host-sid",
      idleSeconds: 604_800,
      absoluteSeconds: 2_592_000,
      touchSeconds: 300,
    });
  });
});

describe("RATE_LIMIT_KEY_SECRET (auth stop 4, note N218)", () => {
  it("is required, and the message names it", () => {
    expect(
      messageOf({ RUNTIME_DATABASE_URL: runtimeUrl, APP_BASE_URL: "http://127.0.0.1:5180" }),
    ).toContain("RATE_LIMIT_KEY_SECRET");
  });

  it("too short is refused, naming the variable and never the value", () => {
    const value = sentinel();
    const message = messageOf({ ...base, RATE_LIMIT_KEY_SECRET: value });
    expect(message).toContain("RATE_LIMIT_KEY_SECRET");
    expect(message).not.toContain(value);
  });

  it("production refuses the development value, and never prints it", () => {
    const message = messageOf({
      ...production,
      RATE_LIMIT_KEY_SECRET: RATE_LIMIT_KEY_SECRET_DEV_VALUE,
    });
    expect(message).toContain("RATE_LIMIT_KEY_SECRET");
    expect(message).not.toContain(RATE_LIMIT_KEY_SECRET_DEV_VALUE);
  });

  it("control: development accepts the development value, and production accepts a real one", () => {
    expect(() =>
      loadEnv({ ...base, RATE_LIMIT_KEY_SECRET: RATE_LIMIT_KEY_SECRET_DEV_VALUE }),
    ).not.toThrow();
    expect(() => loadEnv(production)).not.toThrow();
  });
});
