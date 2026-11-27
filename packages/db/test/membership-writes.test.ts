import { randomUUID } from "node:crypto";
import { authorize, mayChangeRole, mayRemoveMember, ROLES, type Role } from "@saas/shared";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  verifyMembership,
  withOrganization,
  type Database,
  type MembershipWrite,
  type VerifiedContext,
} from "../src/index.js";
import { refused } from "./support/failure.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { addMember, newOrganization, newUser, openDatabase } from "./support/seed.js";

// The membership and organization writes (orgs-and-invites stop 3; ADR 0002 rules 7 to 9, ADR 0004 rule 4, ADR 0014 D5 and D7),
// through the real data layer as the RUNTIME role. Each case runs on a FRESH team, so no case changes another's rows. Each
// checks the result, the rows (read back as the owner, never through the layer under test) and the events; a refusal also
// checks that NOTHING changed: not a membership, not an event. The expected outcome of the role-assignment cases comes from
// the shared rules (authorize, mayChangeRole, mayRemoveMember), which their own suite pins cell by cell; what this file shows
// is that the data layer asks them on the FRESH row, under the organization lock, and writes and records exactly when they say
// yes. A few cases are also written out by hand, so a rule changed by mistake in both places is still caught.

const SLOW = { timeout: 300_000 };
const clones = trackClones(inject("saasTemplate"));
let clone: CloneDatabase;
let owner: pg.Client;
let database: Database;
let closeDatabase: () => Promise<void>;
const AUDIT = { correlationId: null };

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  const opened = openDatabase(clones, clone);
  database = opened.database;
  closeDatabase = opened.close;
}, SLOW.timeout);
afterAll(async () => {
  await closeDatabase?.();
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

type Team = {
  organizationId: string;
  /** One person per role, and a second owner (so the last-owner rule does not decide the role-assignment cases). */
  people: Record<Role, string> & { owner2: string };
  /** A second person holding each role, so that "an X acts on an X" acts on someone else (owner: the second owner). */
  others: Record<Role, string>;
  as: (who: Role | "owner2") => Promise<VerifiedContext>;
};

/** A new organization with an owner, a second owner, an admin, a member and a viewer. `owners: 1` leaves out the second owner. */
async function team(options: { owners?: 1 | 2 } = {}): Promise<Team> {
  const organizationId = (await newOrganization(owner)).id;
  const people = {} as Team["people"];
  for (const role of ROLES) {
    people[role] = (await newUser(owner, `A ${role}`)).id;
    await addMember(owner, organizationId, people[role], role);
  }
  people.owner2 = (await newUser(owner, "A second owner")).id;
  if ((options.owners ?? 2) === 2) await addMember(owner, organizationId, people.owner2, "owner");
  const others = { owner: people.owner2 } as Record<Role, string>;
  for (const role of ["admin", "member", "viewer"] as const) {
    others[role] = (await newUser(owner, `Another ${role}`)).id;
    await addMember(owner, organizationId, others[role], role);
  }
  return {
    organizationId,
    people,
    others,
    as: async (who) => (await verifyMembership(database, people[who], organizationId))!,
  };
}

/** The organization's memberships and its events, as text: equal before and after means nothing changed. */
async function state(organizationId: string): Promise<string> {
  const members = await owner.query(
    "SELECT user_id, role FROM memberships WHERE organization_id = $1 ORDER BY user_id",
    [organizationId],
  );
  const events = await owner.query(
    "SELECT action, target_id, metadata FROM audit.audit_logs WHERE organization_id = $1 ORDER BY occurred_at, id",
    [organizationId],
  );
  return JSON.stringify([members.rows, events.rows]);
}
const roleOf = async (organizationId: string, userId: string) =>
  (
    await owner.query<{ role: string }>(
      "SELECT role FROM memberships WHERE organization_id = $1 AND user_id = $2",
      [organizationId, userId],
    )
  ).rows[0]?.role;
const eventsOf = async (organizationId: string, action: string) =>
  (
    await owner.query<{ actor_user_id: string; target_id: string; metadata: unknown }>(
      "SELECT actor_user_id, target_id, metadata FROM audit.audit_logs WHERE organization_id = $1 AND action = $2",
      [organizationId, action],
    )
  ).rows;

/** Runs a write that must be refused for `reason`, and shows that nothing changed. */
async function refusedWith(t: Team, reason: string, run: () => Promise<MembershipWrite>) {
  const before = await state(t.organizationId);
  expect(await run()).toEqual({ ok: false, reason });
  expect(await state(t.organizationId)).toBe(before);
}

describe(
  "changeRole, as every role, on every role, to every role (64 cases, each on a fresh team)",
  SLOW,
  () => {
    const cases = ROLES.flatMap((actor) =>
      ROLES.flatMap((target) => ROLES.map((to) => [actor, target, to] as const)),
    );
    it.each(cases)("%s changes a %s to %s", async (actor, target, to) => {
      const t = await team();
      // The actor acts on SOMEONE ELSE holding the target role.
      const targetId = actor === target ? t.others[target] : t.people[target];
      const allowed =
        authorize({ userId: t.people[actor], role: actor }, "member:update_role") &&
        mayChangeRole(actor, target, to);
      const run = async () =>
        withOrganization(database, await t.as(actor), (scope) =>
          scope.memberships.changeRole(targetId, { role: to }, AUDIT),
        );
      if (!allowed) {
        await refusedWith(t, "forbidden", run);
        return;
      }
      expect(await run()).toEqual({ ok: true });
      expect(await roleOf(t.organizationId, targetId)).toBe(to);
      expect(await eventsOf(t.organizationId, "role.changed")).toEqual([
        { actor_user_id: t.people[actor], target_id: targetId, metadata: { from: target, to } },
      ]);
    });

    it("written out by hand: an admin cannot grant admin or owner, cannot act on an owner, and a member cannot act at all", async () => {
      const t = await team();
      const admin = await t.as("admin");
      const member = await t.as("member");
      await refusedWith(t, "forbidden", () =>
        withOrganization(database, admin, (s) =>
          s.memberships.changeRole(t.people.member, { role: "admin" }, AUDIT),
        ),
      );
      await refusedWith(t, "forbidden", () =>
        withOrganization(database, admin, (s) =>
          s.memberships.changeRole(t.people.member, { role: "owner" }, AUDIT),
        ),
      );
      await refusedWith(t, "forbidden", () =>
        withOrganization(database, admin, (s) =>
          s.memberships.changeRole(t.people.owner, { role: "viewer" }, AUDIT),
        ),
      );
      await refusedWith(t, "forbidden", () =>
        withOrganization(database, admin, (s) =>
          s.memberships.changeRole(t.people.admin, { role: "member" }, AUDIT),
        ),
      );
      await refusedWith(t, "forbidden", () =>
        withOrganization(database, member, (s) =>
          s.memberships.changeRole(t.people.viewer, { role: "member" }, AUDIT),
        ),
      );
      // Control: the admin CAN make the member a viewer.
      expect(
        await withOrganization(database, admin, (s) =>
          s.memberships.changeRole(t.people.member, { role: "viewer" }, AUDIT),
        ),
      ).toEqual({ ok: true });
    });
  },
);

describe("remove, as every role, on every role (16 cases), and the refusals", SLOW, () => {
  const cases = ROLES.flatMap((actor) => ROLES.map((target) => [actor, target] as const));
  it.each(cases)("%s removes a %s", async (actor, target) => {
    const t = await team();
    const targetId = actor === target ? t.others[target] : t.people[target];
    const run = async () =>
      withOrganization(database, await t.as(actor), (scope) =>
        scope.memberships.remove(targetId, AUDIT),
      );
    const permitted = authorize({ userId: t.people[actor], role: actor }, "member:remove");
    if (!permitted || !mayRemoveMember(actor, target)) {
      // A role without member:remove is refused before the target is even looked at.
      await refusedWith(t, "forbidden", run);
      return;
    }
    expect(await run()).toEqual({ ok: true });
    expect(await roleOf(t.organizationId, targetId)).toBeUndefined();
    // Recorded BEFORE the delete (D7): the writer found the target still a member, and the event names them and their role.
    expect(await eventsOf(t.organizationId, "membership.removed")).toEqual([
      { actor_user_id: t.people[actor], target_id: targetId, metadata: { role: target } },
    ]);
  });

  it("removing oneself is refused (that is leave), for the owner and the admin", async () => {
    const t = await team();
    for (const who of ["owner", "admin"] as const) {
      const context = await t.as(who);
      await refusedWith(t, "self", () =>
        withOrganization(database, context, (s) => s.memberships.remove(t.people[who], AUDIT)),
      );
    }
  });

  it("a target who is not a member of this organization is not found (an id of another organization is an id of nobody)", async () => {
    const t = await team();
    const other = await team();
    const context = await t.as("owner");
    for (const target of [randomUUID(), other.people.member]) {
      await refusedWith(t, "not_found", () =>
        withOrganization(database, context, (s) => s.memberships.remove(target, AUDIT)),
      );
      await refusedWith(t, "not_found", () =>
        withOrganization(database, context, (s) =>
          s.memberships.changeRole(target, { role: "viewer" }, AUDIT),
        ),
      );
    }
    expect(await roleOf(other.organizationId, other.people.member)).toBe("member");
  });

  it("a role without the permission learns nothing about who is a member: forbidden for a real member, a member of another organization and nobody alike", async () => {
    // The permission is checked on the fresh role BEFORE the target is looked at, so the answer cannot tell a member from a
    // stranger. (Mutation M7 of stop 3 moved the check after the lookup, and no test saw the oracle until this one.)
    const t = await team();
    const other = await team();
    for (const who of ["member", "viewer"] as const) {
      const context = await t.as(who);
      for (const target of [t.people.admin, other.people.member, randomUUID()]) {
        await refusedWith(t, "forbidden", () =>
          withOrganization(database, context, (s) => s.memberships.remove(target, AUDIT)),
        );
        await refusedWith(t, "forbidden", () =>
          withOrganization(database, context, (s) =>
            s.memberships.changeRole(target, { role: "viewer" }, AUDIT),
          ),
        );
      }
    }
  });

  it("an input that is not a user id or not a role is refused before any statement (INVALID_INPUT)", async () => {
    const t = await team();
    const context = await t.as("owner");
    const before = await state(t.organizationId);
    for (const run of [
      () => withOrganization(database, context, (s) => s.memberships.remove("not-a-uuid", AUDIT)),
      () =>
        withOrganization(database, context, (s) =>
          s.memberships.changeRole(t.people.member, { role: "superuser" as Role }, AUDIT),
        ),
      () =>
        withOrganization(database, context, (s) =>
          s.memberships.changeRole("1", { role: "viewer" }, AUDIT),
        ),
    ]) {
      expect((await refused(run)).code).toBe("INVALID_INPUT");
    }
    expect(await state(t.organizationId)).toBe(before);
  });
});

describe("leave, as every role", SLOW, () => {
  it.each(ROLES)(
    "the %s leaves: their membership goes, membership.removed is recorded about themselves",
    async (who) => {
      const t = await team();
      const context = await t.as(who);
      expect(await withOrganization(database, context, (s) => s.memberships.leave(AUDIT))).toEqual({
        ok: true,
      });
      expect(await roleOf(t.organizationId, t.people[who])).toBeUndefined();
      expect(await eventsOf(t.organizationId, "membership.removed")).toEqual([
        { actor_user_id: t.people[who], target_id: t.people[who], metadata: { role: who } },
      ]);
    },
  );
});

describe("the last-owner rule (ADR 0002 rule 9)", SLOW, () => {
  it("the only owner can neither leave nor demote themselves: last_owner, nothing changed", async () => {
    const t = await team({ owners: 1 });
    const context = await t.as("owner");
    await refusedWith(t, "last_owner", () =>
      withOrganization(database, context, (s) => s.memberships.leave(AUDIT)),
    );
    for (const to of ["admin", "member", "viewer"] as const) {
      await refusedWith(t, "last_owner", () =>
        withOrganization(database, context, (s) =>
          s.memberships.changeRole(t.people.owner, { role: to }, AUDIT),
        ),
      );
    }
  });

  it("control: with two owners, one demotes the other, then the one left cannot demote themselves", async () => {
    const t = await team();
    const first = await t.as("owner");
    expect(
      await withOrganization(database, first, (s) =>
        s.memberships.changeRole(t.people.owner2, { role: "admin" }, AUDIT),
      ),
    ).toEqual({ ok: true });
    await refusedWith(t, "last_owner", () =>
      withOrganization(database, first, (s) =>
        s.memberships.changeRole(t.people.owner, { role: "admin" }, AUDIT),
      ),
    );
  });

  it("control: with two owners, one leaves, and the other can then not leave", async () => {
    const t = await team();
    expect(
      await withOrganization(database, await t.as("owner2"), (s) => s.memberships.leave(AUDIT)),
    ).toEqual({ ok: true });
    await refusedWith(t, "last_owner", async () =>
      withOrganization(database, await t.as("owner"), (s) => s.memberships.leave(AUDIT)),
    );
  });

  it("an owner may demote ANOTHER owner, and an owner may promote someone to owner (then demoting the first is allowed)", async () => {
    const t = await team({ owners: 1 });
    const context = await t.as("owner");
    expect(
      await withOrganization(database, context, (s) =>
        s.memberships.changeRole(t.people.admin, { role: "owner" }, AUDIT),
      ),
    ).toEqual({ ok: true });
    expect(
      await withOrganization(database, context, (s) =>
        s.memberships.changeRole(t.people.owner, { role: "member" }, AUDIT),
      ),
    ).toEqual({ ok: true });
    expect(await roleOf(t.organizationId, t.people.admin)).toBe("owner");
  });
});

describe(
  "a member removed or demoted is refused on the next write: the role is read again under the lock (F7)",
  SLOW,
  () => {
    it("removed: their context, issued before, gets not_member on every write; nothing changes", async () => {
      const t = await team();
      const stale = await t.as("admin");
      expect(
        await withOrganization(database, await t.as("owner"), (s) =>
          s.memberships.remove(t.people.admin, AUDIT),
        ),
      ).toEqual({ ok: true });
      await refusedWith(t, "not_member", () =>
        withOrganization(database, stale, (s) =>
          s.memberships.changeRole(t.people.viewer, { role: "member" }, AUDIT),
        ),
      );
      await refusedWith(t, "not_member", () =>
        withOrganization(database, stale, (s) => s.memberships.remove(t.people.viewer, AUDIT)),
      );
      await refusedWith(t, "not_member", () =>
        withOrganization(database, stale, (s) => s.memberships.leave(AUDIT)),
      );
      const before = await state(t.organizationId);
      expect(
        await withOrganization(database, stale, (s) =>
          s.organization.rename({ name: "Taken over" }, AUDIT),
        ),
      ).toEqual({ ok: false, reason: "not_member" });
      expect(await state(t.organizationId)).toBe(before);
    });

    it("demoted: an admin made a member is refused what an admin may do, on the role as it is now", async () => {
      const t = await team();
      const stale = await t.as("admin");
      expect(
        await withOrganization(database, await t.as("owner"), (s) =>
          s.memberships.changeRole(t.people.admin, { role: "member" }, AUDIT),
        ),
      ).toEqual({ ok: true });
      await refusedWith(t, "forbidden", () =>
        withOrganization(database, stale, (s) =>
          s.memberships.changeRole(t.people.viewer, { role: "member" }, AUDIT),
        ),
      );
      await refusedWith(t, "forbidden", () =>
        withOrganization(database, stale, (s) => s.memberships.remove(t.people.viewer, AUDIT)),
      );
      expect(
        await withOrganization(database, stale, (s) =>
          s.organization.rename({ name: "Taken over" }, AUDIT),
        ),
      ).toEqual({ ok: false, reason: "forbidden" });
    });

    it("control: the same writes by a current admin succeed", async () => {
      const t = await team();
      const admin = await t.as("admin");
      expect(
        await withOrganization(database, admin, (s) =>
          s.memberships.changeRole(t.people.viewer, { role: "member" }, AUDIT),
        ),
      ).toEqual({ ok: true });
      expect(
        await withOrganization(database, admin, (s) =>
          s.organization.rename({ name: "Renamed by the admin" }, AUDIT),
        ),
      ).toEqual({ ok: true });
    });
  },
);

describe("rename, as every role (settings:update)", SLOW, () => {
  it.each(ROLES)("the %s renames the organization", async (who) => {
    const t = await team();
    const name = `Renamed ${randomUUID().slice(0, 8)}`;
    const run = async () =>
      withOrganization(database, await t.as(who), (s) => s.organization.rename({ name }, AUDIT));
    if (!authorize({ userId: t.people[who], role: who }, "settings:update")) {
      const before = await state(t.organizationId);
      expect(await run()).toEqual({ ok: false, reason: "forbidden" });
      expect(await state(t.organizationId)).toBe(before);
      return;
    }
    expect(await run()).toEqual({ ok: true });
    const { rows } = await owner.query("SELECT name FROM organizations WHERE id = $1", [
      t.organizationId,
    ]);
    expect(rows).toEqual([{ name }]);
    expect(await eventsOf(t.organizationId, "organization.settings_changed")).toEqual([
      {
        actor_user_id: t.people[who],
        target_id: t.organizationId,
        metadata: { changed: ["name"] },
      },
    ]);
  });

  it("a blank or too long name is refused before any statement (INVALID_INPUT)", async () => {
    const t = await team();
    const context = await t.as("owner");
    for (const name of ["", "   ", "x".repeat(201)]) {
      expect(
        (
          await refused(() =>
            withOrganization(database, context, (s) => s.organization.rename({ name }, AUDIT)),
          )
        ).code,
        JSON.stringify(name.slice(0, 5)),
      ).toBe("INVALID_INPUT");
    }
  });
});
