import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  verifyMembership,
  withOrganization,
  withUser,
  type Database,
  type MembershipWrite,
  type VerifiedContext,
} from "../src/index.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { waitingLocks } from "./support/locks.js";
import { addMember, newOrganization, newUser, openDatabase } from "./support/seed.js";

// The races of the membership writes (orgs-and-invites stop 3; ADR 0002 rule 9, ADR 0014 D5 and F7), FORCED: the table owner
// holds the organization's row lock, the first write starts and is seen waiting, then the second, and only then is the lock
// released. Waiters on a row lock are served in the order they came, so each race has ONE outcome, pinned here, and the second
// write always decides on the rows the first one left (the fresh re-read under the lock). No retry anywhere: a deadlock
// (40P01) would be a rejected promise, and every case asserts that both calls resolve.

const SLOW = { timeout: 120_000 };
const clones = trackClones(inject("saasTemplate"));
let clone: CloneDatabase;
let owner: pg.Client;
let database: Database;
let closeDatabase: () => Promise<void>;
const AUDIT = { correlationId: null };

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  const opened = openDatabase(clones, clone, 6);
  database = opened.database;
  closeDatabase = opened.close;
}, SLOW.timeout);
afterAll(async () => {
  await closeDatabase?.();
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

async function organizationWith(roles: Record<string, "owner" | "admin" | "member" | "viewer">) {
  const organizationId = (await newOrganization(owner)).id;
  const people: Record<string, string> = {};
  const contexts: Record<string, VerifiedContext> = {};
  for (const [label, role] of Object.entries(roles)) {
    people[label] = (await newUser(owner, `${label} ${randomBytes(3).toString("hex")}`)).id;
    await addMember(owner, organizationId, people[label]!, role);
  }
  for (const label of Object.keys(roles)) {
    contexts[label] = (await verifyMembership(database, people[label]!, organizationId))!;
  }
  return { organizationId, people, contexts };
}

/** Until `n` lock requests of this database are waiting; fails after about 10 s. */
async function untilWaiting(n: number): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if ((await waitingLocks(owner)) >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`fewer than ${n} sessions waited on a lock`);
}

/** Runs `first` then `second`, both forced to wait on the organization's row lock, then releases it. Both must resolve. */
async function forced<A, B>(
  organizationId: string,
  first: () => Promise<A>,
  second: () => Promise<B>,
): Promise<[A, B]> {
  const holder = await clone.connect("migration");
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM organizations WHERE id = $1 FOR UPDATE", [organizationId]);
    const one = first();
    await untilWaiting(1);
    const two = second();
    await untilWaiting(2);
    await holder.query("COMMIT");
    const results = await Promise.allSettled([one, two]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    return results.map((r) => (r as PromiseFulfilledResult<unknown>).value) as [A, B];
  } finally {
    await holder.end();
  }
}

const rolesOf = async (organizationId: string) =>
  Object.fromEntries(
    (
      await owner.query<{ user_id: string; role: string }>(
        "SELECT user_id, role FROM memberships WHERE organization_id = $1",
        [organizationId],
      )
    ).rows.map((row) => [row.user_id, row.role]),
  );
const actionsOf = async (organizationId: string) =>
  (
    await owner.query<{ action: string; metadata: unknown }>(
      "SELECT action, metadata FROM audit.audit_logs WHERE organization_id = $1 ORDER BY occurred_at, id",
      [organizationId],
    )
  ).rows;

describe("forced races of the membership writes (no retry on 40P01)", SLOW, () => {
  it("two owners demote each other at once: the first wins, the second is refused on its fresh role, exactly one owner remains", async () => {
    const o = await organizationWith({ first: "owner", second: "owner" });
    const [one, two] = await forced<MembershipWrite, MembershipWrite>(
      o.organizationId,
      () =>
        withOrganization(database, o.contexts.first!, (s) =>
          s.memberships.changeRole(o.people.second!, { role: "admin" }, AUDIT),
        ),
      () =>
        withOrganization(database, o.contexts.second!, (s) =>
          s.memberships.changeRole(o.people.first!, { role: "admin" }, AUDIT),
        ),
    );
    expect(one).toEqual({ ok: true });
    // The second owner's role, read again under the lock, is admin now: an admin may not act on an owner.
    expect(two).toEqual({ ok: false, reason: "forbidden" });
    const roles = await rolesOf(o.organizationId);
    expect(Object.values(roles).filter((role) => role === "owner")).toHaveLength(1);
    expect(roles[o.people.first!]).toBe("owner");
    expect(await actionsOf(o.organizationId)).toEqual([
      { action: "role.changed", metadata: { from: "owner", to: "admin" } },
    ]);
  });

  it("leave against remove: the member leaves first, so the owner's removal finds nobody (not_found); one event", async () => {
    const o = await organizationWith({ boss: "owner", leaver: "member" });
    const [left, removed] = await forced<MembershipWrite, MembershipWrite>(
      o.organizationId,
      () => withOrganization(database, o.contexts.leaver!, (s) => s.memberships.leave(AUDIT)),
      () =>
        withOrganization(database, o.contexts.boss!, (s) =>
          s.memberships.remove(o.people.leaver!, AUDIT),
        ),
    );
    expect(left).toEqual({ ok: true });
    expect(removed).toEqual({ ok: false, reason: "not_found" });
    expect(await actionsOf(o.organizationId)).toEqual([
      { action: "membership.removed", metadata: { role: "member" } },
    ]);
  });

  it("remove against leave: the owner removes first, so the member's leave finds them gone (not_member); one event", async () => {
    const o = await organizationWith({ boss: "owner", leaver: "member" });
    const [removed, left] = await forced<MembershipWrite, MembershipWrite>(
      o.organizationId,
      () =>
        withOrganization(database, o.contexts.boss!, (s) =>
          s.memberships.remove(o.people.leaver!, AUDIT),
        ),
      () => withOrganization(database, o.contexts.leaver!, (s) => s.memberships.leave(AUDIT)),
    );
    expect(removed).toEqual({ ok: true });
    expect(left).toEqual({ ok: false, reason: "not_member" });
    expect(await actionsOf(o.organizationId)).toEqual([
      { action: "membership.removed", metadata: { role: "member" } },
    ]);
  });

  it("a role change against a removal: the owner makes the member a viewer, then the admin removes them, and the event names the FRESH role", async () => {
    const o = await organizationWith({ boss: "owner", admin: "admin", target: "member" });
    const [changed, removed] = await forced<MembershipWrite, MembershipWrite>(
      o.organizationId,
      () =>
        withOrganization(database, o.contexts.boss!, (s) =>
          s.memberships.changeRole(o.people.target!, { role: "viewer" }, AUDIT),
        ),
      () =>
        withOrganization(database, o.contexts.admin!, (s) =>
          s.memberships.remove(o.people.target!, AUDIT),
        ),
    );
    expect(changed).toEqual({ ok: true });
    expect(removed).toEqual({ ok: true });
    expect((await rolesOf(o.organizationId))[o.people.target!]).toBeUndefined();
    expect(await actionsOf(o.organizationId)).toEqual([
      { action: "role.changed", metadata: { from: "member", to: "viewer" } },
      { action: "membership.removed", metadata: { role: "viewer" } },
    ]);
  });

  it("a removal against a role change: the admin removes the member first, so the owner's change finds nobody (not_found)", async () => {
    const o = await organizationWith({ boss: "owner", admin: "admin", target: "member" });
    const [removed, changed] = await forced<MembershipWrite, MembershipWrite>(
      o.organizationId,
      () =>
        withOrganization(database, o.contexts.admin!, (s) =>
          s.memberships.remove(o.people.target!, AUDIT),
        ),
      () =>
        withOrganization(database, o.contexts.boss!, (s) =>
          s.memberships.changeRole(o.people.target!, { role: "viewer" }, AUDIT),
        ),
    );
    expect(removed).toEqual({ ok: true });
    expect(changed).toEqual({ ok: false, reason: "not_found" });
    expect(await actionsOf(o.organizationId)).toEqual([
      { action: "membership.removed", metadata: { role: "member" } },
    ]);
  });

  it("two creates by one user at once: two organizations, the user the only owner of each, one event each, no error", async () => {
    const person = await newUser(owner);
    const results = await Promise.allSettled([
      withUser(database, person.id, (s) =>
        s.myOrganizations.create({ name: "First at once" }, AUDIT),
      ),
      withUser(database, person.id, (s) =>
        s.myOrganizations.create({ name: "Second at once" }, AUDIT),
      ),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const ids = results.map((r) => (r as PromiseFulfilledResult<{ id: string }>).value.id);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) {
      expect(await rolesOf(id)).toEqual({ [person.id]: "owner" });
      expect(await actionsOf(id)).toEqual([
        { action: "membership.added", metadata: { role: "owner" } },
      ]);
    }
  });
});
