import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  verifyMembership,
  withOrganization,
  withUnscoped,
  type Database,
  type VerifiedContext,
} from "../src/index.js";
import { databaseFromPool } from "../src/database.js";
import { createFaultyPool, type FaultyPool } from "./support/faulty-pool.js";
import { refused } from "./support/failure.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { addMember, newOrganization, newUser, openDatabase } from "./support/seed.js";
import { AUDIT } from "./support/audit.js";
import { project } from "./support/projects.js";

// The one transaction path (data foundation sub-step 5; register row 22, Drizzle issue #6241, note N64). The
// pool here has TWO connections and a short wait, so a client that is never given back shows within a few calls
// as a "timeout exceeded when trying to connect" instead of a hang: that is how every test below would go red if
// the release in `finally` were removed. Through the public API only, except for the one seam that lets a pool's
// clients be made to refuse BEGIN (`databaseFromPool`, not exported from the package entry).

const SLOW = { timeout: 120_000 };
const POOL_MAX = 2;
const CALLS = 6; // more than the pool holds: a leak of one client per failure cannot go unnoticed

const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;
let faulty: FaultyPool;
let database: Database; // the Database under test: its pool is the faulty one
let app: ReturnType<typeof openDatabase>; // a normal Database, only to issue the context
let releaseBudget: () => void;
let context: VerifiedContext;
let organizationId: string;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  releaseBudget = clones.reserve(POOL_MAX, "the pool of this file");
  app = openDatabase(clones, clone, 2);
  faulty = createFaultyPool({
    connectionString: clone.url.runtime,
    max: POOL_MAX,
    connectionTimeoutMillis: 3000,
  });
  database = databaseFromPool(faulty, () => undefined); // a test clone: an idle error is not the subject here

  const organization = await newOrganization(owner);
  const member = await newUser(owner);
  await addMember(owner, organization.id, member.id, "owner");
  organizationId = organization.id;
  // verifyMembership reads through pool.query, which the faulty pool's connect() override does not support, so
  // the context is issued on a normal Database. A context belongs to no pool: any Database accepts it.
  context = (await verifyMembership(app.database, member.id, organization.id))!;
}, SLOW.timeout);

afterAll(async () => {
  faulty?.releaseLeaked();
  await database?.close();
  releaseBudget?.();
  await app?.close();
  await owner?.end();
  await clones.finish();
}, 120_000);

const inUse = () => faulty.checkedOut;
const projectsNamed = async (name: string) =>
  (
    await owner.query("SELECT 1 FROM projects WHERE organization_id = $1 AND name = $2", [
      organizationId,
      name,
    ])
  ).rowCount;

describe("a transaction that works", SLOW, () => {
  it("control: a transaction that commits returns its client (nothing checked out afterwards)", async () => {
    for (let call = 0; call < CALLS; call += 1) {
      await withUnscoped(database, (scope) => scope.users.findById(randomUUID()));
    }
    expect(inUse()).toBe(0);
  });

  it("the work of one call is one transaction: when it throws, everything it wrote is rolled back", async () => {
    const name = `Rolled back ${randomUUID().slice(0, 8)}`;
    await expect(
      withOrganization(database, context, async (scope) => {
        await scope.projects.create({ name }, AUDIT);
        expect(await projectsNamed(name)).toBe(0); // not visible to another connection before the commit
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await projectsNamed(name)).toBe(0);
  });
});

describe("the connection is released when the work fails", SLOW, () => {
  it("an error thrown by the caller's code, more times than the pool has connections: every call still gets one", async () => {
    for (let call = 0; call < CALLS; call += 1) {
      await expect(
        withUnscoped(database, async () => {
          throw new Error(`failure ${call}`);
        }),
      ).rejects.toThrow(`failure ${call}`);
    }
    expect(inUse()).toBe(0);
    // A client whose work failed is destroyed, not handed to the next caller: nothing is known about its state
    // (release(true) in runInTransaction), so the pool holds no connection at all after six failures.
    expect(faulty.totalCount).toBe(0);
    // And the pool still works.
    await withUnscoped(database, (scope) => scope.users.findById(randomUUID()));
  });

  it("an error from the database (a CHECK violation, a blank name) is released too, and carries its SQLSTATE", async () => {
    for (let call = 0; call < CALLS; call += 1) {
      const failure = await refused(() =>
        withOrganization(database, context, (scope) =>
          scope.projects.create({ name: "   " }, AUDIT),
        ),
      );
      expect(failure.code).toBe("23514");
    }
    expect(inUse()).toBe(0);
  });

  // Projects step, stop 2: a duplicate name (23505) is answered as the result project_name_taken. Its statement failed, so the
  // transaction is aborted and its COMMIT becomes a ROLLBACK: the callback returns normally and the connection goes back.
  it("a refused name (23505 answered as project_name_taken) releases its connection too, more times than the pool has connections", async () => {
    const name = `Twice ${randomUUID().slice(0, 8)}`;
    project(
      await withOrganization(database, context, (scope) => scope.projects.create({ name }, AUDIT)),
    );
    for (let call = 0; call < CALLS; call += 1) {
      expect(
        await withOrganization(database, context, (scope) =>
          scope.projects.create({ name }, AUDIT),
        ),
      ).toEqual({ ok: false, reason: "project_name_taken" });
    }
    expect(inUse()).toBe(0);
    expect(await projectsNamed(name)).toBe(1);
  });
});

describe("a failing BEGIN (Drizzle issue #6241, note N64)", SLOW, () => {
  it("leaks no connection, however many times it fails, and does not poison the pool", async () => {
    faulty.failBegin = true;
    try {
      for (let call = 0; call < CALLS; call += 1) {
        const failure = await refused(() =>
          withUnscoped(database, (scope) => scope.users.findById(randomUUID())),
        );
        expect(failure.message).toMatch(/injected BEGIN failure/); // Drizzle wraps it: the cause is the injected error
      }
      expect(inUse()).toBe(0); // nothing kept: the release in `finally` ran every time
      expect(faulty.totalCount).toBe(0); // and each failed client was destroyed, not reused
    } finally {
      faulty.failBegin = false;
    }
    // Not poisoned: the same pool, healthy again, runs a transaction and a write.
    expect(await withUnscoped(database, (scope) => scope.users.findById(randomUUID()))).toBeNull();
    const created = project(
      await withOrganization(database, context, (scope) =>
        scope.projects.create({ name: `After the failures ${randomUUID().slice(0, 8)}` }, AUDIT),
      ),
    );
    expect(created.organizationId).toBe(organizationId);
    expect(inUse()).toBe(0);
  });

  it("the control for the claim: a pool that is NOT behind runInTransaction does leak (Drizzle's own transaction())", async () => {
    // The bug of issue #6241, shown on a second pool with Drizzle's own transaction(): this is what the
    // module avoids, and the test fails the day Drizzle fixes it (the signal to drop the workaround, note N64).
    const give = clones.reserve(2, "a control pool of 2");
    const pool = createFaultyPool({
      connectionString: clone.url.runtime,
      max: 2,
      connectionTimeoutMillis: 3000,
    });
    pool.failBegin = true;
    try {
      const failure = await refused(() => drizzle({ client: pool }).transaction(async () => 1));
      expect(failure.message).toMatch(/injected BEGIN failure/);
      expect(pool.checkedOut).toBe(1); // the client Drizzle took was never given back
    } finally {
      pool.failBegin = false;
      pool.releaseLeaked();
      await pool.end();
      give();
    }
  });
});
