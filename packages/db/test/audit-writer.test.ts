import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { maintainAuditPartitions } from "../src/audit-maintenance.js";
import {
  verifyMembership,
  withOrganization,
  type Database,
  type VerifiedContext,
} from "../src/index.js";
import { projectsRepository } from "../src/repositories/projects.js";
import { refused } from "./support/failure.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { relationLocks, untilSomeoneWaits } from "./support/locks.js";
import { packageRoot } from "./support/kit.js";
import { project as projectOf } from "./support/projects.js";
import { addMember, newOrganization, newUser, openDatabase } from "./support/seed.js";
import { seedProject } from "./support/audit-targets.js";

// The audit writer (audit foundation stop 4; ADR 0010 rules 3 to 8 and 13 to 16; ADR 0002 rule 8; decisions D4 and
// D5), through the real data layer as the RUNTIME role, on a clone of the template. Each check reads the tables through
// a separate connection as the owner (`probe`), never through the transaction under test, and each has a control.
// Every value that must never be stored in an event row is made at run time (CLAUDE.md rule 15).

const SLOW = { timeout: 120_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
const token = () => randomBytes(9).toString("hex");

let clone: CloneDatabase;
let probe: pg.Client;
let database: Database;
let closeDatabase: () => Promise<void>;
let pool: pg.Pool;
let db: NodePgDatabase;
let actor: { id: string; email: string; name: string };
let colleague: { id: string; email: string; name: string };
let orgA: string;
let orgB: string;
let ctxA: VerifiedContext;
let ctxB: VerifiedContext;
/** The template's first month partition ("2026-11"): the month the maintenance clock is set from. */
let firstMonth: string;

beforeAll(async () => {
  clone = await clones.create();
  probe = await clone.connect("migration");
  actor = await newUser(probe, `Actor ${token()}`);
  colleague = await newUser(probe, `Colleague ${token()}`);
  orgA = (await newOrganization(probe)).id;
  orgB = (await newOrganization(probe)).id;
  await addMember(probe, orgA, actor.id, "admin");
  await addMember(probe, orgA, colleague.id, "member");
  await addMember(probe, orgB, actor.id, "owner");
  const opened = openDatabase(clones, clone);
  database = opened.database;
  closeDatabase = opened.close;
  ctxA = (await verifyMembership(database, actor.id, orgA))!;
  ctxB = (await verifyMembership(database, actor.id, orgB))!;
  pool = clones.pool(clone, "runtime", 3);
  db = drizzle({ client: pool });
  const { rows } = await probe.query<{ m: string }>(
    `SELECT min(substring(relname FROM '\\d{6}$')) AS m FROM pg_class
      WHERE relnamespace = 'audit'::regnamespace AND relname ~ '^audit_logs_\\d{6}$'`,
  );
  firstMonth = `${rows[0]!.m.slice(0, 4)}-${rows[0]!.m.slice(4)}`;
}, SLOW.timeout);

afterAll(async () => {
  await closeDatabase?.();
  await pool?.end();
  await probe?.end();
  await clones.finish();
}, 120_000);

/** The events with this correlation id, with their subjects, read by the owner. Times are compared in SQL, as text. */
async function eventsOf(correlationId: string) {
  const { rows } = await probe.query<{
    id: string;
    organization_id: string;
    action: string;
    actor_type: string;
    actor_user_id: string;
    actor_role: string;
    target_type: string;
    target_id: string | null;
    metadata: Record<string, unknown>;
    occurred_now: boolean;
    subjects: Array<{
      kind: string;
      user_id: string;
      email: string;
      name: string;
      same_time: boolean;
    }>;
  }>(
    `SELECT l.id, l.organization_id, l.action, l.actor_type, l.actor_user_id, l.actor_role, l.target_type, l.target_id,
            l.metadata, l.occurred_at > now() - interval '1 hour' AS occurred_now,
            coalesce((SELECT json_agg(json_build_object('kind', s.subject_kind, 'user_id', s.subject_user_id,
                                       'email', s.email, 'name', s.display_name,
                                       'same_time', s.occurred_at = l.occurred_at) ORDER BY s.subject_kind)
                        FROM audit.audit_subjects s WHERE s.audit_log_id = l.id), '[]') AS subjects
       FROM audit.audit_logs l WHERE l.correlation_id = $1 ORDER BY l.occurred_at`,
    [correlationId],
  );
  return rows;
}
const projectNamed = async (name: string) =>
  (await probe.query("SELECT 1 FROM projects WHERE name = $1", [name])).rowCount;

describe("one write, one event: a commit leaves exactly the event and its subjects", () => {
  it(
    "projects.create records project.created: the context's organization, actor and role, the database's time, ids only, one actor subject read from users",
    SLOW,
    async () => {
      const correlationId = randomUUID();
      const name = `Project ${token()}`;
      const project = projectOf(
        await withOrganization(database, ctxA, (scope) =>
          scope.projects.create({ name }, { correlationId }),
        ),
      );
      const events = await eventsOf(correlationId);
      expect(events).toEqual([
        {
          id: expect.any(String),
          organization_id: orgA,
          action: "project.created",
          actor_type: "user",
          actor_user_id: actor.id,
          actor_role: "admin",
          target_type: "project",
          target_id: project.id,
          metadata: {},
          occurred_now: true,
          subjects: [
            {
              kind: "actor",
              user_id: actor.id,
              email: actor.email,
              name: actor.name,
              same_time: true,
            },
          ],
        },
      ]);
    },
  );

  it(
    "rename and remove record theirs; a rename or remove of another organization's project changes nothing and records nothing",
    SLOW,
    async () => {
      const correlationId = randomUUID();
      const mine = projectOf(
        await withOrganization(database, ctxA, (scope) =>
          scope.projects.create({ name: `Mine ${token()}` }, { correlationId }),
        ),
      );
      const theirs = projectOf(
        await withOrganization(database, ctxB, (scope) =>
          scope.projects.create({ name: `Theirs ${token()}` }, { correlationId: null }),
        ),
      );
      await withOrganization(database, ctxA, async (scope) => {
        expect(
          await scope.projects.rename(mine.id, `Renamed ${token()}`, { correlationId }),
        ).toMatchObject({ ok: true });
        expect(await scope.projects.rename(theirs.id, "Hijacked", { correlationId })).toEqual({
          ok: false,
          reason: "not_found",
        });
        expect(await scope.projects.remove(theirs.id, { correlationId })).toBe(false);
        expect(await scope.projects.remove(mine.id, { correlationId })).toBe(true);
      });
      const events = await eventsOf(correlationId);
      expect(events.map((e) => [e.action, e.target_id, e.organization_id])).toEqual([
        ["project.created", mine.id, orgA],
        ["project.renamed", mine.id, orgA],
        ["project.deleted", mine.id, orgA],
      ]);
    },
  );

  it(
    "record of a user event snapshots the actor AND the target from users (D5): membership.added with a role",
    SLOW,
    async () => {
      const correlationId = randomUUID();
      await withOrganization(database, ctxA, (scope) =>
        scope.audit.record(
          { action: "membership.added", targetId: colleague.id, metadata: { role: "member" } },
          { correlationId },
        ),
      );
      const [event] = await eventsOf(correlationId);
      expect(event).toMatchObject({
        target_type: "user",
        target_id: colleague.id,
        metadata: { role: "member" },
      });
      expect(event!.subjects).toEqual([
        { kind: "actor", user_id: actor.id, email: actor.email, name: actor.name, same_time: true },
        {
          kind: "target",
          user_id: colleague.id,
          email: colleague.email,
          name: colleague.name,
          same_time: true,
        },
      ]);
    },
  );

  it(
    "an organization event is about the context's organization and takes no target id from the input",
    SLOW,
    async () => {
      const correlationId = randomUUID();
      await withOrganization(database, ctxA, (scope) =>
        scope.audit.record(
          {
            action: "organization.settings_changed",
            targetId: null,
            metadata: { changed: ["name"] },
          },
          { correlationId },
        ),
      );
      expect((await eventsOf(correlationId))[0]).toMatchObject({
        target_type: "organization",
        target_id: orgA,
      });
      const failure = await refused(() =>
        withOrganization(database, ctxA, (scope) =>
          scope.audit.record(
            {
              action: "organization.settings_changed",
              targetId: orgB,
              metadata: { changed: ["name"] },
            },
            { correlationId },
          ),
        ),
      );
      expect(failure.code).toBe("INVALID_INPUT");
    },
  );
});

describe("rollback: the change and its event commit together or not at all (ADR 0010 rule 3, ADR 0002 rule 8)", () => {
  /** A forced audit failure: a CHECK, added on this clone by the owner, refuses events of one correlation id. */
  const forcedFailure = randomUUID();
  beforeAll(async () => {
    await probe.query(
      `ALTER TABLE audit.audit_logs ADD CONSTRAINT forced_audit_failure CHECK (correlation_id IS DISTINCT FROM '${forcedFailure}')`,
    );
  });

  it.each(["throws", "tx.rollback()", "a forced audit failure"] as const)(
    "a transaction that ends by %s leaves neither the project nor its event",
    SLOW,
    async (ending) => {
      const correlationId = ending === "a forced audit failure" ? forcedFailure : randomUUID();
      const name = `Rolled back ${token()}`;
      await db
        .transaction(async (tx) => {
          await projectsRepository(tx, ctxA).create({ name }, { correlationId });
          if (ending === "throws") throw new Error("the business code fails after the event");
          if (ending === "tx.rollback()") tx.rollback();
        })
        .catch(() => undefined);
      expect(await projectNamed(name)).toBe(0);
      expect(await eventsOf(correlationId)).toEqual([]);
    },
  );

  it(
    "CONTROL: the same check sees a write made on a SEPARATE connection while the rolled-back one ran",
    SLOW,
    async () => {
      const correlationId = randomUUID();
      const kept = `Kept ${token()}`;
      const lost = `Lost ${token()}`;
      await db
        .transaction(async (tx) => {
          await projectsRepository(tx, ctxA).create({ name: lost }, { correlationId });
          await withOrganization(database, ctxA, (scope) =>
            scope.projects.create({ name: kept }, { correlationId }),
          );
          throw new Error("only the first transaction fails");
        })
        .catch(() => undefined);
      expect(await projectNamed(lost)).toBe(0);
      expect(await projectNamed(kept)).toBe(1);
      expect((await eventsOf(correlationId)).map((e) => e.action)).toEqual(["project.created"]);
    },
  );

  it(
    "a forced audit failure fails the business change through the public API: a DataError with the SQLSTATE only, no project",
    SLOW,
    async () => {
      const name = `Never ${token()}`;
      const failure = await refused(() =>
        withOrganization(database, ctxA, (scope) =>
          scope.projects.create({ name }, { correlationId: forcedFailure }),
        ),
      );
      expect(failure).toEqual({ code: "23514", message: "audit.record failed (23514)" });
      expect(await projectNamed(name)).toBe(0);
    },
  );
});

describe("no input can choose the organization, the actor, the role or the time", () => {
  const record = (input: unknown, request: unknown = { correlationId: null }) =>
    refused(() =>
      withOrganization(database, ctxA, (scope) =>
        scope.audit.record(
          input as Parameters<typeof scope.audit.record>[0],
          request as { correlationId: null },
        ),
      ),
    );
  const valid = () => ({ action: "project.created", targetId: randomUUID(), metadata: {} });

  it(
    "each extra key, a bad request, an unknown or system-only action, free text, a secret key and a malformed id are refused before any statement",
    SLOW,
    async () => {
      const before = (
        await probe.query<{ n: number }>("SELECT count(*)::int AS n FROM audit.audit_logs")
      ).rows[0]!.n;
      const secret = token();
      const cases: Array<[string, unknown, unknown?]> = [
        ["organizationId", { ...valid(), organizationId: orgB }],
        ["actorUserId", { ...valid(), actorUserId: colleague.id }],
        ["actorRole", { ...valid(), actorRole: "owner" }],
        ["occurredAt", { ...valid(), occurredAt: "2020-01-01T00:00:00Z" }],
        ["id", { ...valid(), id: randomUUID() }],
        [
          "a request with more than a correlation id",
          valid(),
          { correlationId: null, organizationId: orgB },
        ],
        ["a correlation id that is not a uuid", valid(), { correlationId: "free text" }],
        ["an unknown action", { ...valid(), action: "project.stolen" }],
        ["a system-only action", { action: "plan.changed", targetId: null, metadata: {} }],
        ["a secret in the metadata", { ...valid(), metadata: { token: secret } }],
        [
          "free text where a role goes",
          { action: "membership.added", targetId: colleague.id, metadata: { role: secret } },
        ],
        ["a target that is not a uuid", { ...valid(), targetId: "not-a-uuid" }],
      ];
      for (const [label, input, request] of cases) {
        const failure = await record(input, request);
        expect(failure, label).toEqual({
          code: "INVALID_INPUT",
          message: "audit.record failed (INVALID_INPUT)",
        });
      }
      const after = (
        await probe.query<{ n: number }>("SELECT count(*)::int AS n FROM audit.audit_logs")
      ).rows[0]!.n;
      expect(after).toBe(before);
      // CONTROL: the valid input goes through, as the context's member of the context's organization.
      const correlationId = randomUUID();
      await withOrganization(database, ctxA, async (scope) =>
        scope.audit.record(
          { action: "project.created", targetId: await seedProject(probe, ctxA), metadata: {} },
          { correlationId },
        ),
      );
      expect((await eventsOf(correlationId))[0]).toMatchObject({
        organization_id: orgA,
        actor_user_id: actor.id,
        actor_role: "admin",
      });
    },
  );

  it(
    "the same input in B's context writes B's event: the organization and the role come from the context alone",
    SLOW,
    async () => {
      const correlationId = randomUUID();
      await withOrganization(database, ctxB, async (scope) =>
        scope.audit.record(
          { action: "project.created", targetId: await seedProject(probe, ctxB), metadata: {} },
          { correlationId },
        ),
      );
      expect((await eventsOf(correlationId))[0]).toMatchObject({
        organization_id: orgB,
        actor_role: "owner",
      });
    },
  );

  it(
    "the metadata size CHECK refuses an object over 2048 bytes written by the runtime role (23514); CONTROL: 2000 bytes pass",
    SLOW,
    async () => {
      const runtime = await clone.connect("runtime");
      try {
        const insert = (metadata: object) =>
          runtime.query(
            `INSERT INTO audit.audit_logs (organization_id, action, actor_type, actor_user_id, actor_role, target_type, metadata)
           VALUES ($1, 'project.created', 'user', $2, 'admin', 'project', $3::jsonb)`,
            [orgA, actor.id, JSON.stringify(metadata)],
          );
        const failure = await refused(() => insert({ padding: "x".repeat(2100) }));
        expect(failure.code).toBe("23514");
        await runtime.query("BEGIN");
        await insert({ padding: "x".repeat(1980) });
        await runtime.query("ROLLBACK");
      } finally {
        await runtime.end();
      }
    },
  );
});

describe("the writer and the maintenance command never deadlock, in either order (the lock order of ADR 0010's amendment of stop 3)", () => {
  // pg_locks, not pg_stat_activity's wait columns: a non-superuser cannot see another role's wait columns (the writer is
  // the runtime role, the probe the migration role), while an ungranted lock is visible to everyone. Only THIS
  // database's sessions are counted: pg_locks is server-wide and the clones share oids (note N277).
  const waitingOnALock = () => untilSomeoneWaits(probe);

  it(
    "maintenance first: it holds audit_logs, the writer waits holding nothing on audit_subjects, maintenance then takes audit_subjects, and both finish",
    SLOW,
    async () => {
      const maintenance = await clone.connect("migration");
      const correlationId = randomUUID();
      try {
        await maintenance.query("BEGIN");
        await maintenance.query("SET LOCAL lock_timeout = '10s'");
        await maintenance.query("LOCK TABLE audit.audit_logs IN ACCESS EXCLUSIVE MODE");
        const write = withOrganization(database, ctxA, (scope) =>
          scope.projects.create({ name: `Racing ${token()}` }, { correlationId }),
        );
        await waitingOnALock();
        // The step that would deadlock if the writer had taken audit_subjects first: maintenance asks for it now.
        await maintenance.query("LOCK TABLE audit.audit_subjects IN ACCESS EXCLUSIVE MODE");
        await maintenance.query("COMMIT");
        await write;
      } finally {
        await maintenance.query("ROLLBACK").catch(() => undefined);
        await maintenance.end();
      }
      expect(await eventsOf(correlationId)).toHaveLength(1);
    },
  );

  it(
    "the writer first: its transaction holds the event, the real maintenance run waits, the writer commits, the run completes without a failure",
    SLOW,
    async () => {
      const correlationId = randomUUID();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const write = withOrganization(database, ctxA, async (scope) => {
        await scope.projects.create({ name: `Writer first ${token()}` }, { correlationId });
        await gate;
      });
      // Wait until the event is written (the transaction is open), then start a run that has months to create.
      for (let i = 0; i < 400; i += 1) {
        const locks = await relationLocks(probe, "audit");
        if (locks.some((l) => l.relation === "audit_subjects" && l.mode === "RowExclusiveLock")) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const at = Number(firstMonth.slice(0, 4)) * 12 + Number(firstMonth.slice(5)) - 1 + 9;
      const now = new Date(Date.UTC(Math.floor(at / 12), at % 12, 15, 12));
      const run = maintainAuditPartitions({
        connectionString: clone.url.migration,
        now,
        lockTimeoutMs: 10_000,
      });
      await waitingOnALock();
      release();
      await write;
      const report = await run;
      expect(report.failures).toEqual([]);
      expect(report.createdMonths.length).toBeGreaterThan(0);
      expect(await eventsOf(correlationId)).toHaveLength(1);
    },
  );
});

describe("one statement (the owner's requirement after stop 2, note N265)", () => {
  it("the writer sends exactly ONE statement, the event and its subjects together: its source has one tx.execute and no second INSERT", () => {
    // A behaviour test cannot tell one statement from two when the time is carried as text (Drizzle's execute returns
    // timestamps as text): the mutation proof of stop 4 showed such a two-statement writer passing every other test
    // (note N272). This pins the requirement on the source itself.
    const source = readFileSync(path.join(packageRoot, "src", "repositories", "audit.ts"), "utf8");
    // The writer's function only: since stop 5 the same file also holds the read, with its own statement. Since
    // orgs-and-invites stop 3 the statement is in writeEvent, and both entry points (recordEvent with a VerifiedContext,
    // recordForNewMembership with the membership row just inserted, ADR 0014 D6) do nothing but call it. Since going-public stop 6
    // there are two more: recordForDemoMember (the caller's membership read in the same transaction) and recordForDemoSeed (the
    // system actor `demo-seed`, after checking its organization id); each still ends in the one writeEvent.
    for (const [entry, author] of [
      ["recordEvent", '{ type: "user", member: authorOf(context) }'],
      ["recordForNewMembership", '{ type: "user", member: authorOf(membership) }'],
      ["recordForDemoMember", '{ type: "user", member: authorOf(member) }'],
    ] as const) {
      const at = source.indexOf(`export async function ${entry}(`);
      expect(at, entry).toBeGreaterThan(-1);
      const whole = source.slice(at, source.indexOf("\n}\n", at) + 2).replace(/\s+/g, " ");
      // The body after the signature's last "> {" (its return type is Promise<{ id: string }>) is the one delegation.
      const body = whole.slice(whole.lastIndexOf("> {") + 2).trim();
      expect(body, entry).toBe(`{ return writeEvent(tx, ${author}, input, request); }`);
    }
    const seedAt = source.indexOf("export async function recordForDemoSeed(");
    expect(seedAt).toBeGreaterThan(-1);
    const seed = source.slice(seedAt, source.indexOf("\n}\n", seedAt) + 2).replace(/\s+/g, " ");
    expect(seed.slice(seed.lastIndexOf("> {") + 2).trim()).toBe(
      '{ if (!isUuid(organizationId)) throw new DataError("audit.record", "INVALID_INPUT"); return writeEvent(tx, { type: "system", organizationId, label: "demo-seed" }, input, request); }',
    );
    const start = source.indexOf("async function writeEvent(");
    const end = source.indexOf("\n}\n", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const code = source
      .slice(start, end)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    // A word boundary after execute, not an opening parenthesis: the call carries a type argument (tx.execute<...>(sql)).
    expect(code.match(/\.execute\b/g)).toHaveLength(1);
    expect(code.match(/INSERT INTO audit\.audit_logs/g)).toHaveLength(1);
    expect(code.match(/INSERT INTO audit\.audit_subjects/g)).toHaveLength(1);
    expect(code).toMatch(/WITH event AS \(\s*INSERT INTO audit\.audit_logs/);
  });
});

describe("no secret, address or name in any event row (ADR 0010 rules 7 and 15)", () => {
  it(
    "every audit_logs row holds none of this file's names, addresses or secrets; the people's details are only in audit_subjects",
    SLOW,
    async () => {
      const secret = token();
      const name = `Secret project ${secret}`;
      const correlationId = randomUUID();
      await withOrganization(database, ctxA, async (scope) => {
        const project = projectOf(await scope.projects.create({ name }, { correlationId }));
        await scope.projects.rename(project.id, `Renamed ${secret}`, { correlationId });
      });
      // A secret offered as metadata is refused, so it cannot be in a row either.
      await refused(() =>
        withOrganization(database, ctxA, (scope) =>
          scope.audit.record(
            {
              action: "project.created",
              targetId: randomUUID(),
              metadata: { token: secret } as never,
            },
            { correlationId },
          ),
        ),
      );
      const logs = (
        await probe.query<{ row: string }>(
          "SELECT row_to_json(l)::text AS row FROM audit.audit_logs l",
        )
      ).rows;
      expect(logs.length).toBeGreaterThan(5); // the scan saw this file's events
      for (const value of [secret, actor.email, actor.name, colleague.email, colleague.name]) {
        expect(
          logs.filter((r) => r.row.includes(value)),
          value,
        ).toEqual([]);
      }
      const subjects = (
        await probe.query<{ row: string }>(
          "SELECT row_to_json(s)::text AS row FROM audit.audit_subjects s",
        )
      ).rows;
      expect(subjects.some((r) => r.row.includes(actor.email))).toBe(true); // the snapshot is where it belongs (D5)
      expect(subjects.filter((r) => r.row.includes(secret))).toEqual([]);
    },
  );
});
