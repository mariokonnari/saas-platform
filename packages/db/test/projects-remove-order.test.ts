import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  verifyMembership,
  withOrganization,
  type Database,
  type VerifiedContext,
} from "../src/index.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { untilSomeoneWaits, waitingLocks } from "./support/locks.js";
import { addMember, newOrganization, newUser, openDatabase } from "./support/seed.js";
import { seedProject } from "./support/audit-targets.js";

// projects.remove after ADR 0014 D7 (orgs-and-invites stop 2): the writer checks that the target is a project of the
// organization, so remove LOCKS the row, RECORDS, then DELETES. Two claims, each with a forced interleaving or a control:
//   1. the order: the event names the project and the project is gone, in one transaction;
//   2. two removes of one project at once: the second waits on the row lock, then finds nothing and returns false. Exactly
//      one `project.deleted` event, no error, no deadlock (40P01). The interleaving is forced: the owner holds the row lock
//      while both removes start, and both are seen waiting before it is released.

const SLOW = { timeout: 120_000 };
const clones = trackClones(inject("saasTemplate"));
let clone: CloneDatabase;
let probe: pg.Client;
let database: Database;
let closeDatabase: () => Promise<void>;
let context: VerifiedContext;

beforeAll(async () => {
  clone = await clones.create();
  probe = await clone.connect("migration");
  const actor = await newUser(probe, `Actor ${randomBytes(6).toString("hex")}`);
  const organization = (await newOrganization(probe)).id;
  await addMember(probe, organization, actor.id, "admin");
  const opened = openDatabase(clones, clone);
  database = opened.database;
  closeDatabase = opened.close;
  context = (await verifyMembership(database, actor.id, organization))!;
}, SLOW.timeout);
afterAll(async () => {
  await closeDatabase?.();
  await probe?.end();
  await clones.finish();
}, SLOW.timeout);

const deletedEvents = async (projectId: string) =>
  (
    await probe.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit.audit_logs WHERE action = 'project.deleted' AND target_id = $1",
      [projectId],
    )
  ).rows[0]!.n;
const projectExists = async (projectId: string) =>
  (await probe.query("SELECT 1 FROM projects WHERE id = $1", [projectId])).rowCount === 1;

describe("projects.remove records before it deletes (ADR 0014 D7)", SLOW, () => {
  it("removes the project and records one project.deleted event about it", async () => {
    const id = await seedProject(probe, context);
    const removed = await withOrganization(database, context, (scope) =>
      scope.projects.remove(id, { correlationId: randomUUID() }),
    );
    expect(removed).toBe(true);
    expect(await projectExists(id)).toBe(false);
    expect(await deletedEvents(id)).toBe(1);
  });

  it("control: a project that is not there returns false and records nothing", async () => {
    const missing = randomUUID();
    const removed = await withOrganization(database, context, (scope) =>
      scope.projects.remove(missing, { correlationId: null }),
    );
    expect(removed).toBe(false);
    expect(await deletedEvents(missing)).toBe(0);
  });

  it("two removes at once, forced to interleave on the row lock: one true, one false, one event, no error", async () => {
    const id = await seedProject(probe, context);
    // The owner holds the row lock, so both removes stop at their SELECT ... FOR UPDATE.
    const holder = await clone.connect("migration");
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [id]);
      const first = withOrganization(database, context, (scope) =>
        scope.projects.remove(id, { correlationId: null }),
      );
      await untilSomeoneWaits(probe);
      const second = withOrganization(database, context, (scope) =>
        scope.projects.remove(id, { correlationId: null }),
      );
      // Both are waiting on the lock before it is released.
      for (let i = 0; i < 400 && (await waitingLocks(probe)) < 2; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(await waitingLocks(probe)).toBeGreaterThanOrEqual(2);
      await holder.query("COMMIT");
      const results = await Promise.allSettled([first, second]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      const values = results.map((r) => (r as PromiseFulfilledResult<boolean>).value).sort();
      expect(values).toEqual([false, true]);
    } finally {
      await holder.end();
    }
    expect(await projectExists(id)).toBe(false);
    expect(await deletedEvents(id)).toBe(1);
  });
});
