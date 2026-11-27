import { describe, expect, it } from "vitest";
import { INVITATION_ROLES, ROLES, roleSchema } from "./roles.js";

// ADR 0004 rule 7 (roles are database-constrained) starts here: the list the database CHECK is built from.
// The first test of packages/shared, so the workspace no longer passes with no tests (note N20).

describe("ADR 0004: the four roles", () => {
  it("are owner, admin, member and viewer, in that order of power", () => {
    expect([...ROLES]).toEqual(["owner", "admin", "member", "viewer"]);
  });

  it("the schema accepts each of them", () => {
    for (const role of ROLES) expect(roleSchema.parse(role)).toBe(role);
  });

  it.each(["superuser", "Owner", "ADMIN", "", " owner", "owner ", "guest", 1, null, undefined])(
    "the schema rejects %j (deny by default)",
    (value) => {
      expect(roleSchema.safeParse(value).success).toBe(false);
    },
  );
});

describe("ADR 0014 D4: the roles an invitation may grant", () => {
  it("are every role except the owner, in the same order", () => {
    expect([...INVITATION_ROLES]).toEqual(["admin", "member", "viewer"]);
    expect([...INVITATION_ROLES]).toEqual(ROLES.filter((role) => role !== "owner"));
  });

  it("control: the owner is a role, and it is not one an invitation grants", () => {
    expect((ROLES as readonly string[]).includes("owner")).toBe(true);
    expect((INVITATION_ROLES as readonly string[]).includes("owner")).toBe(false);
  });
});
