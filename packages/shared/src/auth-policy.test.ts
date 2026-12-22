import { describe, expect, it } from "vitest";
import {
  RATE_LIMIT_BUCKETS,
  RATE_LIMIT_KEY_SECRET_DEV_VALUE,
  RATE_LIMIT_RETENTION_SECONDS,
  RATE_LIMIT_CLEANUP_AFTER_SECONDS,
  RATE_LIMIT_CLEANUP_MARGIN_SECONDS,
  AUTH_CLEANUP_BATCH_SIZE,
  rateLimitKeySecretSchema,
  PASSWORD_MAX_CODE_POINTS,
  PASSWORD_MIN_CODE_POINTS,
  SESSION_PRODUCTION,
  sessionAbsoluteSecondsSchema,
  sessionCookieNameSchema,
  sessionSettingsProblems,
  sessionTouchSecondsSchema,
  trustedProxyHopsSchema,
  type SessionSettings,
} from "./auth-policy.js";

// The fragments of auth-policy.ts, alone. The API's env.test files prove them through loadEnv; these pin the edges.

const ok: SessionSettings = {
  cookieName: "__Host-sid",
  idleSeconds: 604_800,
  absoluteSeconds: 2_592_000,
  touchSeconds: 300,
};

describe("the password length bounds", () => {
  it("are the ADR's 12 and 128: written out here, so changing the one definition is a visible change of a test", () => {
    expect([PASSWORD_MIN_CODE_POINTS, PASSWORD_MAX_CODE_POINTS]).toEqual([12, 128]);
  });
});

describe("sessionCookieNameSchema", () => {
  it.each(["__Host-sid", "sid", "a", "x".repeat(64), "A.b_c-d~e!#$%&'*+^`|"])(
    "accepts %s",
    (name) => {
      expect(sessionCookieNameSchema.safeParse(name).success).toBe(true);
    },
  );

  it.each([
    "",
    "x".repeat(65),
    "a b",
    "a=b",
    "a;b",
    "a,b",
    "a\tb",
    "a\nb",
    "é",
    'a"b',
    "a(b)",
    "a/b",
  ])("rejects %j", (name) => {
    expect(sessionCookieNameSchema.safeParse(name).success).toBe(false);
  });
});

describe("the seconds fragments", () => {
  it("read plain digits as numbers", () => {
    expect(sessionAbsoluteSecondsSchema.parse("3600")).toBe(3600);
    expect(sessionTouchSecondsSchema.parse("1")).toBe(1);
  });

  it.each(["0", "-1", "01", "1e3", "0x10", " 5", "5 ", "1.5", "abc", "", "99999999999"])(
    "rejects %j",
    (text) => {
      expect(sessionAbsoluteSecondsSchema.safeParse(text).success).toBe(false);
      expect(sessionTouchSecondsSchema.safeParse(text).success).toBe(false);
    },
  );

  it("a lifetime has a floor of a minute, a touch interval of a second", () => {
    expect(sessionAbsoluteSecondsSchema.safeParse("59").success).toBe(false);
    expect(sessionAbsoluteSecondsSchema.safeParse("60").success).toBe(true);
    expect(sessionTouchSecondsSchema.safeParse("1").success).toBe(true);
  });
});

describe("trustedProxyHopsSchema", () => {
  it.each([
    ["0", 0],
    ["1", 1],
    ["10", 10],
  ])("reads %s", (text, hops) => {
    expect(trustedProxyHopsSchema.parse(text)).toBe(hops);
  });

  it.each(["11", "99", "-1", "01", "1.0", "true", "", " 1", "1e1"])("rejects %j", (text) => {
    expect(trustedProxyHopsSchema.safeParse(text).success).toBe(false);
  });
});

describe("sessionSettingsProblems", () => {
  it("the ADR's values are fine in both modes", () => {
    expect(sessionSettingsProblems(ok, false)).toEqual([]);
    expect(sessionSettingsProblems(ok, true)).toEqual([]);
  });

  it("names the variable of each problem", () => {
    const problems = sessionSettingsProblems(
      { cookieName: "sid", idleSeconds: 10_000_000, absoluteSeconds: 10_000_000, touchSeconds: 30 },
      true,
    );
    expect(problems.map((p) => p.variable).sort()).toEqual([
      "SESSION_ABSOLUTE_SECONDS",
      "SESSION_COOKIE_NAME",
      "SESSION_IDLE_SECONDS",
      "SESSION_TOUCH_SECONDS",
    ]);
  });

  it("no sentence carries a number from the settings (only the limits)", () => {
    const problems = sessionSettingsProblems(
      { cookieName: "sid", idleSeconds: 9_876_543, absoluteSeconds: 9_876_543, touchSeconds: 30 },
      true,
    );
    for (const problem of problems) {
      expect(problem.message).not.toContain("9876543");
      expect(problem.message).not.toContain("sid ");
    }
  });

  it("the production limits are the ADR's", () => {
    expect(SESSION_PRODUCTION.maxIdleSeconds).toBe(7 * 24 * 3600);
    expect(SESSION_PRODUCTION.maxAbsoluteSeconds).toBe(30 * 24 * 3600);
  });
});

describe("the rate limits (ADR 0013 D4)", () => {
  it("are the values of the ADR, written out here", () => {
    expect(RATE_LIMIT_BUCKETS).toEqual({
      "login-address": { key: "address", max: 30, windowSeconds: 900 },
      "login-account": { key: "account", max: 10, windowSeconds: 900 },
      "sign-up-address": { key: "address", max: 10, windowSeconds: 3600 },
      "sign-up-account": { key: "account", max: 3, windowSeconds: 3600 },
      "verify-address": { key: "address", max: 30, windowSeconds: 900 },
      "forgot-address": { key: "address", max: 10, windowSeconds: 3600 },
      "forgot-account": { key: "account", max: 3, windowSeconds: 3600 },
      "resend-address": { key: "address", max: 10, windowSeconds: 3600 },
      "resend-account": { key: "account", max: 3, windowSeconds: 3600 },
      "reset-address": { key: "address", max: 30, windowSeconds: 900 },
      "change-password-account": RATE_LIMIT_BUCKETS["change-password-account"],
      // ADR 0014 "Rate limits" (orgs-and-invites stop 5), its numbers written out.
      "invitation-create-organization": { key: "organization", max: 50, windowSeconds: 86_400 },
      "invitation-create-actor": { key: "user", max: 20, windowSeconds: 3600 },
      "organization-create-user": { key: "user", max: 10, windowSeconds: 86_400 },
      "invitation-link-address": { key: "address", max: 30, windowSeconds: 900 },
      // ADR 0015 D3 = A (projects step stop 3), its numbers written out.
      "project-write-user": { key: "user", max: 120, windowSeconds: 3600 },
      // The demo (going-public stop 6.2; N449 Q3, N450), its numbers written out.
      "demo-start-address": { key: "address", max: 3, windowSeconds: 3600 },
      "demo-start-address-day": { key: "address", max: 10, windowSeconds: 86_400 },
      "demo-start-global": { key: "global", max: 20, windowSeconds: 86_400 },
      "demo-write": { key: "demo", max: 50, windowSeconds: 86_400 },
      "demo-invitation": { key: "demo", max: 10, windowSeconds: 86_400 },
    });
    // The per-user bucket of change password (note N226), held to its numbers here.
    expect(RATE_LIMIT_BUCKETS["change-password-account"]).toEqual({
      key: "user",
      max: 5,
      windowSeconds: 3600,
    });
  });

  it("every bucket name is one the data layer accepts", () => {
    for (const name of Object.keys(RATE_LIMIT_BUCKETS)) expect(name).toMatch(/^[a-z][a-z-]{0,39}$/);
  });

  it("the retention covers the longest window", () => {
    const longest = Math.max(...Object.values(RATE_LIMIT_BUCKETS).map((b) => b.windowSeconds));
    expect(RATE_LIMIT_RETENTION_SECONDS).toBeGreaterThanOrEqual(longest);
    // A day since orgs-and-invites stop 5 (the invitation and organization buckets of ADR 0014); an hour before.
    expect(RATE_LIMIT_RETENTION_SECONDS).toBe(86_400);
  });

  it("the cleanup deletes a window only after the retention plus the margin (stop 6): derived, never a second number", () => {
    expect(RATE_LIMIT_CLEANUP_MARGIN_SECONDS).toBe(300);
    expect(RATE_LIMIT_CLEANUP_AFTER_SECONDS).toBe(
      RATE_LIMIT_RETENTION_SECONDS + RATE_LIMIT_CLEANUP_MARGIN_SECONDS,
    );
    expect(RATE_LIMIT_CLEANUP_AFTER_SECONDS).toBeGreaterThan(RATE_LIMIT_RETENTION_SECONDS);
  });

  it("the cleanup's batch size is 1000 (note N229), within the data layer's bound of 10,000", () => {
    expect(AUTH_CLEANUP_BATCH_SIZE).toBe(1000);
    expect(AUTH_CLEANUP_BATCH_SIZE).toBeLessThanOrEqual(10_000);
  });
});

describe("rateLimitKeySecretSchema", () => {
  it("accepts 43 characters of base64url, and the development value", () => {
    expect(rateLimitKeySecretSchema.safeParse("A".repeat(43)).success).toBe(true);
    expect(rateLimitKeySecretSchema.safeParse(RATE_LIMIT_KEY_SECRET_DEV_VALUE).success).toBe(true);
  });

  it.each(["", "short", "A".repeat(42), `${"A".repeat(42)}=`, `${"A".repeat(42)} `])(
    "refuses %j",
    (value) => {
      expect(rateLimitKeySecretSchema.safeParse(value).success).toBe(false);
    },
  );
});
