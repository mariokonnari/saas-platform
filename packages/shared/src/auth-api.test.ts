import { describe, expect, it } from "vitest";
import {
  authMeQuerySchema,
  authMeResponseSchema,
  CSRF_HEADER,
  CSRF_REJECTED_CODE,
} from "./auth-api.js";

const valid = () => ({
  user: {
    id: "11111111-1111-4111-8111-111111111111",
    name: "A person",
    email: "person@example.test",
    emailVerifiedAt: new Date().toISOString(),
  },
  csrfToken: "A".repeat(43),
});

describe("GET /auth/me: the schemas", () => {
  it("accepts a full answer, and an address not verified yet (control)", () => {
    expect(authMeResponseSchema.safeParse(valid()).success).toBe(true);
    const unverified = valid();
    expect(
      authMeResponseSchema.safeParse({
        ...unverified,
        user: { ...unverified.user, emailVerifiedAt: null },
      }).success,
    ).toBe(true);
  });

  it.each([
    [
      "a user id that is not a uuid",
      (v: ReturnType<typeof valid>) => ({ ...v, user: { ...v.user, id: "1" } }),
    ],
    [
      "a date that is not ISO",
      (v: ReturnType<typeof valid>) => ({
        ...v,
        user: { ...v.user, emailVerifiedAt: "yesterday" },
      }),
    ],
    ["a short CSRF token", (v: ReturnType<typeof valid>) => ({ ...v, csrfToken: "abc" })],
    ["no CSRF token", (v: ReturnType<typeof valid>) => ({ user: v.user })],
    [
      "a field that must never be sent",
      (v: ReturnType<typeof valid>) => ({ ...v, user: { ...v.user, passwordHash: "x" } }),
    ],
    ["an extra top-level field", (v: ReturnType<typeof valid>) => ({ ...v, sessionId: "x" })],
  ])("refuses %s", (_name, change) => {
    expect(authMeResponseSchema.safeParse(change(valid())).success).toBe(false);
  });

  it("the query takes nothing", () => {
    expect(authMeQuerySchema.safeParse({}).success).toBe(true);
    expect(authMeQuerySchema.safeParse({ a: "1" }).success).toBe(false);
  });

  it("names the header and the error code once", () => {
    expect(CSRF_HEADER).toBe("x-csrf-token");
    expect(CSRF_REJECTED_CODE).toBe("csrf_rejected");
  });
});
