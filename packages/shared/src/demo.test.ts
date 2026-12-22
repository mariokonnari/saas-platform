import { describe, expect, it } from "vitest";
import { RATE_LIMIT_BUCKETS } from "./auth-policy.js";
import {
  DEMO_GLOBAL_PER_DAY,
  demoFullBodySchema,
  demoSwitchBodySchema,
  isDemoAddress,
  isReservedDemoAddress,
} from "./demo.js";

// The demo's shared rules (going-public stop 6.2; N450, N451): the reserved domain both ways (M9), the cap from the Q1 rule, and the
// wire shapes of the switch and the "demo is full" answer.

describe("the reserved domain", () => {
  it.each(["ada@demo.example", "Ada@Demo.Example", "  ada@demo.example  ", "a.b+c@demo.example"])(
    "%j is a demo address, and reserved",
    (email) => {
      expect(isDemoAddress(email)).toBe(true);
      expect(isReservedDemoAddress(email)).toBe(true);
    },
  );

  it.each(["ada@team.demo.example", "ada@a.b.demo.example"])(
    "%j is reserved (a subdomain) but not an address a demo invites",
    (email) => {
      expect(isDemoAddress(email)).toBe(false);
      expect(isReservedDemoAddress(email)).toBe(true);
    },
  );

  it.each([
    "ada@example.test",
    "ada@demo.example.test",
    "ada@notdemo.example",
    "ada@demoexample",
    "@demo.example",
    "demo.example",
    "",
  ])("%j is neither", (email) => {
    expect(isDemoAddress(email)).toBe(false);
    expect(isReservedDemoAddress(email)).toBe(email === "@demo.example");
  });

  it("an address with two @ is judged by its last domain, as a mailer would deliver it", () => {
    expect(isReservedDemoAddress("ada@demo.example@example.test")).toBe(false);
    expect(isReservedDemoAddress("ada@example.test@demo.example")).toBe(true);
  });
});

describe("the global cap (the Q1 rule, N450)", () => {
  it("is 20 a day, and the global bucket is that number in a UTC day", () => {
    expect(DEMO_GLOBAL_PER_DAY).toBe(20);
    expect(RATE_LIMIT_BUCKETS["demo-start-global"]).toEqual({
      key: "global",
      max: DEMO_GLOBAL_PER_DAY,
      windowSeconds: 86_400,
    });
    // (V + K) x S x H <= m x (L - U): 20 x 203,776 x 125 = 509,440,000 <= 531,628,032, and 21 is over.
    const room = 0.5 * (1024 ** 3 - 10 * 1024 ** 2);
    expect(DEMO_GLOBAL_PER_DAY * 203_776 * 125).toBeLessThanOrEqual(room);
    expect((DEMO_GLOBAL_PER_DAY + 1) * 203_776 * 125).toBeGreaterThan(room);
  });
});

describe("the wire shapes", () => {
  it("the switch takes exactly a userId", () => {
    expect(demoSwitchBodySchema.safeParse({ userId: "x" }).success).toBe(true);
    expect(demoSwitchBodySchema.safeParse({}).success).toBe(false);
    expect(demoSwitchBodySchema.safeParse({ userId: "x", organizationId: "y" }).success).toBe(
      false,
    );
  });

  it("the full answer has a time or null, and nothing else", () => {
    const full = {
      error: { code: "demo_full", message: "The demo is full" },
      reopensAt: null,
      requestId: "r",
    };
    expect(demoFullBodySchema.safeParse(full).success).toBe(true);
    expect(
      demoFullBodySchema.safeParse({ ...full, reopensAt: new Date().toISOString() }).success,
    ).toBe(true);
    expect(demoFullBodySchema.safeParse({ ...full, extra: 1 }).success).toBe(false);
  });
});
