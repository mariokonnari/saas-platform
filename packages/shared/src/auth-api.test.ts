import { describe, expect, it } from "vitest";
import {
  authMeQuerySchema,
  authMeResponseSchema,
  changePasswordBodySchema,
  changePasswordResponseSchema,
  checkEmailResponseSchema,
  CSRF_HEADER,
  CSRF_REJECTED_CODE,
  emailOnlyBodySchema,
  INVALID_CREDENTIALS_CODE,
  INVALID_CURRENT_PASSWORD_CODE,
  INVALID_TOKEN_CODE,
  loginBodySchema,
  PASSWORD_REJECTED_CODES,
  resetPasswordBodySchema,
  resetPasswordResponseSchema,
  signUpBodySchema,
  signUpResponseSchema,
  USER_NAME_MAX_LENGTH,
  verifyBodySchema,
  verifyResponseSchema,
} from "./auth-api.js";

const valid = () => ({
  user: {
    id: "11111111-1111-4111-8111-111111111111",
    name: "A person",
    email: "person@example.test",
    emailVerifiedAt: new Date().toISOString(),
  },
  csrfToken: "A".repeat(43),
  demo: null as { organizationId: string; expiresAt: string } | null,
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

  it("going-public stop 6.2: `demo` is the caller's demo or null, and it must be there", () => {
    const demo = {
      organizationId: "22222222-2222-4222-8222-222222222222",
      expiresAt: new Date().toISOString(),
    };
    expect(authMeResponseSchema.safeParse({ ...valid(), demo }).success).toBe(true);
    const without: Record<string, unknown> = { ...valid() };
    delete without["demo"];
    expect(authMeResponseSchema.safeParse(without).success).toBe(false);
    expect(
      authMeResponseSchema.safeParse({ ...valid(), demo: { ...demo, organizationId: "1" } })
        .success,
    ).toBe(false);
    expect(
      authMeResponseSchema.safeParse({ ...valid(), demo: { ...demo, extra: true } }).success,
    ).toBe(false);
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

describe("the bodies of the auth routes", () => {
  const signUp = { name: "A person", email: "a@example.test" };

  it("sign-up accepts a name and an email, trimmed", () => {
    expect(signUpBodySchema.parse({ name: " A person ", email: " a@example.test " })).toEqual(
      signUp,
    );
  });

  it.each([
    ["a password (ADR 0013 D1)", { ...signUp, password: "x" }],
    ["any other field", { ...signUp, admin: true }],
    ["a blank name", { ...signUp, name: "  " }],
    ["a name that is too long", { ...signUp, name: "x".repeat(USER_NAME_MAX_LENGTH + 1) }],
    ["a line break in the name", { ...signUp, name: "A\nperson" }],
    ["a NUL in the address", { ...signUp, email: "a\u0000@example.test" }],
    ["an address that is too long", { ...signUp, email: `${"x".repeat(255)}@e.test` }],
    ["no address", { name: "A person" }],
  ])("sign-up refuses %s", (_name, body) => {
    expect(signUpBodySchema.safeParse(body).success).toBe(false);
  });

  it("verify takes any token and a string password, so a bad token is not a shape error", () => {
    for (const token of ["abc", 5, null, ["x"], undefined]) {
      expect(verifyBodySchema.safeParse({ token, password: "x" }).success).toBe(true);
    }
    expect(verifyBodySchema.safeParse({ password: "x" }).success).toBe(true);
  });

  it.each([
    ["a password that is not a string", { token: "x", password: 5 }],
    ["no password", { token: "x" }],
    ["another field", { token: "x", password: "x", email: "a@example.test" }],
  ])("verify refuses %s", (_name, body) => {
    expect(verifyBodySchema.safeParse(body).success).toBe(false);
  });

  it("login accepts an address it could never have stored: it is an unknown account, not a shape error", () => {
    expect(loginBodySchema.safeParse({ email: "not an address", password: "x" }).success).toBe(
      true,
    );
  });

  it.each([
    ["no password", { email: "a@example.test" }],
    ["no address", { password: "x" }],
    ["an empty address", { email: "", password: "x" }],
    ["a control character", { email: "a\u0007@example.test", password: "x" }],
    ["another field", { email: "a@example.test", password: "x", remember: true }],
  ])("login refuses %s", (_name, body) => {
    expect(loginBodySchema.safeParse(body).success).toBe(false);
  });

  it("the responses and the codes are the ones the ADR and the note name", () => {
    expect(signUpResponseSchema.parse({ status: "check_email" })).toEqual({
      status: "check_email",
    });
    expect(verifyResponseSchema.parse({ status: "verified" })).toEqual({ status: "verified" });
    expect(INVALID_TOKEN_CODE).toBe("invalid_or_expired_token");
    expect(INVALID_CREDENTIALS_CODE).toBe("invalid_credentials");
    expect([...PASSWORD_REJECTED_CODES].sort()).toEqual([
      "password_invalid_characters",
      "password_rejected",
      "password_too_common",
      "password_too_long",
      "password_too_short",
    ]);
  });
});

describe("stop 5b: the bodies of forgot, resend, reset and change password", () => {
  it("forgot and resend take an email and nothing else, and answer the sign-up body", () => {
    expect(emailOnlyBodySchema.safeParse({ email: "a@example.test" }).success).toBe(true);
    expect(emailOnlyBodySchema.safeParse({}).success).toBe(false);
    expect(emailOnlyBodySchema.safeParse({ email: "" }).success).toBe(false);
    expect(emailOnlyBodySchema.safeParse({ email: "a\n@example.test" }).success).toBe(false);
    expect(emailOnlyBodySchema.safeParse({ email: "a@example.test", name: "x" }).success).toBe(
      false,
    );
    expect(checkEmailResponseSchema).toBe(signUpResponseSchema);
  });

  it("reset is the verify shape: a missing or odd token is not a shape error", () => {
    expect(resetPasswordBodySchema.safeParse({ password: "x" }).success).toBe(true);
    expect(resetPasswordBodySchema.safeParse({ token: 5, password: "x" }).success).toBe(true);
    expect(resetPasswordBodySchema.safeParse({ token: "t" }).success).toBe(false);
    expect(resetPasswordResponseSchema.parse({ status: "password_reset" })).toEqual({
      status: "password_reset",
    });
  });

  it("change password: two strings named so the redaction covers them, and nothing else", () => {
    expect(
      changePasswordBodySchema.safeParse({ currentPassword: "a", newPassword: "b" }).success,
    ).toBe(true);
    expect(changePasswordBodySchema.safeParse({ current: "a", new: "b" }).success).toBe(false);
    expect(
      changePasswordBodySchema.safeParse({ currentPassword: "a", newPassword: "b", x: 1 }).success,
    ).toBe(false);
    expect(changePasswordResponseSchema.safeParse({ csrfToken: "A".repeat(43) }).success).toBe(
      true,
    );
    expect(changePasswordResponseSchema.safeParse({ csrfToken: "A".repeat(42) }).success).toBe(
      false,
    );
    expect(INVALID_CURRENT_PASSWORD_CODE).toBe("invalid_current_password");
  });
});
