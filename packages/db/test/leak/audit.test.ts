import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withOrganization, type OrganizationScope } from "../../src/index.js";
import { refused } from "../support/failure.js";
import { trackClones } from "../support/harness.js";
import { ROLES, startLeakWorld, type LeakWorld } from "../support/leak-world.js";

// THE CROSS-TENANT LEAK SUITE, AUDIT (audit foundation stop 4). The question: can organization A, through the public
// data layer, write an audit event for organization B, or attach personal details to one of B's events? Each attack
// runs as all four roles of A (scoping must not depend on a role, ADR 0004 rule 6), and B's events are read back as
// the owner through test/support/leak-db.ts. The read of the log (`scope.audit.list`) and its attacks (cursor, filter,
// guessed id) come in stop 5. Sentinels are made at run time (CLAUDE.md rule 15).

const SLOW = 120_000;
const template = inject("saasTemplate");
const clones = trackClones(template);
let world: LeakWorld;

beforeAll(async () => {
  world = await startLeakWorld(clones, { max: 2 });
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
    "[audit.record] an event recorded by A is A's, even about one of B's ids; B's events are unchanged",
    async () => {
      const before = await world.db.auditEventsOf(organizationB());
      const correlationId = randomUUID();
      const theirProject = world.fixture.b.projects[0].id;
      const { id } = await asA((scope) =>
        scope.audit.record(
          { action: "project.deleted", targetId: theirProject, metadata: {} },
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
});

describe("audit: the database's own guard", () => {
  it(
    "[audit.composite-key] A's runtime cannot attach personal details to B's event (23503); CONTROL: to its own event it can",
    async () => {
      const theirs = await withOrganization(world.database, world.ctx.b.owner, (scope) =>
        scope.audit.record(
          { action: "project.created", targetId: randomUUID(), metadata: {} },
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
          { action: "project.created", targetId: randomUUID(), metadata: {} },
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
