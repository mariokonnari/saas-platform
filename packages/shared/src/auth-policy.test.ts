import { describe, expect, it } from "vitest";
import {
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
