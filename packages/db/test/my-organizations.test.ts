import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withUnscoped, withUser, type Database } from "../src/index.js";
import { refused } from "./support/failure.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { addMember, newOrganization, newUser, openDatabase } from "./support/seed.js";

// The named user-scoped functions (exceptions-register rows 10 and 11; orgs-and-invites stop 3), through `withUser` as the
// RUNTIME role. create: the organization, its creator as the only owner and `membership.added {role: owner}` in one
// transaction, the event by the package-private writer from the inserted row (ADR 0014 D6). list: the person's own
// organizations, read by memberships.user_id. The cross-user tests are the register's guard: user A cannot list, create into or
// see user B's organizations. Rows are read back as the owner.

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
  const opened = openDatabase(clones, clone);
  database = opened.database;
  closeDatabase = opened.close;
}, SLOW.timeout);
afterAll(async () => {
  await closeDatabase?.();
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

const membershipsOf = async (organizationId: string) =>
  (
    await owner.query<{ user_id: string; role: string }>(
      "SELECT user_id, role FROM memberships WHERE organization_id = $1 ORDER BY user_id",
      [organizationId],
    )
  ).rows;
const eventsOf = async (organizationId: string) =>
  (
    await owner.query(
      "SELECT action, actor_user_id, actor_role, target_type, target_id, metadata FROM audit.audit_logs WHERE organization_id = $1",
      [organizationId],
    )
  ).rows;

describe("create an organization (register row 11)", SLOW, () => {
  it("creates the organization, makes the creator its only owner, and records membership.added by and about them, all at once", async () => {
    const person = await newUser(owner);
    const name = `Org ${randomUUID().slice(0, 8)}`;
    const created = await withUser(database, person.id, (s) =>
      s.myOrganizations.create({ name }, AUDIT),
    );
    expect(created.name).toBe(name);
    expect(Object.keys(created).sort()).toEqual(["createdAt", "id", "name", "updatedAt"]);
    expect(await membershipsOf(created.id)).toEqual([{ user_id: person.id, role: "owner" }]);
    expect(await eventsOf(created.id)).toEqual([
      {
        action: "membership.added",
        actor_user_id: person.id,
        actor_role: "owner",
        target_type: "user",
        target_id: person.id,
        metadata: { role: "owner" },
      },
    ]);
  });

  it("is one transaction: a creator who does not exist leaves no organization, no membership and no event (23503)", async () => {
    const before = (
      await owner.query<{ n: number }>("SELECT count(*)::int AS n FROM organizations")
    ).rows[0]!.n;
    const failure = await refused(() =>
      withUser(database, randomUUID(), (s) => s.myOrganizations.create({ name: "Orphan" }, AUDIT)),
    );
    expect(failure.code).toBe("23503");
    expect(
      (await owner.query<{ n: number }>("SELECT count(*)::int AS n FROM organizations")).rows[0]!.n,
    ).toBe(before);
  });

  it("a blank or too long name, and a user id that is not a uuid, are refused before any statement (INVALID_INPUT)", async () => {
    const person = await newUser(owner);
    for (const name of ["", "  ", "x".repeat(201)]) {
      expect(
        (
          await refused(() =>
            withUser(database, person.id, (s) => s.myOrganizations.create({ name }, AUDIT)),
          )
        ).code,
      ).toBe("INVALID_INPUT");
    }
    expect(
      (await refused(() => withUser(database, "not-a-uuid", (s) => s.myOrganizations.list()))).code,
    ).toBe("INVALID_INPUT");
  });
});

describe("list my organizations (register row 10)", SLOW, () => {
  it("lists exactly the person's organizations with their role in each, by name, and nobody else's", async () => {
    const person = await newUser(owner);
    const someone = await newUser(owner);
    const first = await newOrganization(owner, `A first ${randomUUID().slice(0, 6)}`);
    const second = await newOrganization(owner, `B second ${randomUUID().slice(0, 6)}`);
    const notMine = await newOrganization(owner, `C not mine ${randomUUID().slice(0, 6)}`);
    await addMember(owner, first.id, person.id, "viewer");
    await addMember(owner, second.id, person.id, "admin");
    await addMember(owner, notMine.id, someone.id, "owner");
    const listed = await withUser(database, person.id, (s) => s.myOrganizations.list());
    expect(listed.map((o) => [o.id, o.name, o.role])).toEqual([
      [first.id, first.name, "viewer"],
      [second.id, second.name, "admin"],
    ]);
    expect(Object.keys(listed[0]!).sort()).toEqual(["id", "joinedAt", "name", "role"]);
  });

  it("cross-user: what A creates is A's alone; B's list does not show it, and A's list does not show B's", async () => {
    const userA = await newUser(owner);
    const userB = await newUser(owner);
    const ofA = await withUser(database, userA.id, (s) =>
      s.myOrganizations.create({ name: "A's org" }, AUDIT),
    );
    const ofB = await withUser(database, userB.id, (s) =>
      s.myOrganizations.create({ name: "B's org" }, AUDIT),
    );
    const listA = await withUser(database, userA.id, (s) => s.myOrganizations.list());
    const listB = await withUser(database, userB.id, (s) => s.myOrganizations.list());
    expect(listA.map((o) => o.id)).toEqual([ofA.id]);
    expect(listB.map((o) => o.id)).toEqual([ofB.id]);
    expect(await membershipsOf(ofA.id)).toEqual([{ user_id: userA.id, role: "owner" }]);
    expect(await membershipsOf(ofB.id)).toEqual([{ user_id: userB.id, role: "owner" }]);
  });

  it("control: a person with no membership lists nothing", async () => {
    const person = await newUser(owner);
    expect(await withUser(database, person.id, (s) => s.myOrganizations.list())).toEqual([]);
  });

  it("the read can use memberships_user_id_idx (the index of migration 0006): the plan with sequential scans off names it", async () => {
    await owner.query("BEGIN");
    try {
      await owner.query("SET LOCAL enable_seqscan = off");
      const { rows } = await owner.query<{ "QUERY PLAN": string }>(
        `EXPLAIN SELECT o.id FROM memberships m JOIN organizations o ON o.id = m.organization_id WHERE m.user_id = $1`,
        [randomUUID()],
      );
      expect(rows.map((r) => r["QUERY PLAN"]).join("\n")).toContain("memberships_user_id_idx");
    } finally {
      await owner.query("ROLLBACK");
    }
  });
});

describe("the scope: the named functions only, and never on the scope jobs get", SLOW, () => {
  it("withUser offers myOrganizations (list and create), the invitation accept and the demo functions, and nothing else", async () => {
    const person = await newUser(owner);
    const keys = await withUser(database, person.id, async (s) => ({
      scope: Object.keys(s).sort(),
      functions: Object.keys(s.myOrganizations).sort(),
      invitations: Object.keys(s.invitations).sort(),
      demo: Object.keys(s.demo).sort(),
    }));
    // `invitations.accept` joined the user scope in orgs-and-invites stop 4b (register row 12); `demo` in going-public stop 6
    // (register rows 36 and 37).
    expect(keys).toEqual({
      scope: ["demo", "invitations", "myOrganizations"],
      functions: ["create", "list"],
      invitations: ["accept"],
      demo: ["acceptInvitation", "identity", "switchMember"],
    });
  });

  it("control: the unscoped scope (what a system job is given) has no myOrganizations", async () => {
    const keys = await withUnscoped(database, async (s) => Object.keys(s));
    expect(keys).not.toContain("myOrganizations");
    expect(keys).not.toContain("invitations");
  });
});
