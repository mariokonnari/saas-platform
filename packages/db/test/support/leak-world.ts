import type { Role } from "@saas/shared";
import pg from "pg";
import { verifyMembership, type Database, type VerifiedContext } from "../../src/index.js";
import { databaseFromPool } from "../../src/database.js";
import { createSender } from "../../src/jobs/sender.js";
import { createFaultyPool } from "./faulty-pool.js";
import type { CloneDatabase, trackClones } from "./harness.js";
import { seedLeakFixture, type LeakFixture } from "./leak-fixture.js";
import { leakDb, type LeakDb } from "./leak-db.js";

// What every file of the leak suite starts from: a clone of the template built by the real `ops migrate`, the
// fixture seeded as the migration role, a `Database` as the RUNTIME role, and a verified context for every role of
// both organizations, issued through the public `verifyMembership` like a request would.

export const ROLES = ["owner", "admin", "member", "viewer"] as const;
export type Clones = ReturnType<typeof trackClones>;

type ByRole = Record<Role, VerifiedContext>;

export interface LeakWorld {
  clone: CloneDatabase;
  /** The runtime role's database: what the application would hold. */
  database: Database;
  /** The raw reads and writes the suite needs, as the owner or the runtime role. Nothing else may use SQL. */
  db: LeakDb;
  fixture: LeakFixture;
  ctx: {
    a: ByRole;
    b: ByRole;
    /** The person who is in both organizations, as a member of A and as the owner of B. */
    bothInA: VerifiedContext;
    bothInB: VerifiedContext;
  };
  stop(): Promise<void>;
}

export async function startLeakWorld(
  clones: Clones,
  options: { max?: number; connectionTimeoutMs?: number } = {},
): Promise<LeakWorld> {
  const clone = await clones.create();
  const owner = await clone.connect("migration");
  const runtime = await clone.connect("runtime");
  const fixture = await seedLeakFixture(owner);
  // The pool is the one thing built here and not by the public `createDatabase`: the same pool, with a connection
  // timeout of 2 s by default (10 s in `createDatabase`), so that a mutation that leaks connections shows as a few
  // seconds of waiting per call and not minutes. A test that deliberately queues many calls behind few connections
  // passes a longer one. The tests themselves use only the public functions on the `Database` it gives.
  // The timeout also counts the time a call WAITS in the queue for a free connection, not only the time to connect.
  const max = options.max ?? 4;
  const give = clones.reserve(max + 1, `a database of ${max} connections and its job sender`);
  const database = databaseFromPool(
    new pg.Pool({
      connectionString: clone.url.runtime,
      max,
      connectionTimeoutMillis: options.connectionTimeoutMs ?? 2000,
    }),
    () => undefined, // a test clone: an idle-connection error is not what this test is about
    // A job sender, as createDatabase gives one: creating an invitation enqueues its email (orgs-and-invites stop 4a). It opens
    // its one connection only when something enqueues.
    createSender({ connectionString: clone.url.runtime, onError: () => undefined }),
  );
  const app = { database };

  const issue = async (userId: string, organizationId: string) => {
    const context = await verifyMembership(app.database, userId, organizationId);
    if (context === null) throw new Error("the fixture's member got no context");
    return context;
  };
  const byRole = async (side: LeakFixture["a"]): Promise<ByRole> => ({
    owner: await issue(side.members.owner.id, side.organization.id),
    admin: await issue(side.members.admin.id, side.organization.id),
    member: await issue(side.members.member.id, side.organization.id),
    viewer: await issue(side.members.viewer.id, side.organization.id),
  });

  return {
    clone,
    database: app.database,
    db: leakDb(owner, runtime),
    fixture,
    ctx: {
      a: await byRole(fixture.a),
      b: await byRole(fixture.b),
      bothInA: await issue(fixture.both.user.id, fixture.a.organization.id),
      bothInB: await issue(fixture.both.user.id, fixture.b.organization.id),
    },
    async stop() {
      // A mutation that leaks connections would make pool.end() wait for them for ever: bound it.
      await Promise.race([database.close(), new Promise((resolve) => setTimeout(resolve, 5000))]);
      give();
      await runtime.end();
      await owner.end();
    },
  };
}

/**
 * A second `Database` on the same clone whose pool counts the connections it hands out, to show that a refused
 * context never touches the pool. Built through the one seam `databaseFromPool`, which is not in the package entry.
 */
export function openCountingDatabase(clones: Clones, clone: CloneDatabase) {
  const give = clones.reserve(2, "a counting pool of 2");
  const pool = createFaultyPool({
    connectionString: clone.url.runtime,
    max: 2,
    connectionTimeoutMillis: 5000,
  });
  const database = databaseFromPool(pool, () => undefined); // a test clone: an idle error is not the subject here
  return {
    database,
    /** How many times a connection was taken from the pool. */
    connectionsTaken: () => pool.handedOut.length,
    async close() {
      pool.releaseLeaked();
      await database.close();
      give();
    },
  };
}
