import { describe, expect, it } from "vitest";
import { AUTH_TOKEN_PURPOSES, authTokenPurposeSchema } from "./auth-tokens.js";

// ADR 0013: the two purposes of a single-use emailed token. The database CHECK is built from this list and a test in
// packages/db compares the two.

describe("ADR 0013: the purposes of an auth token", () => {
  it("are email_verification and password_reset, and nothing else", () => {
    expect([...AUTH_TOKEN_PURPOSES]).toEqual(["email_verification", "password_reset"]);
  });

  it("the schema accepts each of them", () => {
    for (const purpose of AUTH_TOKEN_PURPOSES) {
      expect(authTokenPurposeSchema.parse(purpose)).toBe(purpose);
    }
  });

  it.each([
    "invite",
    "Password_Reset",
    "",
    " password_reset",
    "password_reset ",
    1,
    null,
    undefined,
  ])("the schema rejects %j (deny by default)", (value) => {
    expect(authTokenPurposeSchema.safeParse(value).success).toBe(false);
  });
});
