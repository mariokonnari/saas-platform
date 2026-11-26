import { describe, expect, it } from "vitest";
import { PERMISSIONS, type Permission } from "./authorization.js";
import {
  invitationPreviewResponseSchema,
  invitationPreviewView,
  invitationResponseSchema,
  invitationView,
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
//
// Stop 6b (the owner's decision N380, option A): the display data and the actions of every view, EVERY viewer role by EVERY target role,
// with every expected value WRITTEN BY HAND below from ADR 0004's assignment table (the † rows) and the last-owner rule, never computed with
// mayChangeRole, mayRemoveMember, mayInvite, mayRevokeInvitation or removesLastOwner (the lesson of stop 3: a test that uses the rules it
// checks cannot catch them).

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

/** ROLE_LABELS, by hand. */
const LABEL: Record<Role, string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
  viewer: "Viewer",
};

/** The roles a viewer may give a member who holds the target role (ADR 0004 rule 4 and its † rows), by hand: [viewer][target]. */
const ASSIGNABLE: Record<Role, Record<Role, readonly Role[]>> = {
  owner: {
    owner: ["owner", "admin", "member", "viewer"],
    admin: ["owner", "admin", "member", "viewer"],
    member: ["owner", "admin", "member", "viewer"],
    viewer: ["owner", "admin", "member", "viewer"],
  },
  admin: { owner: [], admin: [], member: ["member", "viewer"], viewer: ["member", "viewer"] },
  member: { owner: [], admin: [], member: [], viewer: [] },
  viewer: { owner: [], admin: [], member: [], viewer: [] },
};

/** Whether a viewer may remove ANOTHER member who holds the target role, by hand: [viewer][target]. */
const REMOVABLE: Record<Role, Record<Role, boolean>> = {
  owner: { owner: true, admin: true, member: true, viewer: true },
  admin: { owner: false, admin: false, member: true, viewer: true },
  member: { owner: false, admin: false, member: false, viewer: false },
  viewer: { owner: false, admin: false, member: false, viewer: false },
};

/** The roles each role may invite, by hand (never owner, D4). */
const INVITABLE: Record<Role, readonly Role[]> = {
  owner: ["admin", "member", "viewer"],
  admin: ["member", "viewer"],
  member: [],
  viewer: [],
};

/** Whether a viewer may revoke an invitation for the role, by hand: [viewer][invited role]. */
const REVOCABLE: Record<Role, Record<"admin" | "member" | "viewer", boolean>> = {
  owner: { admin: true, member: true, viewer: true },
  admin: { admin: false, member: true, viewer: true },
  member: { admin: false, member: false, viewer: false },
  viewer: { admin: false, member: false, viewer: false },
};

const options = (roles: readonly Role[]) => roles.map((role) => ({ id: role, label: LABEL[role] }));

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
        invitableRoles: options(INVITABLE[role]),
      });
      // Never owner, whoever asks (D4).
      expect(view.invitableRoles.map((option) => option.id)).not.toContain("owner");
      expect(membershipResponseSchema.parse(view)).toEqual(view);
      // In the matrix's order: the filter keeps PERMISSIONS' order.
      expect(view.permissions).toEqual(PERMISSIONS.filter((p) => HOLDS[role].includes(p)));
      // D10: every role reads its own membership.
      expect(view.permissions).toContain("organization:read");
    },
  );
});

describe("memberListView, every role as the viewer, of a list holding every role (the viewer's own row included)", () => {
  it.each(ROLES)(
    "as the %s: id, name, role, label and joined date for each; the email exactly when D13 is held; each row's actions by hand",
    (viewerRole) => {
      const rows = members();
      const self = rows.find((row) => row.role === viewerRole)!;
      const view = memberListView(rows, { userId: self.userId, role: viewerRole });
      expect(view).toHaveLength(rows.length);
      view.forEach((member, index) => {
        const row = rows[index]!;
        const own = row.userId === self.userId;
        const expected = {
          userId: row.userId,
          name: row.user.name,
          role: row.role,
          roleLabel: LABEL[row.role],
          joinedAt: "2026-11-24T10:00:00.000Z",
          ...(SEES_EMAIL[viewerRole] ? { email: row.user.email } : {}),
          selectedRoleId: row.role,
          assignableRoles: options(ASSIGNABLE[viewerRole][row.role]),
          // Removing oneself is leaving, never "remove".
          canRemove: own ? false : REMOVABLE[viewerRole][row.role],
          // One owner in this list: the owner's own row is the last owner; everyone else may leave.
          ...(own ? { leave: viewerRole === "owner" ? "last_owner" : "allowed" } : {}),
        };
        expect(member, `${viewerRole} looking at the ${row.role}`).toEqual(expected);
      });
      const text = JSON.stringify(view);
      // The key is ABSENT for a role without D13, at any depth, not empty or null.
      expect(text.includes('"email"')).toBe(SEES_EMAIL[viewerRole]);
      for (const row of rows) expect(text.includes(row.user.email)).toBe(SEES_EMAIL[viewerRole]);
      // `leave` is on the viewer's own row only.
      expect(view.filter((member) => "leave" in member).map((member) => member.userId)).toEqual([
        self.userId,
      ]);
      expect(membersResponseSchema.parse({ members: view })).toEqual({ members: view });
    },
  );

  it("with a second owner, an owner may leave: their own row says allowed", () => {
    const rows = [...members(), { ...members()[0]!, userId: uuid() }];
    const self = rows[0]!;
    const own = memberListView(rows, { userId: self.userId, role: "owner" }).find(
      (member) => member.userId === self.userId,
    )!;
    expect(own.leave).toBe("allowed");
  });

  it("control: a viewer who is not in the list (no own row) gets no leave anywhere, and an unknown role sees no address and may do nothing", () => {
    const rows = members();
    const outsider = memberListView(rows, { userId: uuid(), role: "owner" });
    expect(outsider.some((member) => "leave" in member)).toBe(false);
    const unknown = memberListView(rows, { userId: rows[0]!.userId, role: "superuser" as Role });
    expect(JSON.stringify(unknown)).not.toContain('"email"');
    for (const member of unknown) {
      expect(member.assignableRoles).toEqual([]);
      expect(member.canRemove).toBe(false);
    }
  });
});

describe("invitationView, every role as the viewer, of an invitation for every invitable role", () => {
  it.each(ROLES)("as the %s: the label, and canRevoke by hand", (viewerRole) => {
    for (const role of ["admin", "member", "viewer"] as const) {
      const row = {
        id: uuid(),
        email: `${sentinel("i")}@example.test`,
        role,
        invitedByUserId: uuid(),
        createdAt: new Date("2026-11-24T10:00:00.000Z"),
        expiresAt: new Date("2026-12-01T10:00:00.000Z"),
        sent: true,
        expired: false,
      };
      const view = invitationView(row, { userId: uuid(), role: viewerRole });
      expect(view.roleLabel).toBe(LABEL[role]);
      expect(view.canRevoke, `${viewerRole} revoking a ${role} invitation`).toBe(
        REVOCABLE[viewerRole][role],
      );
      expect(invitationResponseSchema.parse(view)).toEqual(view);
    }
  });
});

describe("invitationPreviewView", () => {
  it("the organization's name, the role and its label (stop 6b), and nothing else even when the input holds more", () => {
    const address = `${sentinel("invitee")}@example.test`;
    const view = invitationPreviewView({
      organizationName: "Acme",
      role: "viewer",
      ...({ email: address, invitedByUserId: uuid() } as object),
    } as { organizationName: string; role: "viewer" });
    expect(view).toEqual({ organizationName: "Acme", role: "viewer", roleLabel: "Viewer" });
    expect(JSON.stringify(view)).not.toContain(address);
    expect(invitationPreviewResponseSchema.parse(view)).toEqual(view);
  });
});
