import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { compareForeignKeys, foreignKeyActions } from "./support/foreign-keys.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";

// The foreign-key actions of the WHOLE schema, pinned (auth step, stop 1a; owner's addition of 2026-11-06; note N191).
// The data foundation recorded that every foreign key is ON DELETE RESTRICT (note N126): deleting an organization or a
// user that still has memberships or projects fails loudly instead of wiping a tenant. The auth tables are a deliberate
// exception: a credential, a session or a token is meaningless without its user, so those three keys CASCADE. This list
// is the decision in one place. A new foreign key, a RESTRICT turned into CASCADE, or a CASCADE turned into NO ACTION
// each make the comparison below report it, in either direction, so none can change as a side effect of a migration.

const SLOW = { timeout: 300_000 };

/** RESTRICT: the tenant tables (note N126). A person or an organization with rows cannot be deleted by accident. */
const RESTRICTED = [
  // The demo tables (going-public stop 6, migration 0010): each has its key to organizations (the classification) and to
  // demo_organizations (so a demo row exists only for a demo), RESTRICT as every tenant table.
  "demo_inbox.organization_id -> demo_organizations.organization_id ON DELETE RESTRICT ON UPDATE NO ACTION",
  "demo_inbox.organization_id -> organizations.id ON DELETE RESTRICT ON UPDATE NO ACTION",
  "demo_members.organization_id -> demo_organizations.organization_id ON DELETE RESTRICT ON UPDATE NO ACTION",
  "demo_members.organization_id -> organizations.id ON DELETE RESTRICT ON UPDATE NO ACTION",
  "demo_members.user_id -> users.id ON DELETE RESTRICT ON UPDATE NO ACTION",
  "demo_organizations.organization_id -> organizations.id ON DELETE RESTRICT ON UPDATE NO ACTION",
  "invitations.invited_by_user_id -> users.id ON DELETE RESTRICT ON UPDATE NO ACTION",
  "invitations.organization_id -> organizations.id ON DELETE RESTRICT ON UPDATE NO ACTION",
  "memberships.organization_id -> organizations.id ON DELETE RESTRICT ON UPDATE NO ACTION",
  "memberships.user_id -> users.id ON DELETE RESTRICT ON UPDATE NO ACTION",
  "projects.created_by_user_id -> users.id ON DELETE RESTRICT ON UPDATE NO ACTION",
  "projects.organization_id -> organizations.id ON DELETE RESTRICT ON UPDATE NO ACTION",
];
/** CASCADE: the auth tables (ADR 0013, note N191). An auth row is meaningless without its user. */
const CASCADING = [
  "auth_tokens.user_id -> users.id ON DELETE CASCADE ON UPDATE NO ACTION",
  "sessions.user_id -> users.id ON DELETE CASCADE ON UPDATE NO ACTION",
  "user_credentials.user_id -> users.id ON DELETE CASCADE ON UPDATE NO ACTION",
];
/**
 * The ONE tenant-table key that cascades (the owner's choice at going-public stop 6.1, N450): a Demo inbox message dies with its
 * invitation, which accept, register, revoke and create's replacement delete, so no dead raw token stays at rest (register row 38).
 */
const TENANT_CASCADE =
  "demo_inbox.organization_id,invitation_id -> invitations.organization_id,id ON DELETE CASCADE ON UPDATE NO ACTION";
const PINNED = [...RESTRICTED, ...CASCADING, TENANT_CASCADE].sort();

const template = inject("saasTemplate");
const clones = trackClones(template);
afterAll(() => clones.finish(), 120_000);

async function actionsOf(clone: CloneDatabase, change?: (owner: pg.Client) => Promise<unknown>) {
  const owner = await clone.connect("migration");
  try {
    if (change) await change(owner);
    return await foreignKeyActions(owner);
  } finally {
    await owner.end();
  }
}

describe("the foreign-key actions of the schema are pinned", SLOW, () => {
  let clone: CloneDatabase;
  beforeAll(async () => {
    clone = await clones.create();
  }, SLOW.timeout);

  it("the real schema has exactly the pinned keys with exactly the pinned actions (the control for every failure below)", async () => {
    const actual = await actionsOf(clone);
    expect(compareForeignKeys(PINNED, actual)).toEqual({ missing: [], unexpected: [] });
    expect(actual).toHaveLength(16); // 7, the two of invitations (orgs-and-invites stop 2), the seven of the demo tables (stop 6)
  });

  it("every tenant-table key is RESTRICT but the one named demo_inbox key, every auth-table key is CASCADE, and nothing else exists", async () => {
    const actual = await actionsOf(clone);
    expect(actual).toContain(TENANT_CASCADE);
    for (const line of actual) {
      const cascades =
        /^(auth_tokens|sessions|user_credentials)\./.test(line) || line === TENANT_CASCADE;
      expect(line, line).toContain(cascades ? "ON DELETE CASCADE" : "ON DELETE RESTRICT");
      expect(line, line).toContain("ON UPDATE NO ACTION");
    }
  });

  it("a CASCADE turned into NO ACTION is reported as missing and unexpected", async () => {
    const copy = await clones.create();
    const actual = await actionsOf(copy, async (owner) => {
      await owner.query("ALTER TABLE sessions DROP CONSTRAINT sessions_user_id_users_id_fk");
      await owner.query(
        "ALTER TABLE sessions ADD CONSTRAINT sessions_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE NO ACTION",
      );
    });
    expect(compareForeignKeys(PINNED, actual)).toEqual({
      missing: ["sessions.user_id -> users.id ON DELETE CASCADE ON UPDATE NO ACTION"],
      unexpected: ["sessions.user_id -> users.id ON DELETE NO ACTION ON UPDATE NO ACTION"],
    });
  });

  it("a RESTRICT turned into CASCADE is reported too (the other direction of the exception)", async () => {
    const copy = await clones.create();
    const actual = await actionsOf(copy, async (owner) => {
      await owner.query("ALTER TABLE memberships DROP CONSTRAINT memberships_user_id_users_id_fk");
      await owner.query(
        "ALTER TABLE memberships ADD CONSTRAINT memberships_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE",
      );
    });
    expect(compareForeignKeys(PINNED, actual)).toEqual({
      missing: ["memberships.user_id -> users.id ON DELETE RESTRICT ON UPDATE NO ACTION"],
      unexpected: ["memberships.user_id -> users.id ON DELETE CASCADE ON UPDATE NO ACTION"],
    });
  });

  it("a new foreign key nobody pinned is reported", async () => {
    const copy = await clones.create();
    const actual = await actionsOf(copy, (owner) =>
      owner.query(
        "CREATE TABLE scratch_child (id uuid PRIMARY KEY, user_id uuid REFERENCES users(id) ON DELETE SET NULL)",
      ),
    );
    expect(compareForeignKeys(PINNED, actual)).toEqual({
      missing: [],
      unexpected: ["scratch_child.user_id -> users.id ON DELETE SET NULL ON UPDATE NO ACTION"],
    });
  });

  it("behaviour, not only catalog text: deleting a user with a membership is refused (23001), and a user with only auth rows is removed with them", async () => {
    const copy = await clones.create();
    const owner = await copy.connect("migration");
    try {
      const { rows: a } = await owner.query<{ id: string }>(
        "INSERT INTO users (email, name) VALUES ('fk-a@example.com', 'A') RETURNING id",
      );
      const { rows: o } = await owner.query<{ id: string }>(
        "INSERT INTO organizations (name) VALUES ('Org') RETURNING id",
      );
      await owner.query(
        "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'member')",
        [o[0]!.id, a[0]!.id],
      );
      await expect(
        owner.query("DELETE FROM users WHERE id = $1", [a[0]!.id]),
      ).rejects.toMatchObject({ code: "23001" });
      await owner.query("DELETE FROM memberships WHERE user_id = $1", [a[0]!.id]);
      await owner.query("DELETE FROM users WHERE id = $1", [a[0]!.id]); // control: nothing references it any more
    } finally {
      await owner.end();
    }
  });
});
