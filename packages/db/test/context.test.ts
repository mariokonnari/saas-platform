import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  verifyMembership,
  withOrganization,
  type Database,
  type VerifiedContext,
} from "../src/index.js";
import { databaseFromPool } from "../src/database.js";
import { createFaultyPool, type FaultyPool } from "./support/faulty-pool.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { addMember, newOrganization, newUser, openDatabase } from "./support/seed.js";

// The verified context (data foundation sub-step 5; ADR 0011, register row 23), through the PUBLIC API and as the
// RUNTIME role. The constructor answers one question with one query, and an organization that does not exist, a
// user who is not a member and a malformed id are the same answer. The context cannot be made any other way: a
// forged, cast or copied object is refused at run time, before a connection is taken. The full cross-tenant
// suite is sub-step 6; this file is the constructor and the lock on the door.

const SLOW = { timeout: 120_000 };

const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client; // the migration role, for seeding
let app: ReturnType<typeof openDatabase>;
let database: Database;
let faulty: FaultyPool; // a second Database whose pool counts the connections it hands out
let faultyDatabase: Database;
let releaseFaulty: () => void;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  app = openDatabase(clones, clone, 4);
  database = app.database;
  releaseFaulty = clones.reserve(2, "a faulty pool of 2");
  faulty = createFaultyPool({ connectionString: clone.url.runtime, max: 2 });
  faultyDatabase = databaseFromPool(faulty, () => undefined); // a test clone: an idle error is not the subject here
}, SLOW.timeout);

afterAll(async () => {
  faulty?.releaseLeaked();
  await faultyDatabase?.close();
  releaseFaulty?.();
  await app?.close();
  await owner?.end();
  await clones.finish();
}, 120_000);

describe("verifyMembership: the one constructor", SLOW, () => {
  it("returns a context for a member, built from the row, with exactly the three facts, and frozen", async () => {
    const organization = await newOrganization(owner);
    const admin = await newUser(owner, "An admin");
    await addMember(owner, organization.id, admin.id, "admin");

    const context = await verifyMembership(database, admin.id, organization.id);
    expect(context).toEqual({ organizationId: organization.id, userId: admin.id, role: "admin" });
    expect(Object.keys(context!).sort()).toEqual(["organizationId", "role", "userId"]);
    expect(Object.isFrozen(context)).toBe(true);
    // A frozen object refuses a change (in strict mode, which modules are, the assignment throws).
    expect(() => {
      (context as { role: string }).role = "owner";
    }).toThrow(TypeError);
    expect(context!.role).toBe("admin");
  });

  it("takes the organization id from the database, not from the argument: the upper-case form of a uuid works and is returned in the database's form", async () => {
    const organization = await newOrganization(owner);
    const member = await newUser(owner);
    await addMember(owner, organization.id, member.id, "member");
    const context = await verifyMembership(database, member.id, organization.id.toUpperCase());
    expect(context?.organizationId).toBe(organization.id);
  });

  it("a member, a non-member, an unknown organization, an unknown user and malformed ids: the three 'no' answers are the same null", async () => {
    const a = await newOrganization(owner);
    const b = await newOrganization(owner);
    const inA = await newUser(owner);
    const inB = await newUser(owner);
    await addMember(owner, a.id, inA.id, "owner");
    await addMember(owner, b.id, inB.id, "owner");

    expect(await verifyMembership(database, inA.id, a.id)).not.toBeNull(); // the control: a member

    const refusals = {
      "a non-member (a member of another organization)": await verifyMembership(
        database,
        inA.id,
        b.id,
      ),
      "an organization that does not exist": await verifyMembership(database, inA.id, randomUUID()),
      "a user that does not exist": await verifyMembership(database, randomUUID(), a.id),
      "a malformed organization id": await verifyMembership(database, inA.id, "not-a-uuid"),
      "an empty organization id": await verifyMembership(database, inA.id, ""),
      "an injection attempt as the organization id": await verifyMembership(
        database,
        inA.id,
        `${a.id}' OR '1'='1`,
      ),
      "a malformed user id": await verifyMembership(database, "not-a-uuid", a.id),
    };
    for (const [what, answer] of Object.entries(refusals)) expect(answer, what).toBeNull();
  });

  it("a client-supplied organization id of a non-member gives null, even for a user who is a member elsewhere", async () => {
    const mine = await newOrganization(owner);
    const theirs = await newOrganization(owner);
    const user = await newUser(owner);
    await addMember(owner, mine.id, user.id, "owner");
    expect(await verifyMembership(database, user.id, theirs.id)).toBeNull();
  });

  it("removing the membership takes effect on the very next call: nothing is cached (ADR 0002 rule 7)", async () => {
    const organization = await newOrganization(owner);
    const user = await newUser(owner);
    await addMember(owner, organization.id, user.id, "member");
    expect(await verifyMembership(database, user.id, organization.id)).not.toBeNull();
    await owner.query("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
      organization.id,
      user.id,
    ]);
    expect(await verifyMembership(database, user.id, organization.id)).toBeNull();
  });
});

describe("withOrganization: a context it did not issue is refused", SLOW, () => {
  const useIt = (context: unknown, on: Database = faultyDatabase) =>
    withOrganization(on, context as VerifiedContext, async () => "ran");

  it("control: a context issued by verifyMembership is accepted", async () => {
    const organization = await newOrganization(owner);
    const user = await newUser(owner);
    await addMember(owner, organization.id, user.id, "viewer");
    const context = (await verifyMembership(database, user.id, organization.id))!;
    expect(await useIt(context)).toBe("ran");
  });

  it("refuses a forged literal, a cast value, a spread copy of a real context, a clone, an inheriting object, null, undefined and a string", async () => {
    const organization = await newOrganization(owner);
    const user = await newUser(owner);
    await addMember(owner, organization.id, user.id, "owner");
    const real = (await verifyMembership(database, user.id, organization.id))!;
    const facts = { organizationId: organization.id, userId: user.id, role: "owner" as const };

    const forgeries: Record<string, unknown> = {
      "a literal with the right fields": facts,
      "a frozen literal with the right fields": Object.freeze({ ...facts }),
      "a cast value": facts as unknown as VerifiedContext,
      "a spread copy of a real context": { ...real },
      "a structured clone of a real context": structuredClone(real),
      "an object that inherits from a real context": Object.create(real),
      null: null,
      undefined: undefined,
      "a string (the organization id)": organization.id,
    };
    const handedOutBefore = faulty.handedOut.length;
    for (const [what, forged] of Object.entries(forgeries)) {
      await expect(useIt(forged), what).rejects.toThrow(/issued by verifyMembership/);
    }
    // The refusal happens before a connection is taken: the pool was not touched by any of the nine.
    expect(faulty.handedOut.length).toBe(handedOutBefore);
    // And the real one still works afterwards: the refusals did not change anything.
    expect(await useIt(real)).toBe("ran");
    expect(faulty.handedOut.length).toBe(handedOutBefore + 1);
  });

  it("refuses a context where the database handle is not a Database made by createDatabase", async () => {
    const organization = await newOrganization(owner);
    const user = await newUser(owner);
    await addMember(owner, organization.id, user.id, "owner");
    const real = (await verifyMembership(database, user.id, organization.id))!;
    await expect(
      withOrganization({ close: async () => undefined }, real, async () => "ran"),
    ).rejects.toThrow(/not a Database/);
  });
});

describe("the types say the same thing at compile time", SLOW, () => {
  it("a raw string is not a context (@ts-expect-error: this line must be a type error)", async () => {
    const organization = await newOrganization(owner);
    // @ts-expect-error a string is not a VerifiedContext
    const attempt = withOrganization(database, organization.id, async () => 1);
    await expect(attempt).rejects.toThrow(/issued/);
  });

  it("a hand-written object is not a context (@ts-expect-error)", async () => {
    const organization = await newOrganization(owner);
    const user = await newUser(owner);
    const literal = { organizationId: organization.id, userId: user.id, role: "owner" as const };
    // @ts-expect-error the brand is missing: an object literal is not a VerifiedContext
    const attempt = withOrganization(database, literal, async () => 1);
    await expect(attempt).rejects.toThrow(/issued/);
  });
});
