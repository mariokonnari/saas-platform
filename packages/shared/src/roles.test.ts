import { describe, expect, it } from "vitest";
import { ROLES, roleSchema } from "./roles.js";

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
