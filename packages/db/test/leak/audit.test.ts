import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  withOrganization,
  type AuditEventView,
  type AuditListOptions,
  type OrganizationScope,
  type VerifiedContext,
} from "../../src/index.js";
import { encodeAuditCursor } from "../../src/repositories/audit.js";
import { refused } from "../support/failure.js";
import { trackClones } from "../support/harness.js";
import { assertOnlyOwnOrganization } from "../support/leak-detect.js";
import { ROLES, startLeakWorld, type LeakWorld } from "../support/leak-world.js";

// THE CROSS-TENANT LEAK SUITE, AUDIT (audit foundation stops 4 and 5). The questions: can organization A, through the
// public data layer, write an audit event for organization B, attach personal details to one of B's events, or READ
// any of B's events: by paging, with a cursor made in B, with a filter that names B's people, actions or times, or
// with B's real event ids? Each attack runs as all four roles of A (scoping must not depend on a role, ADR 0004 rule
// 6; who may read the log at all is the route's `audit:read`, a later step), and B's events are read back as the
// owner through test/support/leak-db.ts. Sentinels are made at run time (CLAUDE.md rule 15).

const SLOW = 120_000;
const template = inject("saasTemplate");
const clones = trackClones(template);
let world: LeakWorld;
// One invitation in each organization, seeded as the owner (no repository reaches invitations until stop 4).
let invitationA: string;
let invitationB: string;

beforeAll(async () => {
  world = await startLeakWorld(clones, { max: 2 });
  invitationA = await world.db.insertInvitation(
    world.fixture.a.organization.id,
    world.ctx.a.owner.userId,
  );
  invitationB = await world.db.insertInvitation(
    world.fixture.b.organization.id,
    world.ctx.b.owner.userId,
  );
  // B's events: two project events and a role change, an action A never records. A has two of its own.
  await withOrganization(world.database, world.ctx.b.owner, async (scope) => {
    await scope.audit.record(
      { action: "project.created", targetId: world.fixture.b.projects[0].id, metadata: {} },
      { correlationId: null },
    );
    await scope.audit.record(
      {
        action: "role.changed",
        targetId: world.fixture.b.members.admin.id,
        metadata: { from: "member", to: "admin" },
      },
      { correlationId: null },
    );
  });
  await withOrganization(world.database, world.ctx.b.admin, (scope) =>
    scope.audit.record(
      { action: "project.renamed", targetId: world.fixture.b.projects[0].id, metadata: {} },
      { correlationId: null },
    ),
  );
  await withOrganization(world.database, world.ctx.a.owner, async (scope) => {
    for (const project of world.fixture.a.projects) {
      await scope.audit.record(
        { action: "project.renamed", targetId: project.id, metadata: {} },
        { correlationId: null },
      );
    }
  });
}, SLOW);
afterAll(async () => {
  await world?.stop();
  await clones.finish();
}, SLOW);

const organizationA = () => world.fixture.a.organization.id;
const organizationB = () => world.fixture.b.organization.id;

describe.each(ROLES)("audit: as the %s of organization A", (role) => {
  const asA = <T>(use: (scope: OrganizationScope) => Promise<T>) =>
    withOrganization(world.database, world.ctx.a[role], use);

  it(
    "[audit.record] an event recorded by A is A's, about one of A's own projects; B's events are unchanged",
    async () => {
      const before = await world.db.auditEventsOf(organizationB());
      const correlationId = randomUUID();
      const ourProject = world.fixture.a.projects[0].id;
      const { id } = await asA((scope) =>
        scope.audit.record(
          { action: "project.renamed", targetId: ourProject, metadata: {} },
          { correlationId },
        ),
      );
      const mine = (await world.db.auditEventsOf(organizationA())).find((event) => event.id === id);
      expect(mine).toMatchObject({
        organization_id: organizationA(),
        actor_user_id: world.ctx.a[role].userId,
        correlation_id: correlationId,
      });
      expect(await world.db.auditEventsOf(organizationB())).toEqual(before);
    },
    SLOW,
  );

  it(
    "[audit.record-target] a target of organization B (a project, a member, an invitation) is refused with TARGET_NOT_FOUND, and nothing is written anywhere (ADR 0014 D7)",
    async () => {
      const beforeA = await world.db.auditEventsOf(organizationA());
      const beforeB = await world.db.auditEventsOf(organizationB());
      const invitations = await world.db.allInvitations();
      const theirs = [
        { action: "project.renamed", targetId: world.fixture.b.projects[0].id, metadata: {} },
        {
          action: "role.changed",
          targetId: world.fixture.b.members.admin.id,
          metadata: { from: "member", to: "admin" },
        },
        { action: "invite.revoked", targetId: invitationB, metadata: {} },
        // An id of nothing at all is refused the same way: B's ids are indistinguishable from it.
        { action: "project.renamed", targetId: randomUUID(), metadata: {} },
      ] as const;
      for (const input of theirs) {
        const failure = await refused(() =>
          asA((scope) =>
            scope.audit.record(input as unknown as Parameters<typeof scope.audit.record>[0], {
              correlationId: null,
            }),
          ),
        );
        expect(failure.code, `${input.action} ${input.targetId}`).toBe("TARGET_NOT_FOUND");
      }
      expect(await world.db.auditEventsOf(organizationA())).toEqual(beforeA);
      expect(await world.db.auditEventsOf(organizationB())).toEqual(beforeB);
      expect(await world.db.allInvitations()).toEqual(invitations);
    },
    SLOW,
  );

  it(
    "[audit.record-target] control: the same three kinds of target in organization A are accepted",
    async () => {
      const ours = [
        { action: "project.renamed", targetId: world.fixture.a.projects[0].id, metadata: {} },
        // membership.added, not role.changed: [audit.filter] relies on role.changed being an action only B has.
        {
          action: "membership.added",
          targetId: world.fixture.a.members.admin.id,
          metadata: { role: "admin" },
        },
        { action: "invite.revoked", targetId: invitationA, metadata: {} },
      ] as const;
      for (const input of ours) {
        const { id } = await asA((scope) =>
          scope.audit.record(input as unknown as Parameters<typeof scope.audit.record>[0], {
            correlationId: null,
          }),
        );
        const written = (await world.db.auditEventsOf(organizationA())).find((e) => e.id === id);
        expect(written, input.action).toMatchObject({ target_id: input.targetId });
      }
    },
    SLOW,
  );

  it(
    "[audit.input-scope] an organizationId, an actor or a time in the input is refused, and nothing is written anywhere",
    async () => {
      const beforeA = await world.db.auditEventsOf(organizationA());
      const beforeB = await world.db.auditEventsOf(organizationB());
      for (const extra of [
        { organizationId: organizationB() },
        { actorUserId: world.ctx.b.owner.userId },
        { occurredAt: "2020-01-01T00:00:00Z" },
      ]) {
        const failure = await refused(() =>
          asA((scope) =>
            scope.audit.record(
              {
                action: "project.created",
                targetId: randomUUID(),
                metadata: {},
                ...extra,
              } as unknown as Parameters<typeof scope.audit.record>[0],
              { correlationId: null },
            ),
          ),
        );
        expect(failure.code, JSON.stringify(Object.keys(extra))).toBe("INVALID_INPUT");
      }
      expect(await world.db.auditEventsOf(organizationA())).toEqual(beforeA);
      expect(await world.db.auditEventsOf(organizationB())).toEqual(beforeB);
    },
    SLOW,
  );

  /** A listing through the public scope, every page of it. */
  const everyPage = async (context: VerifiedContext, options: AuditListOptions = {}) => {
    const events: AuditEventView[] = [];
    let cursor = options.cursor;
    for (let guard = 0; guard < 100; guard += 1) {
      const page = await withOrganization(world.database, context, (scope) =>
        scope.audit.list({ ...options, ...(cursor ? { cursor } : {}) }),
      );
      events.push(...page.events);
      if (page.nextCursor === null) return events;
      cursor = page.nextCursor;
    }
    throw new Error("the listing did not end");
  };
  const owned = (events: readonly AuditEventView[]) =>
    events.map((event) => ({ id: event.id, organizationId: event.organizationId }));
  const idsOfB = async () => (await world.db.auditEventsOf(organizationB())).map((e) => e.id);

  it(
    "[audit.list] A's listing, paged to the end, holds exactly A's events and none of B's",
    async () => {
      const events = await everyPage(world.ctx.a[role], { limit: 3 });
      assertOnlyOwnOrganization(owned(events), organizationA());
      const mine = (await world.db.auditEventsOf(organizationA())).map((e) => e.id);
      expect(events.map((e) => e.id).sort()).toEqual([...mine].sort());
      // CONTROL: there is something of B's to leak, and A's listing is not empty.
      expect((await idsOfB()).length).toBeGreaterThanOrEqual(3);
      expect(events.length).toBeGreaterThanOrEqual(2);
    },
    SLOW,
  );

  it(
    "[audit.cursor] a cursor made by paging in B returns none of B's events in A's scope; CONTROL: in B's scope it returns B's next page",
    async () => {
      const first = await withOrganization(world.database, world.ctx.b.owner, (scope) =>
        scope.audit.list({ limit: 1 }),
      );
      expect(first.nextCursor).not.toBeNull();
      const inA = await asA((scope) => scope.audit.list({ cursor: first.nextCursor!, limit: 100 }));
      assertOnlyOwnOrganization(owned(inA.events), organizationA());
      const theirs = await idsOfB();
      expect(inA.events.filter((e) => theirs.includes(e.id))).toEqual([]);
      const inB = await withOrganization(world.database, world.ctx.b.owner, (scope) =>
        scope.audit.list({ cursor: first.nextCursor!, limit: 100 }),
      );
      expect(inB.events.length).toBeGreaterThan(0);
      assertOnlyOwnOrganization(owned(inB.events), organizationB());
    },
    SLOW,
  );

  it(
    "[audit.filter] filters that name B's owner, an action only B has, or the instant of one of B's events return none of B's; CONTROL: in B they do",
    async () => {
      const [oldestOfB] = await world.db.auditEventsOf(organizationB());
      const instant = (await world.db.auditEventPosition(oldestOfB!.id))!.occurred_at;
      const filters: AuditListOptions[] = [
        { actorUserId: world.fixture.b.members.owner.id },
        { action: "role.changed" },
        { action: "role.changed", actorUserId: world.fixture.b.members.owner.id },
        { occurredFrom: instant },
      ];
      const theirs = await idsOfB();
      for (const filter of filters) {
        const inA = await everyPage(world.ctx.a[role], filter);
        assertOnlyOwnOrganization(owned(inA), organizationA());
        expect(
          inA.filter((e) => theirs.includes(e.id)),
          JSON.stringify(filter),
        ).toEqual([]);
        if (!("occurredFrom" in filter)) expect(inA, JSON.stringify(filter)).toEqual([]);
        const inB = await everyPage(world.ctx.b.owner, filter);
        expect(inB.length, JSON.stringify(filter)).toBeGreaterThan(0);
        assertOnlyOwnOrganization(owned(inB), organizationB());
      }
    },
    SLOW,
  );

  it(
    "[audit.guessed-id] B's real event ids, made into a cursor by hand or used as an actor, return none of B's; the audit scope reads by no event id",
    async () => {
      const theirs = await idsOfB();
      const newest = (await world.db.auditEventPosition(theirs.at(-1)!))!;
      // Just after B's newest event: every event of B is "older" than this position.
      const cursor = encodeAuditCursor(newest.occurred_at, newest.id);
      const inA = await asA((scope) => scope.audit.list({ cursor, limit: 100 }));
      assertOnlyOwnOrganization(owned(inA.events), organizationA());
      expect(inA.events.filter((e) => theirs.includes(e.id))).toEqual([]);
      for (const id of theirs) {
        const asActor = await asA((scope) => scope.audit.list({ actorUserId: id }));
        expect(asActor.events).toEqual([]);
      }
      expect(await asA(async (scope) => Object.keys(scope.audit).sort())).toEqual([
        "list",
        "record",
      ]);
      // CONTROL: the same hand-made cursor in B's scope returns B's older events.
      const inB = await withOrganization(world.database, world.ctx.b.owner, (scope) =>
        scope.audit.list({ cursor, limit: 100 }),
      );
      expect(inB.events.length).toBeGreaterThan(0);
      assertOnlyOwnOrganization(owned(inB.events), organizationB());
    },
    SLOW,
  );
});

describe("audit: the database's own guard", () => {
  it(
    "[audit.composite-key] A's runtime cannot attach personal details to B's event (23503); CONTROL: to its own event it can",
    async () => {
      const theirs = await withOrganization(world.database, world.ctx.b.owner, (scope) =>
        scope.audit.record(
          { action: "project.created", targetId: world.fixture.b.projects[0].id, metadata: {} },
          { correlationId: null },
        ),
      );
      const key = await world.db.auditEventKey(theirs.id);
      const email = `${randomBytes(6).toString("hex")}@example.test`;
      expect(
        await world.db.runtimeInsertSubject(key!.id, key!.occurred_at, organizationA(), email),
      ).toBe("23503");
      const mine = await withOrganization(world.database, world.ctx.a.owner, (scope) =>
        scope.audit.record(
          { action: "project.created", targetId: world.fixture.a.projects[0].id, metadata: {} },
          { correlationId: null },
        ),
      );
      const own = await world.db.auditEventKey(mine.id);
      expect(
        await world.db.runtimeInsertSubject(own!.id, own!.occurred_at, organizationA(), email),
      ).toBe("ok");
    },
    SLOW,
  );
});
