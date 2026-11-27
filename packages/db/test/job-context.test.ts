import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  verifyMembership,
  withOrganization,
  type Database,
  type VerifiedContext,
} from "../src/index.js";
import type { JobContext } from "../src/jobs/job-context.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { testScopes } from "./support/job-registry.js";
import { addMember, newOrganization, newUser, openDatabase } from "./support/seed.js";

// The organization-bound JobContext (exceptions-register row 24; ADR 0005 amendment of 2026-11-02, built in orgs-and-invites stop 4a):
// issued only by the job layer after it finds the organization, carrying the organization and nothing about a person, refused when
// forged, cast or copied, and never interchangeable with a member's VerifiedContext in either direction. The scan of who may issue one
// is tools/test/job-context-issuers.test.ts; the leak suite from the job scope is leak/invitations.test.ts.

const SLOW = { timeout: 120_000 };
const clones = trackClones(inject("saasTemplate"));
let clone: CloneDatabase;
let owner: pg.Client;
let database: Database;
let closeDatabase: () => Promise<void>;
let organizationId: string;
let adminId: string;
let memberContext: VerifiedContext;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  const opened = openDatabase(clones, clone, 3);
  database = opened.database;
  closeDatabase = opened.close;
  organizationId = (await newOrganization(owner)).id;
  adminId = (await newUser(owner, "An admin")).id;
  await addMember(owner, organizationId, adminId, "admin");
  memberContext = (await verifyMembership(database, adminId, organizationId))!;
}, SLOW.timeout);
afterAll(async () => {
  await closeDatabase?.();
  await owner?.end();
  await clones.finish();
}, SLOW.timeout);

const issue = (id: string) => testScopes.issueJobContext(database, id);
const refusedBy = async (context: unknown): Promise<string> => {
  try {
    await testScopes.withJob(database, context as JobContext, async () => "ran");
  } catch (error) {
    return (error as Error).message;
  }
  return "accepted";
};
const REFUSAL =
  "the job scope needs a context issued by the job layer: a missing, forged, cast or copied object is refused";

describe("issued only after the organization is found, carrying the organization and nothing else", () => {
  it(
    "an existing organization: a frozen context whose only key is organizationId, taken from the row",
    SLOW,
    async () => {
      const context = await issue(organizationId);
      expect(context).not.toBeNull();
      expect(Object.keys(context!)).toEqual(["organizationId"]);
      expect(context!.organizationId).toBe(organizationId);
      expect(Object.isFrozen(context)).toBe(true);
      expect("userId" in context!).toBe(false);
      expect("role" in context!).toBe(false);
    },
  );

  it(
    "an organization that does not exist, and a value that is not a uuid: null, no context",
    SLOW,
    async () => {
      expect(await issue(randomUUID())).toBeNull();
      expect(await issue("not-a-uuid")).toBeNull();
      expect(await issue("")).toBeNull();
    },
  );

  it("each issue is a new object: two jobs never share a context", SLOW, async () => {
    const one = await issue(organizationId);
    const two = await issue(organizationId);
    expect(one).not.toBe(two);
    expect(await refusedBy(one)).toBe("accepted");
    expect(await refusedBy(two)).toBe("accepted");
  });
});

describe("withJob refuses every context the job layer did not issue, before a connection is taken", () => {
  it.each([
    ["a forged literal", () => ({ organizationId })],
    ["a frozen forged literal", () => Object.freeze({ organizationId })],
    ["null", () => null],
    ["undefined", () => undefined],
    ["a string", () => organizationId],
  ])("%s", SLOW, async (_, make) => {
    expect(await refusedBy(make())).toBe(REFUSAL);
  });

  it(
    "a spread COPY of a real context, and a cast one (the copy is a different object)",
    SLOW,
    async () => {
      const real = (await issue(organizationId))!;
      expect(await refusedBy({ ...real })).toBe(REFUSAL);
      expect(await refusedBy(Object.assign({}, real) as unknown as JobContext)).toBe(REFUSAL);
      expect(await refusedBy(real)).toBe("accepted");
    },
  );

  it("a member's VerifiedContext is not a JobContext", SLOW, async () => {
    expect(await refusedBy(memberContext)).toBe(REFUSAL);
  });

  it(
    "and the other way round: withOrganization refuses a JobContext (a job never acts as a member)",
    SLOW,
    async () => {
      const real = (await issue(organizationId))!;
      await expect(
        withOrganization(database, real as unknown as VerifiedContext, async () => "ran"),
      ).rejects.toThrow(/withOrganization needs a context issued by verifyMembership/);
    },
  );
});

describe("the job scope is narrower than a member's: no audit writer, no member write, no enqueue, no projects", () => {
  it("its keys and its functions are exactly these", SLOW, async () => {
    const shape = await testScopes.withJob(
      database,
      (await issue(organizationId))!,
      async (scope) =>
        Object.fromEntries(
          Object.entries(scope).map(([key, value]) => [key, Object.keys(value).sort()]),
        ),
    );
    expect(shape).toEqual({
      organization: ["get"],
      memberships: ["verifyActor"],
      invitations: ["findForSend", "storeTokenHash"],
    });
  });

  it("organization.get is the job's organization", SLOW, async () => {
    const found = await testScopes.withJob(database, (await issue(organizationId))!, (scope) =>
      scope.organization.get(),
    );
    expect(found?.id).toBe(organizationId);
  });
});

describe("verifyActor reads the membership again at run time (ADR 0002 rule 7, ADR 0014 D15)", () => {
  const verify = async (userId: string, permission: "invitation:create" | "member:read") =>
    testScopes.withJob(database, (await issue(organizationId))!, (scope) =>
      scope.memberships.verifyActor(userId, permission),
    );

  it(
    "a member who holds the permission: a frozen record of the fresh row, which is NOT a VerifiedContext",
    SLOW,
    async () => {
      const actor = await verify(adminId, "invitation:create");
      expect(actor).toEqual({ userId: adminId, role: "admin" });
      expect(Object.isFrozen(actor)).toBe(true);
      await expect(
        withOrganization(database, actor as unknown as VerifiedContext, async () => "ran"),
      ).rejects.toThrow(/withOrganization needs a context issued by verifyMembership/);
    },
  );

  it(
    "demoted below the permission: null; removed: null; never a member, or of another organization: null",
    SLOW,
    async () => {
      const demoted = (await newUser(owner, "Demoted")).id;
      await addMember(owner, organizationId, demoted, "admin");
      expect(await verify(demoted, "invitation:create")).not.toBeNull();
      await owner.query(
        "UPDATE memberships SET role = 'member' WHERE organization_id = $1 AND user_id = $2",
        [organizationId, demoted],
      );
      expect(await verify(demoted, "invitation:create")).toBeNull();
      // Control: the demoted person still holds a permission a member has.
      expect(await verify(demoted, "member:read")).toEqual({ userId: demoted, role: "member" });

      await owner.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
        organizationId,
        demoted,
      ]);
      expect(await verify(demoted, "member:read")).toBeNull();

      const elsewhere = (await newUser(owner, "Elsewhere")).id;
      const otherOrganization = (await newOrganization(owner)).id;
      await addMember(owner, otherOrganization, elsewhere, "owner");
      expect(await verify(elsewhere, "invitation:create")).toBeNull();
      expect(await verify(randomUUID(), "member:read")).toBeNull();
      expect(await verify("not-a-uuid", "member:read")).toBeNull();
    },
  );
});
