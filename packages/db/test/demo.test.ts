import { randomBytes, randomUUID } from "node:crypto";
import { DEMO_EMAIL_DOMAIN, INVITATION_ROLES, ROLES } from "@saas/shared";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createDemoOrganization, withOrganization, withUnscoped, withUser } from "../src/index.js";
import {
  AUDIT,
  newDemoSession,
  newLinkToken,
  startDemoWorld,
  swapFrom,
  WEEK_SECONDS,
  type DemoWorld,
  type StartedDemo,
} from "./support/demo-world.js";
import { PERMISSION_DENIED, refused } from "./support/failure.js";
import { trackClones } from "./support/harness.js";

// The demo's data layer (going-public stop 6, sub-step 6.1; ADR 0016's amendment of 2026-12-22; register rows 35 to 37), as the RUNTIME
// role through the public functions. Rows are read back as the table owner. The cross-demo attacks are in leak/demo.test.ts; this file
// holds what one demo does: the seed, the session clamp, the identity read, "View as" and the demo accept, each refusal with nothing
// written. Mutations M1 to M4, M10, M11, M14 and M16 of N449 turn the tests named in N450 red.

const SLOW = { timeout: 120_000 };
const clones = trackClones(inject("saasTemplate"));
let world: DemoWorld;

beforeAll(async () => {
  world = await startDemoWorld(clones);
}, SLOW.timeout);
afterAll(async () => {
  await world?.stop();
  await clones.finish();
}, SLOW.timeout);

const REFUSED = { ok: false, reason: "refused" };
const roleOf = (people: Awaited<ReturnType<DemoWorld["people"]>>, role: string) =>
  people.find((person) => person.role === role)!;
/** Everything a refused call must leave as it was: the organization's rows and every session. */
const state = async (demo: StartedDemo) => ({
  rows: await world.snapshot(demo.organizationId),
  sessions: await world.allSessions(),
  users: await world.count("users"),
});

describe("createDemoOrganization (register row 35)", SLOW, () => {
  it("seeds one person per role, three projects and two pending invitations, and the visitor starts as the owner", async () => {
    const demo = await world.start();
    const people = await world.people(demo.organizationId);
    expect(people.map((person) => person.role).sort()).toEqual([...ROLES].sort());
    for (const person of people) {
      expect(person.email.endsWith(`@${DEMO_EMAIL_DOMAIN}`), person.email).toBe(true);
      expect(person.demo_organization_id).toBe(demo.organizationId);
      // Verified (no adoption path of N324 applies), and no credential (the login form can never open it).
      expect(person).toMatchObject({ verified: true, has_credential: false });
    }
    expect(roleOf(people, ROLES[0]).user_id).toBe(demo.userId);
    expect(await world.projectsOf(demo.organizationId)).toHaveLength(3);
    const invitations = await world.invitationsOf(demo.organizationId);
    expect(invitations).toHaveLength(2);
    for (const invitation of invitations) {
      expect(invitation.email.endsWith(`@${DEMO_EMAIL_DOMAIN}`)).toBe(true);
      expect((INVITATION_ROLES as readonly string[]).includes(invitation.role)).toBe(true);
      expect(invitation.token_hash).toBeNull();
    }
    const row = await world.demoRow(demo.organizationId);
    expect(row?.exact).toBe(true);
    expect(demo.expiresAt.getTime()).toBe(row!.expires_at.getTime());
  });

  it("records every seeded row by the system actor demo-seed, the truth (C6 A), with no actor subject", async () => {
    const demo = await world.start();
    const events = await world.events(demo.organizationId);
    expect(events.map((event) => event.action).sort()).toEqual(
      [
        ...Array<string>(4).fill("membership.added"),
        ...Array<string>(3).fill("project.created"),
        ...Array<string>(2).fill("invite.created"),
      ].sort(),
    );
    for (const event of events) {
      expect(event).toMatchObject({
        actor_type: "system",
        actor_label: "demo-seed",
        actor_user_id: null,
        actor_role: null,
      });
    }
    const subjects = await world.subjects(demo.organizationId);
    expect(subjects.filter((subject) => subject.subject_kind === "actor")).toEqual([]);
    // The four people and the two invitees are the targets that have snapshots.
    expect(subjects.filter((subject) => subject.subject_kind === "target")).toHaveLength(6);
  });

  it("gives the visitor a session clamped to the demo's end, however long the asked lifetime (M4)", async () => {
    const demo = await world.start(WEEK_SECONDS);
    const [session] = await world.sessionsOf(demo.userId);
    expect(session?.absolute_expires_at.getTime()).toBe(demo.expiresAt.getTime());
    expect(session!.idle_expires_at.getTime()).toBeLessThanOrEqual(demo.expiresAt.getTime());
  });

  it("is one transaction: a malformed session at the very end leaves no organization, person, row or event", async () => {
    const before = {
      organizations: await world.count("organizations"),
      users: await world.count("users"),
      demos: await world.count("demo_organizations"),
      members: await world.count("demo_members"),
      events: await world.count("audit.audit_logs"),
    };
    const bad = { ...newDemoSession(), idHash: randomBytes(31) };
    const failure = await refused(() => createDemoOrganization(world.database, bad, AUDIT));
    expect(failure.message).toContain("sessions.create failed (INVALID_INPUT)");
    expect({
      organizations: await world.count("organizations"),
      users: await world.count("users"),
      demos: await world.count("demo_organizations"),
      members: await world.count("demo_members"),
      events: await world.count("audit.audit_logs"),
    }).toEqual(before);
  });

  it("five concurrent starts make five separate organizations that share no person", async () => {
    const demos = await Promise.all([1, 2, 3, 4, 5].map(() => world.start()));
    expect(new Set(demos.map((demo) => demo.organizationId)).size).toBe(5);
    const everyone = (
      await Promise.all(demos.map((demo) => world.people(demo.organizationId)))
    ).flat();
    expect(everyone).toHaveLength(20);
    expect(new Set(everyone.map((person) => person.user_id)).size).toBe(20);
  });

  it("touches no row of a real organization", async () => {
    const real = await world.realOrganization();
    const before = await world.snapshot(real.organizationId);
    await world.start();
    expect(await world.snapshot(real.organizationId)).toEqual(before);
  });

  it("the runtime role cannot choose a demo's times, nor change or delete a demo row (migration 0011)", async () => {
    const demo = await world.start();
    const runtime = await world.runtimeClient();
    try {
      const organization = (
        await runtime.query<{ id: string }>(
          "INSERT INTO organizations (name) VALUES ('Grant probe') RETURNING id",
        )
      ).rows[0]!.id;
      for (const statement of [
        [
          "INSERT INTO demo_organizations (organization_id, expires_at) VALUES ($1, now() + interval '1 year')",
          [organization],
        ],
        [
          "UPDATE demo_organizations SET expires_at = expires_at + interval '1 day' WHERE organization_id = $1",
          [demo.organizationId],
        ],
        ["DELETE FROM demo_organizations WHERE organization_id = $1", [demo.organizationId]],
        ["DELETE FROM demo_members WHERE organization_id = $1", [demo.organizationId]],
        ["DELETE FROM demo_inbox WHERE organization_id = $1", [demo.organizationId]],
      ] as const) {
        const failure = await refused(() => runtime.query(statement[0], [...statement[1]]));
        expect(failure.code, statement[0]).toBe(PERMISSION_DENIED);
      }
      // Control: the one column it may insert works, and the CHECK and the default decide the rest.
      await runtime.query("INSERT INTO demo_organizations (organization_id) VALUES ($1)", [
        organization,
      ]);
    } finally {
      await runtime.end();
    }
  });
});

describe("the session clamp in sessions.create (sessions.ts rule 5)", SLOW, () => {
  it("a demo user's new session ends with the demo, and a real user's keeps its full lifetime (M4)", async () => {
    const demo = await world.start();
    const real = await world.realPerson();
    await withUnscoped(world.database, async (scope) => {
      await scope.sessions.create({ ...newDemoSession(WEEK_SECONDS), userId: demo.userId });
      await scope.sessions.create({ ...newDemoSession(WEEK_SECONDS), userId: real.id });
    });
    const demoSessions = await world.sessionsOf(demo.userId);
    expect(demoSessions).toHaveLength(2);
    for (const session of demoSessions)
      expect(session.absolute_expires_at.getTime()).toBe(demo.expiresAt.getTime());
    const [realSession] = await world.sessionsOf(real.id);
    const sixDays = 6 * 24 * 60 * 60 * 1000;
    expect(
      realSession!.absolute_expires_at.getTime() - (await world.now()).getTime(),
    ).toBeGreaterThan(sixDays);
  });

  it("after the demo's end a new session is born expired, and findValid refuses it", async () => {
    const demo = await world.start();
    await world.expire(demo.organizationId);
    const session = newDemoSession();
    await withUnscoped(world.database, (scope) =>
      scope.sessions.create({ ...session, userId: demo.userId }),
    );
    const found = await withUnscoped(world.database, (scope) =>
      scope.sessions.findValid(session.idHash, { touchEverySeconds: 60, idleSeconds: 1800 }),
    );
    expect(found).toBeNull();
  });
});

describe("the demo identity read (register row 36)", SLOW, () => {
  it("names the user's demo and its end, live by the database's clock, and is null for a real user or a malformed id", async () => {
    const demo = await world.start();
    const identity = await withUser(world.database, demo.userId, (scope) => scope.demo.identity());
    expect(identity).toEqual({
      organizationId: demo.organizationId,
      expiresAt: demo.expiresAt,
      live: true,
    });
    const real = await world.realPerson();
    expect(await withUser(world.database, real.id, (scope) => scope.demo.identity())).toBeNull();
    await world.expire(demo.organizationId);
    expect(
      (await withUser(world.database, demo.userId, (scope) => scope.demo.identity()))?.live,
    ).toBe(false);
  });
});

describe("View as: switchMember (register row 36)", SLOW, () => {
  const switchAs = (userId: string, targetUserId: string, current: Uint8Array, absolute?: number) =>
    withUser(world.database, userId, (scope) =>
      scope.demo.switchMember(targetUserId, swapFrom(current, absolute), AUDIT),
    );

  it("replaces the session with the target's, clamped to the demo's end and never extending it, and records demo.identity_switched", async () => {
    const demo = await world.start();
    const admin = roleOf(await world.people(demo.organizationId), ROLES[1]);
    const events = (await world.events(demo.organizationId)).length;
    const result = await switchAs(demo.userId, admin.user_id, demo.session, 30 * 24 * 60 * 60);
    expect(result).toEqual({
      ok: true,
      organizationId: demo.organizationId,
      userId: admin.user_id,
      expiresAt: demo.expiresAt,
    });
    expect(await world.sessionsOf(demo.userId)).toEqual([]);
    const [session] = await world.sessionsOf(admin.user_id);
    expect(session!.absolute_expires_at.getTime()).toBe(demo.expiresAt.getTime());
    expect((await world.demoRow(demo.organizationId))!.expires_at.getTime()).toBe(
      demo.expiresAt.getTime(),
    );
    const all = await world.events(demo.organizationId);
    expect(all).toHaveLength(events + 1);
    expect(all.find((event) => event.action === "demo.identity_switched")).toMatchObject({
      actor_type: "user",
      actor_user_id: demo.userId,
      actor_role: ROLES[0],
      target_type: "user",
      target_id: admin.user_id,
      metadata: {},
    });
  });

  it("refuses a real user with no membership, an unknown id and a malformed id, with one answer and nothing written", async () => {
    const demo = await world.start();
    const real = await world.realPerson();
    const before = await state(demo);
    for (const target of [real.id, randomUUID(), "not-a-uuid", ""]) {
      expect(await switchAs(demo.userId, target, demo.session), target).toEqual(REFUSED);
    }
    expect(await state(demo)).toEqual(before);
  });

  it("refuses a real user who is a member of the demo organization: the target must be a demo member (M2)", async () => {
    const demo = await world.start();
    const real = await world.realPerson(demo.organizationId);
    const before = await state(demo);
    expect(await switchAs(demo.userId, real.id, demo.session)).toEqual(REFUSED);
    expect(await state(demo)).toEqual(before);
  });

  it("refuses a real caller who is a member of the demo organization: the caller must be a demo member (M3)", async () => {
    const demo = await world.start();
    const real = await world.realPerson(demo.organizationId, "owner");
    const session = await world.sessionFor(real.id);
    const admin = roleOf(await world.people(demo.organizationId), ROLES[1]);
    const before = await state(demo);
    expect(await switchAs(real.id, admin.user_id, session)).toEqual(REFUSED);
    expect(await state(demo)).toEqual(before);
  });

  it("refuses a removed member, whose demo row stays", async () => {
    const demo = await world.start();
    const viewer = roleOf(await world.people(demo.organizationId), ROLES[3]);
    await world.removeMembership(demo.organizationId, viewer.user_id);
    const before = await state(demo);
    expect(await switchAs(demo.userId, viewer.user_id, demo.session)).toEqual(REFUSED);
    expect(await state(demo)).toEqual(before);
  });

  it("refuses after the demo's end", async () => {
    const demo = await world.start();
    const admin = roleOf(await world.people(demo.organizationId), ROLES[1]);
    await world.expire(demo.organizationId);
    const before = await state(demo);
    expect(await switchAs(demo.userId, admin.user_id, demo.session)).toEqual(REFUSED);
    expect(await state(demo)).toEqual(before);
  });

  it("refuses a session that is not the caller's own, and leaves that session alive", async () => {
    const demo = await world.start();
    const people = await world.people(demo.organizationId);
    const other = await world.sessionFor(roleOf(people, ROLES[2]).user_id);
    const before = await state(demo);
    expect(await switchAs(demo.userId, roleOf(people, ROLES[1]).user_id, other)).toEqual(REFUSED);
    expect(await switchAs(demo.userId, roleOf(people, ROLES[1]).user_id, randomBytes(32))).toEqual(
      REFUSED,
    );
    expect(await state(demo)).toEqual(before);
  });
});

describe("Join as the invitee: acceptInvitation (register row 37)", SLOW, () => {
  const acceptAs = (userId: string, tokenHash: Uint8Array, current: Uint8Array) =>
    withUser(world.database, userId, (scope) =>
      scope.demo.acceptInvitation(tokenHash, swapFrom(current), AUDIT),
    );

  it("makes a new passwordless demo member with the invited role, consumes the invitation and its message, and switches to them", async () => {
    const demo = await world.start();
    const [invitation] = await world.invitationsOf(demo.organizationId);
    const link = await world.sendInvitation(demo.organizationId, invitation!.id);
    const result = await acceptAs(demo.userId, link.hash, demo.session);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const invitee = (await world.people(demo.organizationId)).find(
      (person) => person.user_id === result.userId,
    )!;
    expect(invitee).toMatchObject({
      role: invitation!.role,
      demo_organization_id: demo.organizationId,
      verified: true,
      has_credential: false,
    });
    const local = invitation!.email.split("@")[0]!;
    expect(invitee.email).toMatch(
      new RegExp(`^${local.replace(".", "\\.")}\\.[0-9a-f]{12}@demo\\.example$`),
    );
    // The invitation is consumed, and its message (with the raw link) went with it: the CASCADE of N450, as the runtime role.
    expect((await world.invitationsOf(demo.organizationId)).map((row) => row.id)).not.toContain(
      invitation!.id,
    );
    expect(await world.inboxOf(demo.organizationId)).toEqual([]);
    const events = await world.events(demo.organizationId);
    expect(events.find((event) => event.action === "invite.accepted")).toMatchObject({
      actor_user_id: result.userId,
      actor_role: invitation!.role,
      target_id: invitation!.id,
    });
    expect(events.find((event) => event.action === "demo.identity_switched")).toMatchObject({
      actor_user_id: demo.userId,
      target_id: result.userId,
    });
    expect(await world.sessionsOf(demo.userId)).toEqual([]);
    const [session] = await world.sessionsOf(result.userId);
    expect(session!.absolute_expires_at.getTime()).toBe(demo.expiresAt.getTime());
  });

  it("accepts an invitation to an address of the longest allowed length: the invitee's own address is cut to fit", async () => {
    const demo = await world.start();
    const context = (await world.context(demo.userId, demo.organizationId))!;
    const longest = `${"l".repeat(254 - DEMO_EMAIL_DOMAIN.length - 1)}@${DEMO_EMAIL_DOMAIN}`;
    const created = await withOrganization(world.database, context, (scope) =>
      scope.invitations.create({ email: longest, role: INVITATION_ROLES[1] }, AUDIT),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const link = await world.sendInvitation(demo.organizationId, created.invitation.id);
    const result = await acceptAs(demo.userId, link.hash, demo.session);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const invitee = (await world.people(demo.organizationId)).find(
      (person) => person.user_id === result.userId,
    )!;
    expect(invitee.email).toMatch(/^l{64}\.[0-9a-f]{12}@demo\.example$/);
  });

  it("refuses a hash that matches no invitation, a malformed one, and a link used twice, with nothing written", async () => {
    const demo = await world.start();
    const [invitation] = await world.invitationsOf(demo.organizationId);
    const link = await world.sendInvitation(demo.organizationId, invitation!.id);
    const before = await state(demo);
    expect(await acceptAs(demo.userId, newLinkToken().hash, demo.session)).toEqual(REFUSED);
    expect(await acceptAs(demo.userId, randomBytes(16), demo.session)).toEqual(REFUSED);
    expect(await state(demo)).toEqual(before);
    const first = await acceptAs(demo.userId, link.hash, demo.session);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const [now] = await world.sessionsOf(first.userId);
    const after = await state(demo);
    expect(await acceptAs(first.userId, link.hash, now!.id_hash)).toEqual(REFUSED);
    expect(await state(demo)).toEqual(after);
  });

  it("refuses any accept after the demo's end, though the invitation itself is still live (M10)", async () => {
    const demo = await world.start();
    const [invitation] = await world.invitationsOf(demo.organizationId);
    const link = await world.sendInvitation(demo.organizationId, invitation!.id);
    await world.expire(demo.organizationId);
    const before = await state(demo);
    expect(await acceptAs(demo.userId, link.hash, demo.session)).toEqual(REFUSED);
    expect(await state(demo)).toEqual(before);
  });

  it("refuses a real organization's invitation, and a real caller, with nothing written (M11)", async () => {
    const demo = await world.start();
    const real = await world.realOrganization();
    const link = await world.sendInvitation(real.organizationId, real.invitationId, false);
    const realBefore = await world.snapshot(real.organizationId);
    const before = await state(demo);
    expect(await acceptAs(demo.userId, link.hash, demo.session)).toEqual(REFUSED);
    const [invitation] = await world.invitationsOf(demo.organizationId);
    const demoLink = await world.sendInvitation(demo.organizationId, invitation!.id);
    const realSession = await world.sessionFor(real.ownerId);
    expect(await acceptAs(real.ownerId, demoLink.hash, realSession)).toEqual(REFUSED);
    expect(await world.snapshot(real.organizationId)).toEqual(realBefore);
    expect((await state(demo)).users).toBe(before.users);
  });
});
