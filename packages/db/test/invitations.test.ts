import { randomBytes, randomUUID } from "node:crypto";
import type { Role } from "@saas/shared";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  DataError,
  verifyMembership,
  withOrganization,
  type Database,
  type InvitationCreate,
  type VerifiedContext,
} from "../src/index.js";
import { AUDIT } from "./support/audit.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { testScopes } from "./support/job-registry.js";
import { addMember, newOrganization, newUser, openDatabase } from "./support/seed.js";

// Invitations in the organization scope (ADR 0014, orgs-and-invites stop 4a): create, list and revoke, as every role, each case on a
// FRESH team so no case depends on another. What each case reads back: the result, the rows of invitations, the audit event and its
// invitee snapshot (D8), and the invitation.send job, all as the table owner. A refusal must leave all four untouched.

const SLOW = { timeout: 120_000 };
const ROLES = ["owner", "admin", "member", "viewer"] as const;
const INVITED = ["admin", "member", "viewer"] as const;
const clones = trackClones(inject("saasTemplate"));
let clone: CloneDatabase;
let owner: pg.Client;
let database: Database;
let closeDatabase: () => Promise<void>;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  const opened = openDatabase(clones, clone, 4);
  database = opened.database;
  closeDatabase = opened.close;
}, SLOW.timeout);
afterAll(async () => {
  await closeDatabase?.();
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

const address = () => `invitee-${randomBytes(6).toString("hex")}@example.test`;

/** A fresh organization with one person of each role, and their contexts. */
async function team() {
  const organizationId = (await newOrganization(owner)).id;
  const people = {} as Record<Role, { id: string; email: string }>;
  const ctx = {} as Record<Role, VerifiedContext>;
  for (const role of ROLES) {
    people[role] = await newUser(owner, `${role} ${randomBytes(3).toString("hex")}`);
    await addMember(owner, organizationId, people[role].id, role);
  }
  for (const role of ROLES) {
    ctx[role] = (await verifyMembership(database, people[role].id, organizationId))!;
  }
  return { organizationId, people, ctx };
}

const create = (context: VerifiedContext, input: unknown) =>
  withOrganization(database, context, (scope) =>
    scope.invitations.create(input as { email: string; role: "member" }, AUDIT),
  );
const revoke = (context: VerifiedContext, id: string) =>
  withOrganization(database, context, (scope) => scope.invitations.revoke(id, AUDIT));

interface Row {
  id: string;
  email: string;
  role: string;
  invited_by_user_id: string;
  token_hash: Buffer | null;
  lifetime: string;
}
const rows = async (organizationId: string) =>
  (
    await owner.query<Row>(
      `SELECT id, email, role, invited_by_user_id, token_hash, (expires_at - created_at)::text AS lifetime
         FROM invitations WHERE organization_id = $1 ORDER BY created_at, id`,
      [organizationId],
    )
  ).rows;
const events = async (organizationId: string, action: string) =>
  (
    await owner.query<{
      actor_user_id: string;
      actor_role: string;
      target_type: string;
      target_id: string;
      metadata: Record<string, unknown>;
    }>(
      `SELECT actor_user_id, actor_role, target_type, target_id::text, metadata
         FROM audit.audit_logs WHERE organization_id = $1 AND action = $2 ORDER BY occurred_at, id`,
      [organizationId, action],
    )
  ).rows;
const targetSnapshot = async (organizationId: string, targetId: string, action: string) =>
  (
    await owner.query<{
      subject_user_id: string | null;
      email: string | null;
      display_name: string | null;
    }>(
      `SELECT s.subject_user_id, s.email, s.display_name
         FROM audit.audit_logs l JOIN audit.audit_subjects s
           ON s.audit_log_id = l.id AND s.organization_id = l.organization_id AND s.occurred_at = l.occurred_at
        WHERE l.organization_id = $1 AND l.target_id = $2 AND l.action = $3 AND s.subject_kind = 'target'`,
      [organizationId, targetId, action],
    )
  ).rows;
const jobs = async (organizationId: string) =>
  (
    await owner.query<{ data: Record<string, unknown> }>(
      `SELECT data FROM pgboss.job WHERE name = 'invitation.send' AND data->>'organizationId' = $1`,
      [organizationId],
    )
  ).rows.map((row) => row.data);

/** What a refusal must leave: no invitation, no invite event, no job. */
async function nothingWritten(organizationId: string): Promise<void> {
  expect(await rows(organizationId)).toEqual([]);
  expect(await events(organizationId, "invite.created")).toEqual([]);
  expect(await jobs(organizationId)).toEqual([]);
}

async function refusalOf(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (error) {
    return error;
  }
  throw new Error("expected a refusal");
}

/** Who may invite whom, from ADR 0004's approved rules, written out (not computed from the shared functions). */
const MAY_INVITE: Record<Role, readonly string[]> = {
  owner: ["admin", "member", "viewer"],
  admin: ["member", "viewer"],
  member: [],
  viewer: [],
};

describe("create, as every role, for every role an invitation may grant", () => {
  const cases = ROLES.flatMap((actor) => INVITED.map((invited) => [actor, invited] as const));
  it.each(cases)("%s invites a %s", SLOW, async (actor, invited) => {
    const t = await team();
    const email = address();
    const result = await create(t.ctx[actor], { email, role: invited });
    if (!MAY_INVITE[actor].includes(invited)) {
      expect(result).toEqual({ ok: false, reason: "forbidden" });
      await nothingWritten(t.organizationId);
      return;
    }
    expect(result.ok).toBe(true);
    const created = (result as Extract<InvitationCreate, { ok: true }>).invitation;
    expect(created).toMatchObject({
      email,
      role: invited,
      invitedByUserId: t.people[actor].id,
      sent: false,
      expired: false,
    });
    // The row: the inviter from the context, no token hash, the expiry from the database's default.
    expect(await rows(t.organizationId)).toEqual([
      {
        id: created.id,
        email,
        role: invited,
        invited_by_user_id: t.people[actor].id,
        token_hash: null,
        lifetime: "7 days",
      },
    ]);
    // The event, after the insert, with the invitee's address copied from the row (D8): no user id, no name.
    expect(await events(t.organizationId, "invite.created")).toEqual([
      {
        actor_user_id: t.people[actor].id,
        actor_role: actor,
        target_type: "invitation",
        target_id: created.id,
        metadata: { role: invited },
      },
    ]);
    expect(await targetSnapshot(t.organizationId, created.id, "invite.created")).toEqual([
      { subject_user_id: null, email, display_name: null },
    ]);
    // The job: ids only (ADR 0005 rule 3), the organization from the context.
    const [job, ...more] = await jobs(t.organizationId);
    expect(more).toEqual([]);
    expect(Object.keys(job!).sort()).toEqual([
      "correlationId",
      "invitationId",
      "organizationId",
      "v",
    ]);
    expect(job).toMatchObject({ v: 1, organizationId: t.organizationId, invitationId: created.id });
  });

  it("written out by hand: an admin cannot invite an admin, and an owner can", SLOW, async () => {
    const t = await team();
    expect(await create(t.ctx.admin, { email: address(), role: "admin" })).toEqual({
      ok: false,
      reason: "forbidden",
    });
    await nothingWritten(t.organizationId);
    expect((await create(t.ctx.owner, { email: address(), role: "admin" })).ok).toBe(true);
  });
});

describe("an invitation never grants owner (D4)", () => {
  it.each(ROLES)("as the %s: role owner is refused before any statement", SLOW, async (actor) => {
    const t = await team();
    const error = await refusalOf(create(t.ctx[actor], { email: address(), role: "owner" }));
    expect(error).toBeInstanceOf(DataError);
    expect((error as DataError).message).toBe("invitations.create failed (INVALID_INPUT)");
    await nothingWritten(t.organizationId);
  });

  it(
    "the database refuses an owner invitation too, even from the runtime role directly (the CHECK is the second line)",
    SLOW,
    async () => {
      const t = await team();
      const runtime = await clone.connect("runtime");
      try {
        const error = await refusalOf(
          runtime.query(
            "INSERT INTO invitations (organization_id, email, role, invited_by_user_id) VALUES ($1, $2, 'owner', $3)",
            [t.organizationId, address(), t.people.owner.id],
          ),
        );
        expect((error as { code?: string }).code).toBe("23514");
      } finally {
        await runtime.end();
      }
      await nothingWritten(t.organizationId);
    },
  );
});

describe("the input is exactly an address and a role, checked before any statement", () => {
  const bad: Record<string, unknown> = {
    "an inviter given by the caller": {
      email: "a@example.test",
      role: "member",
      invitedByUserId: randomUUID(),
    },
    "an expiry given by the caller": {
      email: "a@example.test",
      role: "member",
      expiresAt: new Date(),
    },
    "an organization given by the caller": {
      email: "a@example.test",
      role: "member",
      organizationId: randomUUID(),
    },
    "white space inside the address": { email: "a b@example.test", role: "member" },
    "a control character": { email: "a\u0007@example.test", role: "member" },
    "two characters": { email: "ab", role: "member" },
    "255 characters": { email: `${"a".repeat(243)}@example.test`, role: "member" },
    "a number": { email: 42, role: "member" },
    "an unknown role": { email: "a@example.test", role: "superuser" },
    nothing: null,
    "an array": [],
  };
  it.each(Object.entries(bad))("%s", SLOW, async (_, input) => {
    const t = await team();
    const error = await refusalOf(create(t.ctx.owner, input));
    expect((error as DataError).message).toBe("invitations.create failed (INVALID_INPUT)");
    await nothingWritten(t.organizationId);
  });

  it("control: the address is trimmed and stored as typed", SLOW, async () => {
    const t = await team();
    const email = `Mixed.Case-${randomBytes(3).toString("hex")}@Example.Test`;
    expect((await create(t.ctx.owner, { email: `  ${email} `, role: "member" })).ok).toBe(true);
    expect((await rows(t.organizationId)).map((row) => row.email)).toEqual([email]);
  });
});

describe("409s: a pending invitation, an existing member", () => {
  it(
    "a second invitation to the same address, in any case, is invitation_pending; one row, one event, one job",
    SLOW,
    async () => {
      const t = await team();
      const email = address();
      expect((await create(t.ctx.owner, { email, role: "member" })).ok).toBe(true);
      expect(await create(t.ctx.admin, { email: email.toUpperCase(), role: "viewer" })).toEqual({
        ok: false,
        reason: "invitation_pending",
      });
      expect(await rows(t.organizationId)).toHaveLength(1);
      expect(await events(t.organizationId, "invite.created")).toHaveLength(1);
      expect(await jobs(t.organizationId)).toHaveLength(1);
    },
  );

  it(
    "an EXPIRED invitation to the address is replaced in the same transaction (D9): invite.created is recorded for the NEW invitation, and only the removal of the expired row is silent",
    SLOW,
    async () => {
      const t = await team();
      const email = address();
      const first = (await create(t.ctx.owner, { email, role: "member" })) as Extract<
        InvitationCreate,
        { ok: true }
      >;
      await owner.query(
        "UPDATE invitations SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day' WHERE id = $1",
        [first.invitation.id],
      );
      const second = await create(t.ctx.owner, { email, role: "viewer" });
      expect(second.ok).toBe(true);
      const left = await rows(t.organizationId);
      expect(left.map((row) => [row.email, row.role])).toEqual([[email, "viewer"]]);
      const replacement = (second as Extract<InvitationCreate, { ok: true }>).invitation.id;
      expect(left[0]!.id).toBe(replacement);
      expect(replacement).not.toBe(first.invitation.id);
      // invite.created for each invitation: the first when it was made, the replacement now, with its own role and snapshot.
      const created = await events(t.organizationId, "invite.created");
      expect(created.map((event) => [event.target_id, event.metadata])).toEqual([
        [first.invitation.id, { role: "member" }],
        [replacement, { role: "viewer" }],
      ]);
      expect(await targetSnapshot(t.organizationId, replacement, "invite.created")).toEqual([
        { subject_user_id: null, email, display_name: null },
      ]);
      // The removal of the expired row records nothing: no invite.revoked, and no event of any kind names it after its creation.
      expect(await events(t.organizationId, "invite.revoked")).toEqual([]);
      const aboutFirst = await owner.query<{ action: string }>(
        "SELECT action FROM audit.audit_logs WHERE organization_id = $1 AND target_id = $2 ORDER BY occurred_at",
        [t.organizationId, first.invitation.id],
      );
      expect(aboutFirst.rows.map((row) => row.action)).toEqual(["invite.created"]);
      // And the job: one per invitation.
      expect((await jobs(t.organizationId)).map((job) => job.invitationId)).toEqual(
        expect.arrayContaining([first.invitation.id, replacement]),
      );
    },
  );

  it(
    "the address of a member of THIS organization, in any case, is already_member, and nothing is written",
    SLOW,
    async () => {
      const t = await team();
      const result = await create(t.ctx.owner, {
        email: t.people.viewer.email.toUpperCase(),
        role: "member",
      });
      expect(result).toEqual({ ok: false, reason: "already_member" });
      await nothingWritten(t.organizationId);
    },
  );

  it("control: a member of ANOTHER organization is invited like anyone else", SLOW, async () => {
    const t = await team();
    const other = await team();
    expect(
      (await create(t.ctx.owner, { email: other.people.member.email, role: "member" })).ok,
    ).toBe(true);
  });
});

describe("the same result whether or not the address has an account (ADR 0002 rule 5)", () => {
  it(
    "an address with a verified account and one with none: identical results, rows and jobs except for ids, times and the address",
    SLOW,
    async () => {
      const t = await team();
      const withAccount = await newUser(owner, "Has an account");
      await owner.query("UPDATE users SET email_verified_at = now() WHERE id = $1", [
        withAccount.id,
      ]);
      const without = address();
      const a = await create(t.ctx.owner, { email: withAccount.email, role: "member" });
      const b = await create(t.ctx.owner, { email: without, role: "member" });
      const shape = (result: InvitationCreate) => {
        const invitation = (result as Extract<InvitationCreate, { ok: true }>).invitation;
        return { ...invitation, id: "ID", email: "ADDRESS", createdAt: "T", expiresAt: "T" };
      };
      expect(shape(a)).toEqual(shape(b));
      expect(Object.keys(a).sort()).toEqual(Object.keys(b).sort());
      const [rowA, rowB] = await rows(t.organizationId);
      expect({ ...rowA, id: "", email: "" }).toEqual({ ...rowB, id: "", email: "" });
      const jobKeys = (await jobs(t.organizationId)).map((job) => Object.keys(job).sort().join());
      expect(new Set(jobKeys).size).toBe(1);
      // Nothing about the account is in either result: no user id, no name, no verified flag.
      expect(JSON.stringify(a)).not.toContain(withAccount.id);
    },
  );
});

describe("the role the hook saw may be stale: create and revoke decide on the row under the lock (F7)", () => {
  it(
    "a removed admin's context: not_member; a demoted admin's context: forbidden; nothing written",
    SLOW,
    async () => {
      const t = await team();
      await owner.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
        t.organizationId,
        t.people.admin.id,
      ]);
      expect(await create(t.ctx.admin, { email: address(), role: "member" })).toEqual({
        ok: false,
        reason: "not_member",
      });
      const u = await team();
      await owner.query(
        "UPDATE memberships SET role = 'member' WHERE organization_id = $1 AND user_id = $2",
        [u.organizationId, u.people.admin.id],
      );
      expect(await create(u.ctx.admin, { email: address(), role: "member" })).toEqual({
        ok: false,
        reason: "forbidden",
      });
      await nothingWritten(t.organizationId);
      await nothingWritten(u.organizationId);
    },
  );

  it("control: the same admin, not demoted, invites", SLOW, async () => {
    const t = await team();
    expect((await create(t.ctx.admin, { email: address(), role: "member" })).ok).toBe(true);
  });
});

describe("atomic: the invitation, its event and its job commit or roll back together (ADR 0005 rule 1)", () => {
  it(
    "a failure after create inside the same transaction leaves no row, no event and no job",
    SLOW,
    async () => {
      const t = await team();
      const error = await refusalOf(
        withOrganization(database, t.ctx.owner, async (scope) => {
          const result = await scope.invitations.create(
            { email: address(), role: "member" },
            AUDIT,
          );
          expect(result.ok).toBe(true);
          throw new Error("the caller fails after the create");
        }),
      );
      expect((error as Error).message).toBe("the caller fails after the create");
      await nothingWritten(t.organizationId);
    },
  );
});

describe("list", () => {
  it(
    "every invitation of the organization, oldest first, with sent and expired, and never a token hash",
    SLOW,
    async () => {
      const t = await team();
      const first = address();
      const second = address();
      await create(t.ctx.owner, { email: first, role: "member" });
      await create(t.ctx.owner, { email: second, role: "viewer" });
      await owner.query(
        "UPDATE invitations SET token_hash = $2 WHERE organization_id = $1 AND email = $3",
        [t.organizationId, randomBytes(32), first],
      );
      await owner.query(
        "UPDATE invitations SET created_at = now() - interval '9 days', expires_at = now() - interval '2 days' WHERE organization_id = $1 AND email = $2",
        [t.organizationId, second],
      );
      const listed = await withOrganization(database, t.ctx.viewer, (scope) =>
        scope.invitations.list(),
      );
      expect(listed.map((i) => [i.email, i.role, i.sent, i.expired])).toEqual([
        [second, "viewer", false, true],
        [first, "member", true, false],
      ]);
      for (const invitation of listed) {
        expect(Object.keys(invitation).sort()).toEqual([
          "createdAt",
          "email",
          "expired",
          "expiresAt",
          "id",
          "invitedByUserId",
          "role",
          "sent",
        ]);
      }
    },
  );
});

describe("revoke, as every role, of an invitation for every role", () => {
  /** Who may revoke whose invitation: an admin acts on members and viewers only (ADR 0004), written out. */
  const MAY_REVOKE = MAY_INVITE;
  const cases = ROLES.flatMap((actor) => INVITED.map((invited) => [actor, invited] as const));
  it.each(cases)("%s revokes an invitation for a %s", SLOW, async (actor, invited) => {
    const t = await team();
    const email = address();
    const made = (await create(t.ctx.owner, { email, role: invited })) as Extract<
      InvitationCreate,
      { ok: true }
    >;
    const result = await revoke(t.ctx[actor], made.invitation.id);
    if (!MAY_REVOKE[actor].includes(invited)) {
      expect(result).toEqual({ ok: false, reason: "forbidden" });
      expect(await rows(t.organizationId)).toHaveLength(1);
      expect(await events(t.organizationId, "invite.revoked")).toEqual([]);
      return;
    }
    expect(result).toEqual({ ok: true });
    expect(await rows(t.organizationId)).toEqual([]);
    // Recorded BEFORE the delete (D7), so the writer found the row and copied the address (D8); the event outlives the row.
    expect(await events(t.organizationId, "invite.revoked")).toEqual([
      {
        actor_user_id: t.people[actor].id,
        actor_role: actor,
        target_type: "invitation",
        target_id: made.invitation.id,
        metadata: {},
      },
    ]);
    expect(await targetSnapshot(t.organizationId, made.invitation.id, "invite.revoked")).toEqual([
      { subject_user_id: null, email, display_name: null },
    ]);
  });

  it(
    "an unknown id and an id of another organization are both not_found; a malformed id is INVALID_INPUT",
    SLOW,
    async () => {
      const t = await team();
      const other = await team();
      const theirs = (await create(other.ctx.owner, {
        email: address(),
        role: "member",
      })) as Extract<InvitationCreate, { ok: true }>;
      expect(await revoke(t.ctx.owner, randomUUID())).toEqual({ ok: false, reason: "not_found" });
      expect(await revoke(t.ctx.owner, theirs.invitation.id)).toEqual({
        ok: false,
        reason: "not_found",
      });
      expect(await rows(other.organizationId)).toHaveLength(1);
      const error = await refusalOf(revoke(t.ctx.owner, "not-a-uuid"));
      expect((error as DataError).message).toBe("invitations.revoke failed (INVALID_INPUT)");
    },
  );

  it(
    "a member asks to revoke an id that does not exist: forbidden, not not_found (the permission first, nothing learned)",
    SLOW,
    async () => {
      const t = await team();
      expect(await revoke(t.ctx.member, randomUUID())).toEqual({ ok: false, reason: "forbidden" });
    },
  );

  it("an expired invitation can be revoked", SLOW, async () => {
    const t = await team();
    const made = (await create(t.ctx.owner, { email: address(), role: "member" })) as Extract<
      InvitationCreate,
      { ok: true }
    >;
    await owner.query(
      "UPDATE invitations SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day' WHERE id = $1",
      [made.invitation.id],
    );
    expect(await revoke(t.ctx.admin, made.invitation.id)).toEqual({ ok: true });
  });
});

describe("the audit read shows the invitee's snapshot (D8) and 'expired' when it is gone", () => {
  it("invite.created's target details are the address and no name", SLOW, async () => {
    const t = await team();
    const email = address();
    await create(t.ctx.owner, { email, role: "member" });
    const page = await withOrganization(database, t.ctx.owner, (scope) =>
      scope.audit.list({ action: "invite.created" }),
    );
    expect(page.events.map((event) => event.target.details)).toEqual([
      { email, displayName: null },
    ]);
  });

  it("control: with the snapshot row deleted, the target says expired", SLOW, async () => {
    const t = await team();
    await create(t.ctx.owner, { email: address(), role: "member" });
    const erasure = await clone.connect("erasure");
    try {
      await erasure.query(
        "DELETE FROM audit.audit_subjects WHERE organization_id = $1 AND subject_kind = 'target'",
        [t.organizationId],
      );
    } finally {
      await erasure.end();
    }
    const page = await withOrganization(database, t.ctx.owner, (scope) =>
      scope.audit.list({ action: "invite.created" }),
    );
    expect(page.events.map((event) => event.target.details)).toEqual(["expired"]);
  });
});

describe("findForSend decides gone and D15 in the data layer (the job scope; the worker reads no role)", () => {
  const check = async (organizationId: string, invitationId: string) =>
    testScopes.withJob(
      database,
      (await testScopes.issueJobContext(database, organizationId))!,
      (scope) => scope.invitations.findForSend(invitationId),
    );
  const made = async (context: VerifiedContext, role: "admin" | "member" | "viewer") =>
    ((await create(context, { email: address(), role })) as Extract<InvitationCreate, { ok: true }>)
      .invitation.id;

  it(
    "ready: exactly the id, the address and the expiry; no role and no inviter reach the worker",
    SLOW,
    async () => {
      const t = await team();
      const id = await made(t.ctx.admin, "member");
      const result = await check(t.organizationId, id);
      expect(result.status).toBe("ready");
      if (result.status !== "ready") return;
      expect(Object.keys(result.invitation).sort()).toEqual(["email", "expiresAt", "id"]);
      expect(result.invitation.id).toBe(id);
    },
  );

  it(
    "D15: the inviter removed, or demoted below invitation:create: inviter_refused",
    SLOW,
    async () => {
      const removed = await team();
      const removedId = await made(removed.ctx.admin, "member");
      await owner.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
        removed.organizationId,
        removed.people.admin.id,
      ]);
      expect(await check(removed.organizationId, removedId)).toEqual({ status: "inviter_refused" });
      const demoted = await team();
      const demotedId = await made(demoted.ctx.admin, "member");
      await owner.query(
        "UPDATE memberships SET role = 'viewer' WHERE organization_id = $1 AND user_id = $2",
        [demoted.organizationId, demoted.people.admin.id],
      );
      expect(await check(demoted.organizationId, demotedId)).toEqual({ status: "inviter_refused" });
    },
  );

  it(
    "D15 and the role-assignment rule: an owner who invited an admin, demoted to admin, may no longer send it; control: a member one is still ready",
    SLOW,
    async () => {
      const t = await team();
      const adminInvitation = await made(t.ctx.owner, "admin");
      const memberInvitation = await made(t.ctx.owner, "member");
      await owner.query(
        "UPDATE memberships SET role = 'admin' WHERE organization_id = $1 AND user_id = $2",
        [t.organizationId, t.people.owner.id],
      );
      expect(await check(t.organizationId, adminInvitation)).toEqual({ status: "inviter_refused" });
      expect((await check(t.organizationId, memberInvitation)).status).toBe("ready");
    },
  );

  it("gone: revoked, expired, an id of another organization, a malformed id", SLOW, async () => {
    const t = await team();
    const revokedId = await made(t.ctx.owner, "member");
    expect(await revoke(t.ctx.owner, revokedId)).toEqual({ ok: true });
    const expiredId = await made(t.ctx.owner, "viewer");
    await owner.query(
      "UPDATE invitations SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day' WHERE id = $1",
      [expiredId],
    );
    const other = await team();
    const theirs = await made(other.ctx.owner, "member");
    for (const id of [revokedId, expiredId, theirs, "not-a-uuid"]) {
      expect(await check(t.organizationId, id)).toEqual({ status: "gone" });
    }
  });
});
