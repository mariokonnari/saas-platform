import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { eraseAuditSubjects, type AuditErasureReport } from "../src/audit-erasure.js";
import { maintainAuditPartitions } from "../src/audit-maintenance.js";
import {
  verifyMembership,
  withOrganization,
  type Database,
  type VerifiedContext,
} from "../src/index.js";
import { refused } from "./support/failure.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { untilSomeoneWaits, waitingLocks } from "./support/locks.js";
import { runOps } from "./support/ops-cli.js";
import { addMember, newOrganization, newUser, openDatabase } from "./support/seed.js";
import { seedProject } from "./support/audit-targets.js";

// The audit erasure (audit foundation stop 7; ADR 0010 "Erasure path", rule 9 and the amendment of stop 7; register
// rows 1 and 30), as the REAL erasure role on clones of the template, every expectation read back by the owner on a
// separate connection (`probe`), each claim with a control. Every name and address is made at run time, so the scans
// look for values no source file holds (CLAUDE.md rule 15). Every lock or wait check reads only this database's locks
// (test/support/locks.ts, note N277).

const SLOW = { timeout: 120_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
const token = () => randomBytes(8).toString("hex");

interface Person {
  id: string;
  email: string;
  name: string;
}
interface World {
  clone: CloneDatabase;
  probe: pg.Client;
  database: Database;
  close(): Promise<void>;
}

async function openWorld(): Promise<World> {
  const clone = await clones.create();
  const probe = await clone.connect("migration");
  const opened = openDatabase(clones, clone, 4);
  return {
    clone,
    probe,
    database: opened.database,
    async close() {
      await opened.close();
      await probe.end();
    },
  };
}

const person = (world: World) => newUser(world.probe, `Person ${token()}`);
const contextOf = async (world: World, userId: string, organizationId: string) =>
  (await verifyMembership(world.database, userId, organizationId))!;
const recordProject = (world: World, context: VerifiedContext, count = 1) =>
  withOrganization(world.database, context, async (scope) => {
    for (let i = 0; i < count; i += 1) {
      await scope.audit.record(
        {
          action: "project.created",
          targetId: await seedProject(world.probe, context),
          metadata: {},
        },
        { correlationId: null },
      );
    }
  });
const addedBy = (world: World, context: VerifiedContext, target: string) =>
  withOrganization(world.database, context, (scope) =>
    scope.audit.record(
      { action: "membership.added", targetId: target, metadata: { role: "member" } },
      { correlationId: null },
    ),
  );

/** How many rows of EVERY table of schema `audit` (each partition, read as the owner) hold this text anywhere. */
async function foundInAudit(world: World, text: string): Promise<number> {
  const { rows: tables } = await world.probe.query<{ name: string }>(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'audit' AND c.relkind = 'r' ORDER BY 1`,
  );
  expect(tables.length).toBeGreaterThanOrEqual(4); // both DEFAULT partitions and at least one month each
  let total = 0;
  for (const { name } of tables) {
    const { rows } = await world.probe.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${name} t WHERE strpos(row_to_json(t)::text, $1) > 0`,
      [text],
    );
    total += rows[0]!.n;
  }
  return total;
}
const hashOf = async (world: World, query: string, values: unknown[] = []) =>
  (await world.probe.query<{ h: string | null; n: number }>(query, values)).rows[0]!;
const logsHash = (world: World) =>
  hashOf(
    world,
    `SELECT md5(string_agg(row_to_json(l)::text, '|' ORDER BY l.id)) AS h, count(*)::int AS n FROM audit.audit_logs l`,
  );
/** The subject rows of everyone but `userId`, hashed. */
const othersSubjectsHash = (world: World, userId: string) =>
  hashOf(
    world,
    `SELECT md5(string_agg(row_to_json(s)::text, '|' ORDER BY s.audit_log_id, s.subject_kind)) AS h, count(*)::int AS n
       FROM audit.audit_subjects s WHERE s.subject_user_id IS DISTINCT FROM $1::uuid`,
    [userId],
  );
const subjectRowsOf = async (world: World, userId: string) =>
  (
    await world.probe.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit.audit_subjects WHERE subject_user_id = $1",
      [userId],
    )
  ).rows[0]!.n;
const settled = (promise: Promise<unknown>, ms: number) =>
  Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
  ]);

afterAll(async () => {
  await clones.finish();
}, 120_000);

describe("erasure removes one person's snapshots, in every organization, and nothing else", () => {
  let world: World;
  let target: Person; // the person erased
  let other: Person; // a colleague who stays
  let admin: Person;
  const organizations: Record<"a" | "b" | "c", string> = { a: "", b: "", c: "" };
  let ctx: Record<string, VerifiedContext>;

  beforeAll(async () => {
    world = await openWorld();
    [target, other, admin] = [await person(world), await person(world), await person(world)];
    for (const key of ["a", "b", "c"] as const) {
      organizations[key] = (await newOrganization(world.probe)).id;
    }
    await addMember(world.probe, organizations.a, target.id, "member");
    await addMember(world.probe, organizations.b, target.id, "member");
    await addMember(world.probe, organizations.a, other.id, "member");
    await addMember(world.probe, organizations.c, other.id, "member");
    await addMember(world.probe, organizations.a, admin.id, "admin");
    ctx = {
      targetA: await contextOf(world, target.id, organizations.a),
      targetB: await contextOf(world, target.id, organizations.b),
      otherA: await contextOf(world, other.id, organizations.a),
      otherC: await contextOf(world, other.id, organizations.c),
      adminA: await contextOf(world, admin.id, organizations.a),
    };
    // The target: 2 events as actor in A and the target of one, 1 event as actor in B (3 + 1 subject rows).
    await recordProject(world, ctx.targetA!, 2);
    await addedBy(world, ctx.adminA!, target.id);
    await recordProject(world, ctx.targetB!);
    // The others: events in A and in C, including one about the other person.
    await recordProject(world, ctx.otherA!);
    await addedBy(world, ctx.adminA!, other.id);
    await recordProject(world, ctx.otherC!);
  }, SLOW.timeout);
  afterAll(async () => {
    await world?.close();
  }, 120_000);

  it(
    "before: the person's address and name are found in the audit tables; after: nowhere, while every audit_logs row is unchanged (same hash, same count, the user id still there), the others' rows are unchanged, and the account stays",
    SLOW,
    async () => {
      expect(await foundInAudit(world, target.email)).toBe(4);
      expect(await foundInAudit(world, target.name)).toBe(4);
      const logsBefore = await logsHash(world);
      const othersBefore = await othersSubjectsHash(world, target.id);
      const idInLogs = async () =>
        (
          await world.probe.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM audit.audit_logs WHERE actor_user_id = $1 OR target_id = $1",
            [target.id],
          )
        ).rows[0]!.n;
      expect(await idInLogs()).toBe(4);

      const statements: string[] = [];
      const report = await eraseAuditSubjects({
        connectionString: world.clone.url.erasure,
        userId: target.id,
        onStatement: (text) => statements.push(text),
      });
      // Per organization, in the lookup's order (by organization id): A holds 3 of the person's rows, B holds 1.
      const order = [organizations.a, organizations.b].sort();
      expect(report).toEqual<AuditErasureReport>({
        organizations: 2,
        deletedPerOrganization: order.map((id) => (id === organizations.a ? 3 : 1)),
        deletedRows: 4,
      });

      expect(await foundInAudit(world, target.email)).toBe(0);
      expect(await foundInAudit(world, target.name)).toBe(0);
      expect(await logsHash(world)).toEqual(logsBefore);
      expect(await idInLogs()).toBe(4); // pseudonymous: the id stays with every event
      expect(await othersSubjectsHash(world, target.id)).toEqual(othersBefore);
      // CONTROL: the scan still finds the colleague, so a blind scan cannot pass.
      expect(await foundInAudit(world, other.email)).toBeGreaterThan(0);
      // The account itself is not touched (account deletion is out of scope).
      const account = await world.probe.query("SELECT 1 FROM users WHERE id = $1 AND email = $2", [
        target.id,
        target.email,
      ]);
      expect(account.rowCount).toBe(1);

      // The statements: a READ ONLY lookup, then one DELETE per organization naming the organization AND the person.
      const deletes = statements.filter((s) => /^\s*DELETE/i.test(s));
      expect(deletes).toHaveLength(2);
      for (const text of deletes) {
        expect(text).toMatch(/WHERE organization_id = \$1::uuid AND subject_user_id = \$2::uuid$/);
      }
      expect(statements.indexOf("BEGIN READ ONLY")).toBeGreaterThan(-1);
      expect(statements.indexOf("BEGIN READ ONLY")).toBeLessThan(
        statements.findIndex((s) => /SELECT DISTINCT organization_id/.test(s)),
      );
      expect(statements.some((s) => /audit_logs/.test(s))).toBe(false);
    },
  );

  it(
    "the reader shows 'expired' where the erased person was (ADR 0010 rule 10; the amendment of stop 7: not 'erased'), and the colleague's details are still there",
    SLOW,
    async () => {
      const { events } = await withOrganization(world.database, ctx.adminA!, (scope) =>
        scope.audit.list(),
      );
      const ofTarget = events.filter((e) => e.actor.userId === target.id);
      expect(ofTarget).toHaveLength(2);
      for (const event of ofTarget) expect(event.actor.details).toBe("expired");
      const aboutTarget = events.find((e) => e.target.id === target.id)!;
      expect(aboutTarget.target.details).toBe("expired");
      expect(aboutTarget.actor.details).toEqual({ email: admin.email, displayName: admin.name });
      const aboutOther = events.find((e) => e.target.id === other.id)!;
      expect(aboutOther.target.details).toEqual({ email: other.email, displayName: other.name });
    },
  );

  it(
    "a second run finds nothing and reports zero (idempotent); a later event of the person records a NEW snapshot, which a third run removes",
    SLOW,
    async () => {
      const again = await eraseAuditSubjects({
        connectionString: world.clone.url.erasure,
        userId: target.id,
      });
      expect(again).toEqual({ organizations: 0, deletedPerOrganization: [], deletedRows: 0 });
      await recordProject(world, ctx.targetB!);
      expect(await foundInAudit(world, target.email)).toBe(1);
      expect(
        await eraseAuditSubjects({ connectionString: world.clone.url.erasure, userId: target.id }),
      ).toEqual({ organizations: 1, deletedPerOrganization: [1], deletedRows: 1 });
      expect(await foundInAudit(world, target.email)).toBe(0);
    },
  );

  it(
    "the module refuses a connection that is not the erasure role, and an id that is not a uuid, before changing anything",
    SLOW,
    async () => {
      const before = await subjectRowsOf(world, other.id);
      for (const url of [world.clone.url.migration, world.clone.url.runtime]) {
        await expect(
          eraseAuditSubjects({ connectionString: url, userId: other.id }),
        ).rejects.toThrow(/must use the user saas_erasure/);
      }
      await expect(
        eraseAuditSubjects({ connectionString: world.clone.url.erasure, userId: "not-a-uuid" }),
      ).rejects.toThrow(/not a uuid/);
      expect(await subjectRowsOf(world, other.id)).toBe(before);
    },
  );
});

describe("the erasure role reaches audit_subjects and nothing else; nobody else may delete a subject", () => {
  let world: World;
  let erasure: pg.Client;
  beforeAll(async () => {
    world = await openWorld();
    erasure = await world.clone.connect("erasure");
  }, SLOW.timeout);
  afterAll(async () => {
    await erasure?.end();
    await world?.close();
  }, 120_000);

  it(
    "every other table of the database, audit_logs, users and pg-boss's included, is refused to the erasure role with 42501; so are INSERT and UPDATE on audit_subjects; CONTROL: SELECT on audit_subjects works",
    SLOW,
    async () => {
      const { rows: tables } = await world.probe.query<{ name: string }>(
        `SELECT format('%I.%I', n.nspname, c.relname) AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
            AND n.nspname NOT LIKE 'pg_toast%' AND format('%I.%I', n.nspname, c.relname) <> 'audit.audit_subjects'
          ORDER BY 1`,
      );
      const names = tables.map((t) => t.name);
      for (const expected of [
        "audit.audit_logs",
        "public.users",
        "public.memberships",
        "pgboss.job",
      ]) {
        expect(names).toContain(expected);
      }
      const outcomes: Record<string, string> = {};
      for (const name of names) {
        try {
          await erasure.query(`SELECT 1 FROM ${name} LIMIT 1`);
          outcomes[name] = "ok";
        } catch (error) {
          outcomes[name] = (error as { code?: string }).code ?? "error";
        }
      }
      expect(outcomes).toEqual(Object.fromEntries(names.map((name) => [name, "42501"])));
      for (const statement of [
        "DELETE FROM audit.audit_logs",
        "INSERT INTO audit.audit_subjects (audit_log_id, occurred_at, organization_id, subject_kind, email) VALUES (gen_random_uuid(), now(), gen_random_uuid(), 'actor', 'a@b.test')",
        "UPDATE audit.audit_subjects SET email = email",
      ]) {
        expect((await refused(() => erasure.query(statement))).code, statement).toBe("42501");
      }
      await erasure.query("SELECT count(*) FROM audit.audit_subjects");
    },
  );

  it(
    "the runtime role and the owner cannot delete a subject even with DELETE granted: the trigger refuses (42501, append-only); CONTROL: the grant is real, and the erasure role's delete goes through",
    SLOW,
    async () => {
      const someone = await person(world);
      const organization = (await newOrganization(world.probe)).id;
      await addMember(world.probe, organization, someone.id, "member");
      await recordProject(world, await contextOf(world, someone.id, organization));
      await world.probe.query("GRANT DELETE ON audit.audit_subjects TO saas_runtime");
      const runtime = await world.clone.connect("runtime");
      try {
        const granted = await world.probe.query<{ ok: boolean }>(
          "SELECT has_table_privilege('saas_runtime', 'audit.audit_subjects', 'DELETE') AS ok",
        );
        expect(granted.rows[0]!.ok).toBe(true);
        const statement = "DELETE FROM audit.audit_subjects WHERE subject_user_id = $1";
        for (const client of [runtime, world.probe]) {
          const failure = await refused(() => client.query(statement, [someone.id]));
          expect(failure.code).toBe("42501");
          expect(failure.message).toMatch(
            /audit rows are append-only: DELETE on audit\.audit_subjects/,
          );
        }
        expect(await subjectRowsOf(world, someone.id)).toBe(1);
        expect((await erasure.query(statement, [someone.id])).rowCount).toBe(1);
      } finally {
        await world.probe.query("REVOKE DELETE ON audit.audit_subjects FROM saas_runtime");
        await runtime.end();
      }
    },
  );
});

describe("the real command, ops erasure, as a child process with only the erasure URL", () => {
  let world: World;
  beforeAll(async () => {
    world = await openWorld();
  }, SLOW.timeout);
  afterAll(async () => {
    await world?.close();
  }, 120_000);

  it(
    "exit 0 with counts only: none of the people's addresses, names or ids is in its output; a second run reports 0; a URL of another role exits 78 and changes nothing",
    SLOW,
    async () => {
      const someone = await person(world);
      const colleague = await person(world);
      const organization = (await newOrganization(world.probe)).id;
      await addMember(world.probe, organization, someone.id, "member");
      await addMember(world.probe, organization, colleague.id, "admin");
      await recordProject(world, await contextOf(world, someone.id, organization), 2);
      await addedBy(world, await contextOf(world, colleague.id, organization), someone.id);

      const wrong = await runOps(["erasure", "--user", someone.id], {
        ERASURE_DATABASE_URL: world.clone.url.migration,
      });
      expect(wrong.code).toBe(78);
      expect(await subjectRowsOf(world, someone.id)).toBe(3);

      const first = await runOps(["erasure", "--user", someone.id], {
        ERASURE_DATABASE_URL: world.clone.url.erasure,
      });
      expect(first.stderr).toBe("");
      expect(first.code).toBe(0);
      expect(first.stdout).toContain(
        "ops erasure: deleted 3 audit_subjects row(s) of this person in 1 organization(s) (3).",
      );
      const second = await runOps(["erasure", "--user", someone.id], {
        ERASURE_DATABASE_URL: world.clone.url.erasure,
      });
      expect(second.code).toBe(0);
      expect(second.stdout).toContain(
        "deleted 0 audit_subjects row(s) of this person in 0 organization(s).",
      );
      for (const output of [wrong, first, second]) {
        const text = output.stdout + output.stderr;
        for (const value of [
          someone.email,
          someone.name,
          someone.id,
          colleague.email,
          colleague.name,
          organization,
        ]) {
          expect(text).not.toContain(value);
        }
      }
      expect(await subjectRowsOf(world, someone.id)).toBe(0);
      expect(await subjectRowsOf(world, colleague.id)).toBe(1); // the colleague's actor snapshot stays
    },
  );
});

describe("races: erasure with a writer, and with the maintenance command, never deadlocks (40P01)", () => {
  let world: World;
  let at: (months: number) => Date;
  let organization: string;
  beforeAll(async () => {
    world = await openWorld();
    organization = (await newOrganization(world.probe)).id;
    const { rows } = await world.probe.query<{ m: string }>(
      `SELECT min(substring(relname FROM '\\d{6}$')) AS m FROM pg_class
        WHERE relnamespace = 'audit'::regnamespace AND relname ~ '^audit_logs_\\d{6}$'`,
    );
    const first = Number(rows[0]!.m.slice(0, 4)) * 12 + Number(rows[0]!.m.slice(4)) - 1;
    at = (months) =>
      new Date(Date.UTC(Math.floor((first + months) / 12), (first + months) % 12, 15, 12));
  }, SLOW.timeout);
  afterAll(async () => {
    await world?.close();
  }, 120_000);

  const member = async () => {
    const someone = await person(world);
    await addMember(world.probe, organization, someone.id, "member");
    const context = await contextOf(world, someone.id, organization);
    await recordProject(world, context, 2);
    return { someone, context };
  };
  /** A writer recording an event for the person, its transaction held open until `release`. */
  const openWriter = async (context: VerifiedContext) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let wrote!: () => void;
    const written = new Promise<void>((resolve) => (wrote = resolve));
    const target = await seedProject(world.probe, context);
    const done = withOrganization(world.database, context, async (scope) => {
      await scope.audit.record(
        { action: "project.created", targetId: target, metadata: {} },
        { correlationId: null },
      );
      wrote();
      await gate;
    });
    await written;
    return { release, done };
  };
  /** The erasure's own statement, held open in a transaction of the erasure role until `commit`. */
  const openErasure = async (userId: string) => {
    const client = await world.clone.connect("erasure");
    await client.query("BEGIN");
    const deleted = await client.query(
      "DELETE FROM audit.audit_subjects WHERE organization_id = $1::uuid AND subject_user_id = $2::uuid",
      [organization, userId],
    );
    return {
      deleted: deleted.rowCount,
      async commit() {
        await client.query("COMMIT");
        await client.end();
      },
      async abandon() {
        await client.query("ROLLBACK").catch(() => undefined);
        await client.end().catch(() => undefined);
      },
    };
  };

  it(
    "a writer holding a new event of the person: the real erasure neither waits nor deletes the uncommitted row; the new snapshot stays after the commit (a later event, a new snapshot)",
    SLOW,
    async () => {
      const { someone, context } = await member();
      const writer = await openWriter(context);
      try {
        const erasing = eraseAuditSubjects({
          connectionString: world.clone.url.erasure,
          userId: someone.id,
          lockTimeoutMs: 20_000,
        });
        expect(await settled(erasing, 10_000)).toBe(true);
        expect(await erasing).toEqual({
          organizations: 1,
          deletedPerOrganization: [2],
          deletedRows: 2,
        });
        expect(await waitingLocks(world.probe)).toBe(0);
      } finally {
        writer.release();
        await writer.done;
      }
      expect(await subjectRowsOf(world, someone.id)).toBe(1);
    },
  );

  it(
    "an erasure holding its DELETE open: a writer recording a new event of the person does not wait for it, and both commit",
    SLOW,
    async () => {
      const { someone, context } = await member();
      const erasure = await openErasure(someone.id);
      try {
        expect(erasure.deleted).toBe(2);
        const writing = recordProject(world, context);
        expect(await settled(writing, 10_000)).toBe(true);
        await writing;
        await erasure.commit();
      } finally {
        await erasure.abandon();
      }
      expect(await subjectRowsOf(world, someone.id)).toBe(1);
    },
  );

  it(
    "an erasure holding its DELETE open: a maintenance run with months to create waits for it (it asks audit_subjects, holding audit_logs), then completes; no 40P01",
    SLOW,
    async () => {
      const { someone } = await member();
      const erasure = await openErasure(someone.id);
      try {
        const run = maintainAuditPartitions({
          connectionString: world.clone.url.migration,
          now: at(9),
          lockTimeoutMs: 20_000,
        });
        await untilSomeoneWaits(world.probe);
        expect(await settled(run, 500)).toBe(false);
        await erasure.commit();
        const report = await run;
        expect(report.failures).toEqual([]);
        expect(report.createdMonths.length).toBeGreaterThan(0);
      } finally {
        await erasure.abandon();
      }
      expect(await subjectRowsOf(world, someone.id)).toBe(0);
    },
  );

  it(
    "the maintenance order held (audit_logs, then audit_subjects, ACCESS EXCLUSIVE): the real erasure waits for audit_subjects, never asks for audit_logs, and completes after the commit; no 40P01",
    SLOW,
    async () => {
      const { someone } = await member();
      const maintenance = await world.clone.connect("migration");
      try {
        await maintenance.query("BEGIN");
        await maintenance.query(
          "LOCK TABLE audit.audit_logs, audit.audit_subjects IN ACCESS EXCLUSIVE MODE",
        );
        const erasing = eraseAuditSubjects({
          connectionString: world.clone.url.erasure,
          userId: someone.id,
          lockTimeoutMs: 20_000,
        });
        await untilSomeoneWaits(world.probe);
        expect(await settled(erasing, 500)).toBe(false);
        await maintenance.query("COMMIT");
        expect(await erasing).toEqual({
          organizations: 1,
          deletedPerOrganization: [2],
          deletedRows: 2,
        });
      } finally {
        await maintenance.query("ROLLBACK").catch(() => undefined);
        await maintenance.end();
      }
    },
  );
});
