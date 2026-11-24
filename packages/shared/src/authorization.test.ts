import { describe, expect, it } from "vitest";
import {
  PERMISSIONS,
  PERMISSION_MATRIX,
  ROLE_ASSIGNMENT,
  authorize,
  createAuthorizer,
  createHoldsAtSomeScope,
  createRoleAssignmentRules,
  holdsAtSomeScope,
  mayChangeRole,
  mayInvite,
  mayRemoveMember,
  mayRevokeInvitation,
  type Actor,
  type OwnedResource,
  type Permission,
  type PermissionMatrix,
  type RoleAssignmentTable,
  OWNER_ROLE,
  removesLastOwner,
} from "./authorization.js";
import { ROLES, type Role } from "./roles.js";

// ADR 0004 "Required tests" (Matrix, Deny by default, Own vs any, Escalation), CLAUDE.md rule 6. The matrix approved as
// decision D3 (note N297) is written below BY HAND, from the table in the brief, and is the one source of truth of this
// file: the per-cell cases, the pinned matrix and the printed reference are all compared with it. The printed reference
// is the same table, rendered from what `authorize` really answers.

// packages/shared has neither Node's nor the DOM's types (it runs in both), so the one method these tests use to print
// the reference tables is declared here, for this file only.
declare const console: { log(message: string): void };

const ME = "00000000-0000-4000-8000-00000000000a";
const SOMEONE_ELSE = "00000000-0000-4000-8000-00000000000b";

/** The three ways a check can be asked: with no resource, with the actor's own, with someone else's. */
const CONTEXTS = ["no resource", "own", "someone else's"] as const;
type Context = (typeof CONTEXTS)[number];
const RESOURCE: Record<Context, OwnedResource | undefined> = {
  "no resource": undefined,
  own: { createdByUserId: ME },
  "someone else's": { createdByUserId: SOMEONE_ELSE },
};

/**
 * The approved matrix, by hand. Each cell is three marks for (no resource, own, someone else's): Y allowed, - denied.
 * Only `project:update:own` depends on the resource: without one it is denied for every role (ADR 0004 rule 3), and
 * the owner's and the admin's `✓ (through any)` of the brief is the "-YY" below.
 */
const EXPECTED: Record<Permission, Record<Role, string>> = {
  "project:read": { owner: "YYY", admin: "YYY", member: "YYY", viewer: "YYY" },
  "project:create": { owner: "YYY", admin: "YYY", member: "YYY", viewer: "---" },
  "project:update:any": { owner: "YYY", admin: "YYY", member: "---", viewer: "---" },
  "project:update:own": { owner: "-YY", admin: "-YY", member: "-Y-", viewer: "---" },
  "project:delete": { owner: "YYY", admin: "YYY", member: "---", viewer: "---" },
  "member:read": { owner: "YYY", admin: "YYY", member: "YYY", viewer: "YYY" },
  // D13 (orgs-and-invites stop 5): members' addresses, for owner and admin only.
  "member:read_email": { owner: "YYY", admin: "YYY", member: "---", viewer: "---" },
  "member:update_role": { owner: "YYY", admin: "YYY", member: "---", viewer: "---" },
  "member:remove": { owner: "YYY", admin: "YYY", member: "---", viewer: "---" },
  "member:leave": { owner: "YYY", admin: "YYY", member: "YYY", viewer: "YYY" },
  "invitation:read": { owner: "YYY", admin: "YYY", member: "---", viewer: "---" },
  "invitation:create": { owner: "YYY", admin: "YYY", member: "---", viewer: "---" },
  "invitation:revoke": { owner: "YYY", admin: "YYY", member: "---", viewer: "---" },
  "settings:read": { owner: "YYY", admin: "YYY", member: "---", viewer: "---" },
  "settings:update": { owner: "YYY", admin: "YYY", member: "---", viewer: "---" },
  // D10 (orgs-and-invites stop 5): the caller's own membership, every role.
  "organization:read": { owner: "YYY", admin: "YYY", member: "YYY", viewer: "YYY" },
  "organization:delete": { owner: "YYY", admin: "---", member: "---", viewer: "---" },
  "billing:manage": { owner: "YYY", admin: "---", member: "---", viewer: "---" },
  "audit:read": { owner: "YYY", admin: "YYY", member: "---", viewer: "---" },
};

const expectedAllowed = (permission: Permission, role: Role, context: Context): boolean =>
  EXPECTED[permission][role][CONTEXTS.indexOf(context)] === "Y";

const actor = (role: Role, userId = ME): Actor => ({ userId, role });

/** Renders a table of marks as Markdown, the way the report pastes it. */
function renderMatrix(allowed: (permission: Permission, role: Role, context: Context) => boolean) {
  const mark = (yes: boolean) => (yes ? "✓" : "—");
  const lines = [
    `| permission (no resource / own / someone else's) | ${ROLES.join(" | ")} |`,
    `|---|${ROLES.map(() => "---").join("|")}|`,
    ...PERMISSIONS.map(
      (permission) =>
        `| \`${permission}\` | ${ROLES.map((role) =>
          CONTEXTS.map((context) => mark(allowed(permission, role, context))).join(" "),
        ).join(" | ")} |`,
    ),
  ];
  return lines.join("\n");
}

describe("ADR 0004 matrix: every role by every permission, with no resource, the actor's own and someone else's", () => {
  it("the hand-written table covers every permission and every role, and nothing else", () => {
    expect(Object.keys(EXPECTED)).toEqual([...PERMISSIONS]);
    for (const permission of PERMISSIONS) {
      expect(Object.keys(EXPECTED[permission])).toEqual([...ROLES]);
      for (const role of ROLES) expect(EXPECTED[permission][role]).toMatch(/^[Y-]{3}$/);
    }
  });

  it("authorize answers exactly the approved table (printed below as the reference)", () => {
    const actual = renderMatrix((permission, role, context) =>
      authorize(actor(role), permission, RESOURCE[context]),
    );
    const expected = renderMatrix(expectedAllowed);
    console.log(`\nThe permission matrix, as authorize answers it:\n\n${actual}\n`);
    expect(actual).toBe(expected);
  });

  const cells = PERMISSIONS.flatMap((permission) =>
    ROLES.flatMap((role) =>
      CONTEXTS.map((context) => ({
        permission,
        role,
        context,
        allowed: expectedAllowed(permission, role, context),
      })),
    ),
  );

  it("there are 19 permissions x 4 roles x 3 contexts = 228 cells (17 until orgs-and-invites stop 5: D10 and D13)", () => {
    expect(cells).toHaveLength(228);
  });

  it.each(cells)(
    "$role, $permission, $context: allowed is $allowed",
    ({ permission, role, context, allowed }) => {
      expect(authorize(actor(role), permission, RESOURCE[context])).toBe(allowed);
    },
  );

  it("the exported matrix is pinned: a permission change must edit this test too", () => {
    expect(PERMISSION_MATRIX).toEqual({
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
      member: [
        "project:read",
        "project:create",
        "project:update:own",
        "member:read",
        "member:leave",
        "organization:read",
      ],
      viewer: ["project:read", "member:read", "member:leave", "organization:read"],
    });
  });

  it("each role lists only known permissions, each once, and the matrix has exactly the four roles", () => {
    expect(Object.keys(PERMISSION_MATRIX)).toEqual([...ROLES]);
    for (const role of ROLES) {
      const listed = PERMISSION_MATRIX[role];
      expect(new Set(listed).size).toBe(listed.length);
      for (const permission of listed) expect(PERMISSIONS).toContain(permission);
    }
  });

  it("the matrix is frozen: no code can add a permission to a role at run time", () => {
    expect(Object.isFrozen(PERMISSION_MATRIX)).toBe(true);
    for (const role of ROLES) expect(Object.isFrozen(PERMISSION_MATRIX[role])).toBe(true);
    expect(() => (PERMISSION_MATRIX.viewer as Permission[]).push("billing:manage")).toThrow(
      TypeError,
    );
    expect(authorize(actor("viewer"), "billing:manage")).toBe(false);
  });

  it("ADR 0004 confirmed defaults: billing is owner-only, and the viewer holds nothing but reads and leaving", () => {
    for (const role of ROLES) {
      expect(authorize(actor(role), "billing:manage")).toBe(role === "owner");
    }
    // organization:read (D10, orgs-and-invites stop 5) is a read: the default still holds.
    expect([...PERMISSION_MATRIX.viewer]).toEqual([
      "project:read",
      "member:read",
      "member:leave",
      "organization:read",
    ]);
  });
});

describe("ADR 0004 rule 2: deny by default", () => {
  it.each([
    "superuser",
    "Owner",
    "ADMIN",
    "",
    " owner",
    "owner ",
    "guest",
    "__proto__",
    "constructor",
    "toString",
    "hasOwnProperty",
  ])("an unknown role %j is denied every permission", (role) => {
    for (const permission of PERMISSIONS) {
      for (const context of CONTEXTS) {
        expect(authorize({ userId: ME, role: role as Role }, permission, RESOURCE[context])).toBe(
          false,
        );
      }
    }
  });

  it.each([
    "project:update",
    "project:*",
    "*",
    "",
    "PROJECT:READ",
    "project:read ",
    "project:read:any",
    "project:read:own",
    "billing:read",
    "project:delete:own",
    "__proto__",
    "constructor",
  ])("an unknown permission %j is denied to every role, the owner included", (permission) => {
    for (const role of ROLES) {
      for (const context of CONTEXTS) {
        expect(authorize(actor(role), permission as Permission, RESOURCE[context])).toBe(false);
      }
    }
  });

  it("an empty permission set is denied everything", () => {
    const empty: PermissionMatrix = { owner: [], admin: [], member: [], viewer: [] };
    const check = createAuthorizer(empty);
    for (const role of ROLES) {
      for (const permission of PERMISSIONS) {
        for (const context of CONTEXTS) {
          expect(check(actor(role), permission, RESOURCE[context])).toBe(false);
        }
      }
    }
  });

  it("a matrix that lacks a role denies that role everything (and still allows the others)", () => {
    const partial = { admin: ["audit:read"] } as unknown as PermissionMatrix;
    const check = createAuthorizer(partial);
    expect(check(actor("admin"), "audit:read")).toBe(true);
    for (const permission of PERMISSIONS) expect(check(actor("owner"), permission)).toBe(false);
  });

  it("a matrix that lists an unknown permission does not make it grantable", () => {
    const odd = {
      owner: ["project:*"],
      admin: [],
      member: [],
      viewer: [],
    } as unknown as PermissionMatrix;
    const check = createAuthorizer(odd);
    expect(check(actor("owner"), "project:*" as Permission)).toBe(false);
    for (const permission of PERMISSIONS) expect(check(actor("owner"), permission)).toBe(false);
  });
});

describe("ADR 0004 rule 3: own vs any", () => {
  it("a member can update their own project but not another member's", () => {
    expect(authorize(actor("member"), "project:update:own", RESOURCE.own)).toBe(true);
    expect(authorize(actor("member"), "project:update:own", RESOURCE["someone else's"])).toBe(
      false,
    );
  });

  it("an admin and an owner can update any project, through project:update:any", () => {
    for (const role of ["owner", "admin"] as const) {
      expect(authorize(actor(role), "project:update:own", RESOURCE["someone else's"])).toBe(true);
      expect(authorize(actor(role), "project:update:any")).toBe(true);
    }
  });

  it("holding :own never satisfies :any, not even on the member's own project", () => {
    expect(authorize(actor("member"), "project:update:any", RESOURCE.own)).toBe(false);
  });

  it("a viewer can update no project, not even one they created", () => {
    expect(authorize(actor("viewer"), "project:update:own", RESOURCE.own)).toBe(false);
  });

  it("an own-scoped check with no resource is denied, for every role", () => {
    for (const role of ROLES) {
      expect(authorize(actor(role), "project:update:own")).toBe(false);
      expect(authorize(actor(role), "project:update:own", null as unknown as OwnedResource)).toBe(
        false,
      );
    }
  });

  it.each([
    ["an empty actor id and an empty creator", "", { createdByUserId: "" }],
    ["a creator that is missing", ME, {} as OwnedResource],
    ["a creator that is not a string", ME, { createdByUserId: 1 } as unknown as OwnedResource],
    ["a creator in another case", ME, { createdByUserId: ME.toUpperCase() }],
    ["a creator with a trailing space", ME, { createdByUserId: `${ME} ` }],
  ])("a member's own check fails closed on %s", (_label, userId, resource) => {
    expect(authorize(actor("member", userId), "project:update:own", resource)).toBe(false);
  });

  it("a resource passed with an unscoped permission grants nothing", () => {
    expect(authorize(actor("member"), "project:delete", RESOURCE.own)).toBe(false);
    expect(authorize(actor("viewer"), "project:create", RESOURCE.own)).toBe(false);
  });
});

// The role-assignment rules, by hand. Rows are the actor, columns the other role in ROLES order (owner, admin, member,
// viewer): Y allowed, - denied.
const EXPECTED_INVITE: Record<Role, string> = {
  owner: "YYYY",
  admin: "--YY",
  member: "----",
  viewer: "----",
};
const EXPECTED_REVOKE_INVITATION = EXPECTED_INVITE;
const EXPECTED_REMOVE: Record<Role, string> = {
  owner: "YYYY",
  admin: "--YY",
  member: "----",
  viewer: "----",
};
/** `${actor} ${current role}` -> the new roles, in ROLES order. */
const EXPECTED_CHANGE: Record<`${Role} ${Role}`, string> = {
  "owner owner": "YYYY",
  "owner admin": "YYYY",
  "owner member": "YYYY",
  "owner viewer": "YYYY",
  "admin owner": "----",
  "admin admin": "----",
  "admin member": "--YY",
  "admin viewer": "--YY",
  "member owner": "----",
  "member admin": "----",
  "member member": "----",
  "member viewer": "----",
  "viewer owner": "----",
  "viewer admin": "----",
  "viewer member": "----",
  "viewer viewer": "----",
};

const at = (row: string, other: Role) => row[ROLES.indexOf(other)] === "Y";

function renderAssignment(rules: {
  mayInvite: (a: Role, b: Role) => boolean;
  mayRevokeInvitation: (a: Role, b: Role) => boolean;
  mayRemoveMember: (a: Role, b: Role) => boolean;
  mayChangeRole: (a: Role, b: Role, c: Role) => boolean;
}) {
  const mark = (yes: boolean) => (yes ? "✓" : "—");
  const row = (f: (other: Role) => boolean) => ROLES.map((other) => mark(f(other))).join(" ");
  const head = `(${ROLES.join(" / ")})`;
  return [
    `| actor | invite as ${head} | revoke an invitation for | remove a member who is |`,
    "|---|---|---|---|",
    ...ROLES.map(
      (a) =>
        `| ${a} | ${row((b) => rules.mayInvite(a, b))} | ${row((b) => rules.mayRevokeInvitation(a, b))} | ${row((b) => rules.mayRemoveMember(a, b))} |`,
    ),
    "",
    `| actor, member's current role | change to ${head} |`,
    "|---|---|",
    ...ROLES.flatMap((a) =>
      ROLES.map(
        (current) => `| ${a}, ${current} | ${row((b) => rules.mayChangeRole(a, current, b))} |`,
      ),
    ),
  ].join("\n");
}

describe("ADR 0004 rule 4: the role-assignment rules", () => {
  it("answer exactly the approved rules (printed below as the reference)", () => {
    const actual = renderAssignment({
      mayInvite,
      mayRevokeInvitation,
      mayRemoveMember,
      mayChangeRole,
    });
    const expected = renderAssignment({
      mayInvite: (a, b) => at(EXPECTED_INVITE[a], b),
      mayRevokeInvitation: (a, b) => at(EXPECTED_REVOKE_INVITATION[a], b),
      mayRemoveMember: (a, b) => at(EXPECTED_REMOVE[a], b),
      mayChangeRole: (a, current, b) => at(EXPECTED_CHANGE[`${a} ${current}`], b),
    });
    console.log(`\nThe role-assignment rules, as the functions answer them:\n\n${actual}\n`);
    expect(actual).toBe(expected);
  });

  const pairs = ROLES.flatMap((a) => ROLES.map((b) => ({ actor: a, other: b })));
  it.each(pairs)("$actor invites as $other, revokes it, removes one", ({ actor: a, other }) => {
    expect(mayInvite(a, other)).toBe(at(EXPECTED_INVITE[a], other));
    expect(mayRevokeInvitation(a, other)).toBe(at(EXPECTED_REVOKE_INVITATION[a], other));
    expect(mayRemoveMember(a, other)).toBe(at(EXPECTED_REMOVE[a], other));
  });

  const triples = pairs.flatMap(({ actor: a, other: current }) =>
    ROLES.map((next) => ({ actor: a, current, next })),
  );
  it("there are 4 x 4 x 4 = 64 role changes", () => {
    expect(triples).toHaveLength(64);
  });
  it.each(triples)("$actor changes $current to $next", ({ actor: a, current, next }) => {
    expect(mayChangeRole(a, current, next)).toBe(at(EXPECTED_CHANGE[`${a} ${current}`], next));
  });

  it("escalation: a member cannot give admin or owner, an admin cannot give owner", () => {
    expect(mayInvite("member", "admin")).toBe(false);
    expect(mayInvite("member", "owner")).toBe(false);
    expect(mayChangeRole("member", "viewer", "admin")).toBe(false);
    expect(mayInvite("admin", "owner")).toBe(false);
    expect(mayChangeRole("admin", "member", "owner")).toBe(false);
  });

  it("an admin cannot change or remove another admin or an owner, nor revoke their invitations", () => {
    for (const target of ["owner", "admin"] as const) {
      for (const next of ROLES) expect(mayChangeRole("admin", target, next)).toBe(false);
      expect(mayRemoveMember("admin", target)).toBe(false);
      expect(mayRevokeInvitation("admin", target)).toBe(false);
    }
  });

  it("nobody gives a role above their own, for every actor and role", () => {
    for (const a of ROLES) {
      for (const b of ROLES) {
        if (ROLES.indexOf(b) < ROLES.indexOf(a)) {
          expect(mayInvite(a, b)).toBe(false);
          for (const current of ROLES) expect(mayChangeRole(a, current, b)).toBe(false);
        }
      }
    }
  });

  it("the reach table is pinned", () => {
    expect(ROLE_ASSIGNMENT).toEqual({
      owner: {
        actsOn: ["owner", "admin", "member", "viewer"],
        grants: ["owner", "admin", "member", "viewer"],
      },
      admin: { actsOn: ["member", "viewer"], grants: ["member", "viewer"] },
      member: { actsOn: [], grants: [] },
      viewer: { actsOn: [], grants: [] },
    });
    expect(Object.isFrozen(ROLE_ASSIGNMENT.admin.grants)).toBe(true);
  });

  it("the rank check holds on its own: a table that over-grants still cannot reach above the actor", () => {
    const overGranting: RoleAssignmentTable = {
      owner: { actsOn: [...ROLES], grants: [...ROLES] },
      admin: { actsOn: [...ROLES], grants: [...ROLES] },
      member: { actsOn: [...ROLES], grants: [...ROLES] },
      viewer: { actsOn: [...ROLES], grants: [...ROLES] },
    };
    const rules = createRoleAssignmentRules(overGranting);
    // An admin, given the whole table, still cannot reach the owner, but can reach their own level.
    expect(rules.mayInvite("admin", "owner")).toBe(false);
    expect(rules.mayChangeRole("admin", "owner", "member")).toBe(false);
    expect(rules.mayChangeRole("admin", "member", "owner")).toBe(false);
    expect(rules.mayRemoveMember("admin", "owner")).toBe(false);
    expect(rules.mayRevokeInvitation("admin", "owner")).toBe(false);
    expect(rules.mayInvite("admin", "admin")).toBe(true);
  });

  it("the matrix still gates every rule: a role without the permission is refused whatever the table says", () => {
    const overGranting: RoleAssignmentTable = {
      owner: { actsOn: [...ROLES], grants: [...ROLES] },
      admin: { actsOn: [...ROLES], grants: [...ROLES] },
      member: { actsOn: [...ROLES], grants: [...ROLES] },
      viewer: { actsOn: [...ROLES], grants: [...ROLES] },
    };
    const rules = createRoleAssignmentRules(overGranting);
    // A member holds none of invitation:create, invitation:revoke, member:update_role, member:remove.
    expect(rules.mayInvite("member", "viewer")).toBe(false);
    expect(rules.mayRevokeInvitation("member", "viewer")).toBe(false);
    expect(rules.mayChangeRole("member", "viewer", "viewer")).toBe(false);
    expect(rules.mayRemoveMember("member", "viewer")).toBe(false);
  });

  it.each(["superuser", "", "__proto__", "constructor", "Owner"])(
    "an unknown role %j is refused as actor and as target",
    (unknown) => {
      const u = unknown as Role;
      for (const role of ROLES) {
        expect(mayInvite(u, role)).toBe(false);
        expect(mayInvite("owner", u)).toBe(false);
        expect(mayRevokeInvitation(u, role)).toBe(false);
        expect(mayRevokeInvitation("owner", u)).toBe(false);
        expect(mayRemoveMember(u, role)).toBe(false);
        expect(mayRemoveMember("owner", u)).toBe(false);
        expect(mayChangeRole(u, role, role)).toBe(false);
        expect(mayChangeRole("owner", u, role)).toBe(false);
        expect(mayChangeRole("owner", role, u)).toBe(false);
      }
    },
  );
});

// The scope-free gate of an own-scoped route (authorization foundation stop 2, decision D5). The organization group asks
// it, and not `authorize`, before the resource is loaded: `authorize` with no resource denies `:own` to every role (rule
// 3 above), so as a gate it would refuse the member who created the project. By hand: Y holds it at some scope, - not.
const EXPECTED_SOME_SCOPE: Record<Permission, Record<Role, "Y" | "-">> = {
  "project:read": { owner: "Y", admin: "Y", member: "Y", viewer: "Y" },
  "project:create": { owner: "Y", admin: "Y", member: "Y", viewer: "-" },
  "project:update:any": { owner: "Y", admin: "Y", member: "-", viewer: "-" },
  "project:update:own": { owner: "Y", admin: "Y", member: "Y", viewer: "-" },
  "project:delete": { owner: "Y", admin: "Y", member: "-", viewer: "-" },
  "member:read": { owner: "Y", admin: "Y", member: "Y", viewer: "Y" },
  "member:read_email": { owner: "Y", admin: "Y", member: "-", viewer: "-" },
  "member:update_role": { owner: "Y", admin: "Y", member: "-", viewer: "-" },
  "member:remove": { owner: "Y", admin: "Y", member: "-", viewer: "-" },
  "member:leave": { owner: "Y", admin: "Y", member: "Y", viewer: "Y" },
  "invitation:read": { owner: "Y", admin: "Y", member: "-", viewer: "-" },
  "invitation:create": { owner: "Y", admin: "Y", member: "-", viewer: "-" },
  "invitation:revoke": { owner: "Y", admin: "Y", member: "-", viewer: "-" },
  "settings:read": { owner: "Y", admin: "Y", member: "-", viewer: "-" },
  "settings:update": { owner: "Y", admin: "Y", member: "-", viewer: "-" },
  "organization:read": { owner: "Y", admin: "Y", member: "Y", viewer: "Y" },
  "organization:delete": { owner: "Y", admin: "-", member: "-", viewer: "-" },
  "billing:manage": { owner: "Y", admin: "-", member: "-", viewer: "-" },
  "audit:read": { owner: "Y", admin: "Y", member: "-", viewer: "-" },
};

describe("holdsAtSomeScope: may this role hold this permission at any scope (decision D5)", () => {
  const scopeCells = PERMISSIONS.flatMap((permission) =>
    ROLES.map((role) => ({ permission, role })),
  );

  it("the hand-written table covers every permission and every role (19 x 4 = 76 cells)", () => {
    expect(Object.keys(EXPECTED_SOME_SCOPE)).toEqual([...PERMISSIONS]);
    for (const permission of PERMISSIONS) {
      expect(Object.keys(EXPECTED_SOME_SCOPE[permission])).toEqual([...ROLES]);
    }
    expect(scopeCells).toHaveLength(76);
  });

  it.each(scopeCells)("$role, $permission", ({ permission, role }) => {
    expect(holdsAtSomeScope(role, permission)).toBe(EXPECTED_SOME_SCOPE[permission][role] === "Y");
  });

  it("agrees with the matrix table: a role holds a permission at some scope exactly when authorize allows it in at least one of the three contexts", () => {
    for (const { permission, role } of scopeCells) {
      const someContext = CONTEXTS.some((context) => expectedAllowed(permission, role, context));
      expect(holdsAtSomeScope(role, permission), `${role} ${permission}`).toBe(someContext);
    }
  });

  it("differs from authorize-without-a-resource ONLY on the own-scoped permission, which is why it exists", () => {
    const differences = scopeCells
      .filter(
        ({ permission, role }) =>
          holdsAtSomeScope(role, permission) !== authorize(actor(role), permission),
      )
      .map(({ permission, role }) => `${role} ${permission}`);
    expect(differences).toEqual([
      "owner project:update:own",
      "admin project:update:own",
      "member project:update:own",
    ]);
  });

  it("is never a decision for an own-scoped permission: the member it admits is still refused someone else's resource", () => {
    expect(holdsAtSomeScope("member", "project:update:own")).toBe(true);
    expect(authorize(actor("member"), "project:update:own", RESOURCE["someone else's"])).toBe(
      false,
    );
  });

  it.each(["superuser", "", "__proto__", "constructor", "Owner"])(
    "denies the unknown role %j everything",
    (unknown) => {
      for (const permission of PERMISSIONS) {
        expect(holdsAtSomeScope(unknown as Role, permission)).toBe(false);
      }
    },
  );

  it.each([
    "project:update",
    "billing:read",
    "project:delete:own",
    "audit:read:own",
    "",
    "__proto__",
    "constructor",
  ])("denies the unknown permission %j to every role", (unknown) => {
    for (const role of ROLES) expect(holdsAtSomeScope(role, unknown as Permission)).toBe(false);
  });

  it("deny by default over a hand-made matrix: an empty set holds nothing, and :own alone is held without its :any twin", () => {
    const empty = createHoldsAtSomeScope({
      owner: [],
      admin: [],
      member: [],
      viewer: [],
    } as PermissionMatrix);
    for (const { permission, role } of scopeCells) expect(empty(role, permission)).toBe(false);

    const ownOnly = createHoldsAtSomeScope({
      owner: ["project:update:own"],
      admin: ["project:update:any"],
      member: [],
      viewer: [],
    } as PermissionMatrix);
    expect(ownOnly("owner", "project:update:own")).toBe(true);
    // Holding :own never satisfies :any, here as in authorize.
    expect(ownOnly("owner", "project:update:any")).toBe(false);
    expect(ownOnly("admin", "project:update:own")).toBe(true);
    expect(ownOnly("member", "project:update:own")).toBe(false);
  });
});

describe("the last-owner rule (ADR 0002 rule 9, ADR 0014 D5): removesLastOwner", () => {
  it("the owner role is the first role", () => {
    expect(OWNER_ROLE).toBe("owner");
    expect(ROLES[0]).toBe(OWNER_ROLE);
  });

  it("the only owner demoted, removed or leaving would leave no owner", () => {
    for (const newRole of ["admin", "member", "viewer", null] as const) {
      expect(removesLastOwner("owner", newRole, 1), String(newRole)).toBe(true);
    }
  });

  it("control: with a second owner, the same changes are allowed", () => {
    for (const newRole of ["admin", "member", "viewer", null] as const) {
      expect(removesLastOwner("owner", newRole, 2), String(newRole)).toBe(false);
    }
  });

  it("control: a change that keeps owner, or a member who is not an owner, never trips it", () => {
    expect(removesLastOwner("owner", "owner", 1)).toBe(false);
    for (const role of ["admin", "member", "viewer"] as const) {
      for (const newRole of [...ROLES, null])
        expect(removesLastOwner(role, newRole, 1)).toBe(false);
    }
  });
});
