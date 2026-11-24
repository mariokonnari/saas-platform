import { describe, expect, it } from "vitest";
import { PERMISSIONS, type Permission } from "./authorization.js";
import {
  invitationPreviewResponseSchema,
  invitationPreviewView,
  memberListView,
  membersResponseSchema,
  membershipResponseSchema,
  membershipView,
  type MemberRow,
} from "./organizations-api.js";
import { ROLES, type Role } from "./roles.js";

// The view builders of the organizations API (orgs-and-invites stop 5; the owner's decision N365): EVERY role by EVERY view. The
// expectations are written out by hand from ADR 0004's matrix and its amendment of 2026-11-24 (D10, D13), not computed with `authorize`, so
// a builder that decided by something else (a role name, a missing check) is caught. Sentinels from the Web Crypto global (rule 15).

const webCrypto = (
  globalThis as unknown as {
    crypto: { randomUUID(): string; getRandomValues(bytes: Uint8Array): Uint8Array };
  }
).crypto;
const uuid = () => webCrypto.randomUUID();
const sentinel = (label: string) =>
  `${label}-${Array.from(webCrypto.getRandomValues(new Uint8Array(9)), (b) => b.toString(16).padStart(2, "0")).join("")}`;

/** D13: the roles that see members' addresses, by hand. */
const SEES_EMAIL: Record<Role, boolean> = {
  owner: true,
  admin: true,
  member: false,
  viewer: false,
};

/** What each role holds, by hand (the approved matrix with D10 and D13), in the matrix's order. */
const HOLDS: Record<Role, readonly Permission[]> = {
  owner: [
    "project:read",
    "project:create",
    "project:update:any",
    "project:delete",
    "member:read",
    "member:read_email",
    "member:update_role",
    "member:remove",
    "member:leave",
    "invitation:read",
    "invitation:create",
    "invitation:revoke",
    "settings:read",
    "settings:update",
    "organization:read",
    "organization:delete",
    "billing:manage",
    "audit:read",
  ],
  admin: [
    "project:read",
    "project:create",
    "project:update:any",
    "project:delete",
    "member:read",
    "member:read_email",
    "member:update_role",
    "member:remove",
    "member:leave",
    "invitation:read",
    "invitation:create",
    "invitation:revoke",
    "settings:read",
    "settings:update",
    "organization:read",
    "audit:read",
  ],
  // `project:update:own` is not granted by authorize without a resource (ADR 0004 rule 3), so the membership view does not list it.
  member: ["project:read", "project:create", "member:read", "member:leave", "organization:read"],
  viewer: ["project:read", "member:read", "member:leave", "organization:read"],
};

function members(): MemberRow[] {
  return ROLES.map((role) => ({
    userId: uuid(),
    role,
    createdAt: new Date("2026-11-24T10:00:00.000Z"),
    user: { name: sentinel("name"), email: `${sentinel("e")}@example.test` },
  }));
}

describe("membershipView, every role", () => {
  it.each(ROLES)(
    "as the %s: the organization, the role, and exactly the permissions it holds, in the matrix's order",
    (role) => {
      const context = { organizationId: uuid(), userId: uuid(), role };
      const view = membershipView(context);
      expect(view).toEqual({
        organizationId: context.organizationId,
        role,
        permissions: [...HOLDS[role]],
      });
      expect(membershipResponseSchema.parse(view)).toEqual(view);
      // In the matrix's order: the filter keeps PERMISSIONS' order.
      expect(view.permissions).toEqual(PERMISSIONS.filter((p) => HOLDS[role].includes(p)));
      // D10: every role reads its own membership.
      expect(view.permissions).toContain("organization:read");
    },
  );
});

describe("memberListView, every role as the viewer, of a list holding every role", () => {
  it.each(ROLES)(
    "as the %s: user id, name, role and joined date for each; the email exactly when D13 is held",
    (viewerRole) => {
      const rows = members();
      const view = memberListView(rows, { userId: uuid(), role: viewerRole });
      expect(view).toHaveLength(rows.length);
      view.forEach((member, index) => {
        const row = rows[index]!;
        const base = {
          userId: row.userId,
          name: row.user.name,
          role: row.role,
          joinedAt: "2026-11-24T10:00:00.000Z",
        };
        expect(member).toEqual(SEES_EMAIL[viewerRole] ? { ...base, email: row.user.email } : base);
      });
      const text = JSON.stringify(view);
      // The key is ABSENT for a role without D13, at any depth, not empty or null.
      expect(text.includes('"email"')).toBe(SEES_EMAIL[viewerRole]);
      for (const row of rows) expect(text.includes(row.user.email)).toBe(SEES_EMAIL[viewerRole]);
      expect(membersResponseSchema.parse({ members: view })).toEqual({ members: view });
    },
  );

  it("control: an unknown role sees no address (deny by default)", () => {
    const view = memberListView(members(), { userId: uuid(), role: "superuser" as Role });
    expect(JSON.stringify(view)).not.toContain('"email"');
  });
});

describe("invitationPreviewView", () => {
  it("the organization's name and the role, and nothing else even when the input holds more", () => {
    const address = `${sentinel("invitee")}@example.test`;
    const view = invitationPreviewView({
      organizationName: "Acme",
      role: "viewer",
      ...({ email: address, invitedByUserId: uuid() } as object),
    } as { organizationName: string; role: "viewer" });
    expect(view).toEqual({ organizationName: "Acme", role: "viewer" });
    expect(JSON.stringify(view)).not.toContain(address);
    expect(invitationPreviewResponseSchema.parse(view)).toEqual(view);
  });
});
