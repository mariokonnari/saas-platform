import type pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import { refused } from "./support/failure.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { newOrganization } from "./support/seed.js";

// S11 (assumptions 33 and 34, candidate amendments A7 and A8): what PostgreSQL really does with the partitioned audit
// tables of ADR 0010, shown with throwaway SQL on a clone of the template that the real `ops migrate` built. The
// statements run as the MIGRATION role (the owner of the audit tables to come), the runtime role where privileges are
// the question. (Until stop 3 the admin also gave the migration role a clone-scoped TEMPORARY: the finding of note N259,
// which `ops bootstrap` now grants, so the repair tests below run with the real role as bootstrap makes it.)
// Each test builds its own scratch schema and drops it, and the last test shows the clone has none left.
//
// Each result is written next to its SQL as `RESULT:` (PostgreSQL 18.6). Every guarantee has a CONTROL: the weaker
// variant that lets the bad thing through, so a passing assertion is known to be able to fail.
//
// THE DECISION THIS EVIDENCE CARRIES (the owner's option A, 2026-11-13, note N259): the composite foreign key stays;
// an audit_logs partition cannot be dropped while the foreign key exists (2BP01, even with no row referencing it), so
// logs retention is DETACH then DROP in ONE transaction; a subjects partition is dropped directly; subjects always go
// before logs; the DEFAULT repair runs in ONE transaction and copies rows only into a TEMPORARY ... ON COMMIT DROP
// table; lock_timeout is SET LOCAL inside that transaction.

const SLOW = { timeout: 120_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);

let clone: CloneDatabase;
let owner: pg.Client; // the migration role
let other: pg.Client; // a second migration-role session, to hold locks
let runtime: pg.Client;
let orgA: string;
let orgB: string;
let counter = 0;

beforeAll(async () => {
  clone = await clones.create();
  clones.reserve(3, "the S11 sessions");
  owner = await clone.connect("migration");
  other = await clone.connect("migration");
  runtime = await clone.connect("runtime");
  for (const client of [owner, other, runtime]) await client.query("SET statement_timeout = '20s'");
  orgA = (await newOrganization(owner)).id;
  orgB = (await newOrganization(owner)).id;
}, SLOW.timeout);

// Isolation: a test that fails halfway must not poison the next one. Its session may be left inside an aborted
// transaction and its scratch schema left behind (the mutation proofs of note N261 showed both), so every test ends
// with a ROLLBACK of both migration-role sessions (a no-op outside a transaction) and the drop of any scratch schema.
afterEach(async () => {
  for (const client of [owner, other, runtime])
    await client.query("ROLLBACK").catch(() => undefined);
  const { rows } = await owner.query<{ name: string }>(
    "SELECT nspname::text AS name FROM pg_namespace WHERE nspname LIKE 's11\\_%'",
  );
  for (const { name } of rows) await owner.query(`DROP SCHEMA ${name} CASCADE`);
}, 60_000);

afterAll(async () => {
  await owner?.end();
  await other?.end();
  await runtime?.end();
  await clones.finish();
}, 120_000);

const code = async (run: () => PromiseLike<unknown>) => (await refused(run)).code;

/** One month partition of `table` (UTC bounds: the lower bound is inclusive, the upper exclusive). */
const month = (s: string, table: string, yyyymm: string, from: string, to: string) =>
  `CREATE TABLE ${s}.${table}_${yyyymm} PARTITION OF ${s}.${table} FOR VALUES FROM ('${from} 00:00:00+00') TO ('${to} 00:00:00+00')`;

interface Build {
  /** The row trigger that refuses UPDATE and DELETE (ADR 0010 rule 2). */
  rowTrigger?: boolean;
  /** The composite foreign key from subjects to logs, with organization_id paired. */
  pairedKey?: boolean;
  defaults?: boolean;
}

/** A scratch copy of the planned audit tables (docs/diagrams/audit-foundation-er.mmd), with October and November 2026. */
async function build(options: Build = {}): Promise<string> {
  const { rowTrigger = true, pairedKey = true, defaults = true } = options;
  const s = `s11_${++counter}`;
  const key = pairedKey
    ? "FOREIGN KEY (organization_id, audit_log_id, occurred_at) REFERENCES %s.logs (organization_id, id, occurred_at)"
    : "FOREIGN KEY (audit_log_id, occurred_at) REFERENCES %s.logs (id, occurred_at)";
  await owner.query(`CREATE SCHEMA ${s}`);
  await owner.query(`
    CREATE TABLE ${s}.logs (
      id uuid NOT NULL DEFAULT gen_random_uuid(),
      occurred_at timestamptz NOT NULL DEFAULT now(),
      organization_id uuid NOT NULL REFERENCES public.organizations (id),
      action text NOT NULL,
      PRIMARY KEY (id, occurred_at),
      UNIQUE (organization_id, id, occurred_at)
    ) PARTITION BY RANGE (occurred_at)`);
  await owner.query(`
    CREATE TABLE ${s}.subjects (
      audit_log_id uuid NOT NULL,
      occurred_at timestamptz NOT NULL,
      organization_id uuid NOT NULL REFERENCES public.organizations (id),
      subject_kind text NOT NULL,
      email text,
      PRIMARY KEY (audit_log_id, subject_kind, occurred_at),
      ${key.replace("%s", s)}
    ) PARTITION BY RANGE (occurred_at)`);
  for (const table of ["logs", "subjects"]) {
    await owner.query(month(s, table, "202610", "2026-10-01", "2026-11-01"));
    await owner.query(month(s, table, "202611", "2026-11-01", "2026-12-01"));
    if (defaults)
      await owner.query(`CREATE TABLE ${s}.${table}_default PARTITION OF ${s}.${table} DEFAULT`);
  }
  if (rowTrigger) {
    await owner.query(`
      CREATE FUNCTION ${s}.refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'audit rows are append-only (% on %)', TG_OP, TG_TABLE_NAME USING ERRCODE = '42501'; END $$`);
    for (const table of ["logs", "subjects"]) {
      await owner.query(
        `CREATE TRIGGER ${table}_refuse BEFORE UPDATE OR DELETE ON ${s}.${table} FOR EACH ROW EXECUTE FUNCTION ${s}.refuse_change()`,
      );
    }
  }
  return s;
}

const drop = (s: string) => owner.query(`DROP SCHEMA ${s} CASCADE`);

async function event(s: string, at: string, organization = orgA): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(
    `INSERT INTO ${s}.logs (occurred_at, organization_id, action) VALUES ($1, $2, 'scratch.event') RETURNING id`,
    [at, organization],
  );
  return rows[0]!.id;
}
const subject = (s: string, id: string, at: string, organization = orgA, kind = "actor") =>
  owner.query(
    `INSERT INTO ${s}.subjects (audit_log_id, occurred_at, organization_id, subject_kind, email) VALUES ($1, $2, $3, $4, 'person@example.test')`,
    [id, at, organization, kind],
  );
const partitionOf = async (s: string, table: string, id: string, column = "id") =>
  (
    await owner.query<{ p: string }>(
      `SELECT tableoid::regclass::text AS p FROM ${s}.${table} WHERE ${column} = $1`,
      [id],
    )
  ).rows.map((row) => row.p);
const partitions = async (s: string, table: string) =>
  (
    await owner.query<{ p: string }>(
      `SELECT c.relname::text AS p FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
        WHERE i.inhparent = $1::regclass ORDER BY 1`,
      [`${s}.${table}`],
    )
  ).rows.map((row) => row.p);
const count = async (s: string, table: string) =>
  (await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${s}.${table}`)).rows[0]!.n;

describe("33a and 33b: monthly range partitions on a timestamptz, and the keys they allow", () => {
  it(
    "a unique key without the partition key is refused; with occurred_at it is accepted",
    SLOW,
    async () => {
      const s = `s11_${++counter}`;
      await owner.query(`CREATE SCHEMA ${s}`);
      await owner.query(
        `CREATE TABLE ${s}.logs (id uuid NOT NULL, occurred_at timestamptz NOT NULL, organization_id uuid NOT NULL,
         PRIMARY KEY (id, occurred_at)) PARTITION BY RANGE (occurred_at)`,
      );
      // SQL: ALTER TABLE logs ADD UNIQUE (organization_id, id)
      // RESULT: refused, 0A000 "unique constraint on partitioned table must include all partitioning columns".
      expect(
        await code(() => owner.query(`ALTER TABLE ${s}.logs ADD UNIQUE (organization_id, id)`)),
      ).toBe("0A000");
      // CONTROL: ALTER TABLE logs ADD UNIQUE (organization_id, id, occurred_at). RESULT: accepted.
      await owner.query(`ALTER TABLE ${s}.logs ADD UNIQUE (organization_id, id, occurred_at)`);
      await drop(s);
    },
  );

  it(
    "the bounds are UTC instants: the last microsecond of October and midnight of November land apart, whatever the session's time zone",
    SLOW,
    async () => {
      const s = await build();
      await owner.query("SET TIME ZONE 'Pacific/Auckland'");
      try {
        // SQL: INSERT ... occurred_at '2026-10-31 23:59:59.999999+00' and '2026-11-01 00:00:00+00', session in Auckland.
        // RESULT: the first is in logs_202610, the second in logs_202611 (lower bound inclusive, upper exclusive).
        const last = await event(s, "2026-10-31 23:59:59.999999+00");
        const first = await event(s, "2026-11-01 00:00:00+00");
        expect(await partitionOf(s, "logs", last)).toEqual([`${s}.logs_202610`]);
        expect(await partitionOf(s, "logs", first)).toEqual([`${s}.logs_202611`]);
      } finally {
        await owner.query("SET TIME ZONE 'UTC'");
      }
      await drop(s);
    },
  );
});

describe("33e: the DEFAULT partition", () => {
  it(
    "CONTROL: without a DEFAULT partition, a row for a month with no partition is refused (it would fail the business change)",
    SLOW,
    async () => {
      const s = await build({ defaults: false });
      // SQL: INSERT ... occurred_at '2027-05-15+00' with no partition for May 2027 and no DEFAULT.
      // RESULT: refused, 23514 "no partition of relation "logs" found for row".
      expect(await code(() => event(s, "2027-05-15 00:00:00+00"))).toBe("23514");
      await drop(s);
    },
  );

  it(
    "with a DEFAULT partition the row is kept there (the alarm), and the missed month cannot be created while it holds a row of that month",
    SLOW,
    async () => {
      const s = await build();
      // RESULT: the row lands in logs_default.
      const missed = await event(s, "2027-05-15 00:00:00+00");
      expect(await partitionOf(s, "logs", missed)).toEqual([`${s}.logs_default`]);
      // SQL: CREATE TABLE logs_202705 PARTITION OF logs FOR VALUES FROM ('2027-05-01+00') TO ('2027-06-01+00')
      // RESULT: refused, 23514 "updated partition constraint for default partition "logs_default" would be violated".
      expect(
        await code(() => owner.query(month(s, "logs", "202705", "2027-05-01", "2027-06-01"))),
      ).toBe("23514");
      await drop(s);
    },
  );
});

describe("33c: the composite foreign key from a partitioned audit_subjects to a partitioned audit_logs", () => {
  it(
    "a subject naming another organization, or another occurred_at, than its event is refused; the matching one is accepted",
    SLOW,
    async () => {
      const s = await build();
      const id = await event(s, "2026-11-15 12:00:00+00");
      // SQL: INSERT INTO subjects (audit_log_id, occurred_at, organization_id, ...) with organization B for A's event.
      // RESULT: refused, 23503 (the foreign key on (organization_id, audit_log_id, occurred_at)).
      expect(await code(() => subject(s, id, "2026-11-15 12:00:00+00", orgB))).toBe("23503");
      // SQL: the same with occurred_at one day later. RESULT: refused, 23503.
      expect(await code(() => subject(s, id, "2026-11-16 12:00:00+00"))).toBe("23503");
      // SQL: the matching subject. RESULT: accepted, in subjects_202611.
      await subject(s, id, "2026-11-15 12:00:00+00");
      expect(await partitionOf(s, "subjects", id, "audit_log_id")).toEqual([
        `${s}.subjects_202611`,
      ]);
      // A subject may point at an event in the DEFAULT partition. RESULT: accepted.
      const missed = await event(s, "2027-05-15 00:00:00+00");
      await subject(s, missed, "2027-05-15 00:00:00+00");
      await drop(s);
    },
  );

  it(
    "CONTROL: a key without organization_id accepts a subject that names organization B for A's event",
    SLOW,
    async () => {
      const s = await build({ pairedKey: false });
      const id = await event(s, "2026-11-15 12:00:00+00");
      // SQL: FOREIGN KEY (audit_log_id, occurred_at) REFERENCES logs (id, occurred_at). RESULT: B's subject accepted.
      await subject(s, id, "2026-11-15 12:00:00+00", orgB);
      expect(await count(s, "subjects")).toBe(1);
      await drop(s);
    },
  );
});

describe("33d: the row trigger is on every partition, and refuses even the owner", () => {
  it(
    "cloned to the existing, the DEFAULT and a later partition; UPDATE through the parent and DELETE on a partition are refused to the owner",
    SLOW,
    async () => {
      const s = await build();
      await owner.query(month(s, "logs", "202612", "2026-12-01", "2027-01-01"));
      const { rows } = await owner.query<{ rel: string; cloned: boolean }>(
        `SELECT c.relname::text AS rel, t.tgparentid <> 0 AS cloned FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE t.tgname = 'logs_refuse' AND c.relnamespace = $1::regnamespace ORDER BY 1`,
        [s],
      );
      // RESULT: the parent's trigger and a clone on each of the four partitions, the later one included.
      expect(rows).toEqual([
        { rel: "logs", cloned: false },
        { rel: "logs_202610", cloned: true },
        { rel: "logs_202611", cloned: true },
        { rel: "logs_202612", cloned: true },
        { rel: "logs_default", cloned: true },
      ]);
      await event(s, "2026-10-15 00:00:00+00");
      // SQL (as the owner): UPDATE logs SET action = 'changed'. RESULT: refused, 42501 by the trigger.
      expect(await code(() => owner.query(`UPDATE ${s}.logs SET action = 'changed'`))).toBe(
        "42501",
      );
      // SQL (as the owner): DELETE FROM logs_202610. RESULT: refused, 42501 by the clone on the partition.
      expect(await code(() => owner.query(`DELETE FROM ${s}.logs_202610`))).toBe("42501");
      expect(await count(s, "logs")).toBe(1);
      await drop(s);
    },
  );

  it("CONTROL: without the trigger, the owner's UPDATE and DELETE go through", SLOW, async () => {
    const s = await build({ rowTrigger: false });
    await event(s, "2026-10-15 00:00:00+00");
    await owner.query(`UPDATE ${s}.logs SET action = 'changed'`);
    await owner.query(`DELETE FROM ${s}.logs_202610`);
    expect(await count(s, "logs")).toBe(0);
    await drop(s);
  });

  it(
    "THE STATED LIMIT (ADR 0010, register row 3): the owner can disable the trigger",
    SLOW,
    async () => {
      const s = await build();
      await event(s, "2026-10-15 00:00:00+00");
      await owner.query("BEGIN");
      try {
        // SQL: ALTER TABLE logs DISABLE TRIGGER logs_refuse; then UPDATE. RESULT: both accepted for the owner.
        await owner.query(`ALTER TABLE ${s}.logs DISABLE TRIGGER logs_refuse`);
        await owner.query(`UPDATE ${s}.logs SET action = 'changed'`);
      } finally {
        await owner.query("ROLLBACK");
      }
      await drop(s);
    },
  );
});

describe("34a: TRUNCATE, statement triggers and privileges on partitions", () => {
  it(
    "a statement trigger on the parent is not cloned: it guards the parent, and a partition needs its own",
    SLOW,
    async () => {
      const s = await build();
      await owner.query(
        `CREATE TRIGGER logs_no_truncate BEFORE TRUNCATE ON ${s}.logs FOR EACH STATEMENT EXECUTE FUNCTION ${s}.refuse_change()`,
      );
      await owner.query(
        `CREATE TRIGGER subjects_no_truncate BEFORE TRUNCATE ON ${s}.subjects FOR EACH STATEMENT EXECUTE FUNCTION ${s}.refuse_change()`,
      );
      const { rows } = await owner.query<{ rel: string }>(
        `SELECT c.relname::text AS rel FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE t.tgname IN ('logs_no_truncate', 'subjects_no_truncate') ORDER BY 1`,
      );
      // RESULT: only on the two parents.
      expect(rows.map((row) => row.rel)).toEqual(["logs", "subjects"]);
      // SQL: TRUNCATE subjects. RESULT: refused, 42501 by the parent's trigger.
      expect(await code(() => owner.query(`TRUNCATE ${s}.subjects`))).toBe("42501");
      const id = await event(s, "2026-10-15 00:00:00+00");
      await subject(s, id, "2026-10-15 00:00:00+00");
      // CONTROL: TRUNCATE subjects_202610 directly. RESULT: accepted (rolled back here): the parent's trigger does not see it.
      await owner.query("BEGIN");
      await owner.query(`TRUNCATE ${s}.subjects_202610`);
      expect(await count(s, "subjects")).toBe(0);
      await owner.query("ROLLBACK");
      // With a trigger on the partition itself (what the maintenance command creates on every new partition, A7):
      await owner.query(
        `CREATE TRIGGER subjects_202610_no_truncate BEFORE TRUNCATE ON ${s}.subjects_202610 FOR EACH STATEMENT EXECUTE FUNCTION ${s}.refuse_change()`,
      );
      // RESULT: refused, 42501.
      expect(await code(() => owner.query(`TRUNCATE ${s}.subjects_202610`))).toBe("42501");
      // A logs partition is refused even without its own trigger: the foreign key references it.
      // SQL: TRUNCATE logs_202610. RESULT: refused, 0A000 "cannot truncate a table referenced in a foreign key constraint".
      expect(await code(() => owner.query(`TRUNCATE ${s}.logs_202610`))).toBe("0A000");
      expect(await count(s, "subjects")).toBe(1);
      await drop(s);
    },
  );

  it(
    "privileges are checked on the parent only: the runtime role reads no partition directly, and TRUNCATE on the parent empties every partition",
    SLOW,
    async () => {
      const s = await build({ rowTrigger: false });
      await owner.query(`GRANT USAGE ON SCHEMA ${s} TO saas_runtime`);
      await owner.query(`GRANT SELECT ON ${s}.logs TO saas_runtime`);
      await owner.query(`GRANT SELECT, TRUNCATE ON ${s}.subjects TO saas_runtime`);
      const id = await event(s, "2026-10-15 00:00:00+00");
      await subject(s, id, "2026-10-15 00:00:00+00");
      // SQL (runtime): SELECT FROM logs. RESULT: allowed through the parent.
      await runtime.query(`SELECT count(*) FROM ${s}.logs`);
      // SQL (runtime): SELECT FROM logs_202610. RESULT: refused, 42501: a partition needs no grant of its own.
      expect(await code(() => runtime.query(`SELECT count(*) FROM ${s}.logs_202610`))).toBe(
        "42501",
      );
      // SQL (runtime, TRUNCATE granted on the parent only, no trigger): TRUNCATE subjects.
      // RESULT: accepted, and the partitions are empty: PostgreSQL does not check the partitions' privileges, so the
      // trigger, not a missing grant on a partition, is what must refuse it (rolled back here).
      await runtime.query("BEGIN");
      await runtime.query(`TRUNCATE ${s}.subjects`);
      expect(
        (await runtime.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${s}.subjects`))
          .rows[0]!.n,
      ).toBe(0);
      await runtime.query("ROLLBACK");
      await drop(s);
    },
  );
});

describe("33f and 33g: retention without DELETE, subjects before logs (option A)", () => {
  it(
    "an audit_logs partition cannot be dropped while the foreign key exists, even with no row referencing it",
    SLOW,
    async () => {
      const s = await build();
      await event(s, "2026-11-15 00:00:00+00"); // November has an event and no subject
      // SQL: DROP TABLE logs_202611. RESULT: refused, 2BP01 "cannot drop table ... because other objects depend on it"
      // (the foreign key holds one constraint per referenced partition).
      expect(await code(() => owner.query(`DROP TABLE ${s}.logs_202611`))).toBe("2BP01");
      expect(await partitions(s, "logs")).toContain("logs_202611");
      await drop(s);
    },
  );

  it(
    "a subjects partition is dropped directly; then the logs partition goes by DETACH then DROP in one transaction, with no DELETE",
    SLOW,
    async () => {
      const s = await build();
      const id = await event(s, "2026-10-15 00:00:00+00");
      await subject(s, id, "2026-10-15 00:00:00+00");
      const kept = await event(s, "2026-11-15 00:00:00+00");
      // SQL: DROP TABLE subjects_202610. RESULT: accepted: nothing references a subjects partition. The row trigger,
      // which refuses DELETE, is on it: a DROP deletes no row one by one.
      await owner.query(`DROP TABLE ${s}.subjects_202610`);
      // SQL: BEGIN; SET LOCAL lock_timeout = '2s'; ALTER TABLE logs DETACH PARTITION logs_202610; DROP TABLE logs_202610; COMMIT
      // RESULT: accepted.
      await owner.query("BEGIN");
      await owner.query("SET LOCAL lock_timeout = '2s'");
      await owner.query(`ALTER TABLE ${s}.logs DETACH PARTITION ${s}.logs_202610`);
      await owner.query(`DROP TABLE ${s}.logs_202610`);
      await owner.query("COMMIT");
      expect(await partitions(s, "logs")).toEqual(["logs_202611", "logs_default"]);
      expect(await partitionOf(s, "logs", kept)).toEqual([`${s}.logs_202611`]);
      expect(await count(s, "logs")).toBe(1);
      await drop(s);
    },
  );

  it(
    "THE BUILT-IN CHECK: logs retention while a subjects partition still references it fails with 23503 and changes nothing",
    SLOW,
    async () => {
      const s = await build();
      const id = await event(s, "2026-10-15 00:00:00+00");
      await subject(s, id, "2026-10-15 00:00:00+00");
      await owner.query("BEGIN");
      await owner.query("SET LOCAL lock_timeout = '2s'");
      // SQL: ALTER TABLE logs DETACH PARTITION logs_202610 (subjects_202610 still holds a row that references it).
      // RESULT: refused, 23503 "removing partition "logs_202610" violates foreign key constraint ...".
      expect(
        await code(() => owner.query(`ALTER TABLE ${s}.logs DETACH PARTITION ${s}.logs_202610`)),
      ).toBe("23503");
      await owner.query("ROLLBACK");
      expect(await partitions(s, "logs")).toContain("logs_202610");
      expect(await partitions(s, "subjects")).toContain("subjects_202610");
      expect([await count(s, "logs"), await count(s, "subjects")]).toEqual([1, 1]);
      await drop(s);
    },
  );

  it(
    "a DETACHED subjects table still references the logs partition: only a drop of it frees the logs partition",
    SLOW,
    async () => {
      const s = await build();
      const id = await event(s, "2026-10-15 00:00:00+00");
      await subject(s, id, "2026-10-15 00:00:00+00");
      // SQL: DETACH subjects_202610 (not dropped). RESULT: accepted, and the detached table keeps the foreign key to logs.
      await owner.query(`ALTER TABLE ${s}.subjects DETACH PARTITION ${s}.subjects_202610`);
      // SQL: DETACH logs_202610. RESULT: refused, 23503: the detached table's own copy of the key references it.
      expect(
        await code(() => owner.query(`ALTER TABLE ${s}.logs DETACH PARTITION ${s}.logs_202610`)),
      ).toBe("23503");
      await drop(s);
    },
  );

  it(
    "A FAILURE HALFWAY THROUGH LOGS RETENTION (an error after the DETACH) CHANGES NOTHING",
    SLOW,
    async () => {
      const s = await build();
      await event(s, "2026-10-15 00:00:00+00");
      await owner.query("BEGIN");
      await owner.query("SET LOCAL lock_timeout = '2s'");
      await owner.query(`ALTER TABLE ${s}.logs DETACH PARTITION ${s}.logs_202610`);
      // The injected error, after the first statement and before the DROP:
      expect(await code(() => owner.query("SELECT 1 / 0"))).toBe("22012");
      await owner.query("ROLLBACK");
      // RESULT: the partition is still attached and holds its row.
      expect(await partitions(s, "logs")).toContain("logs_202610");
      expect(await count(s, "logs")).toBe(1);
      await drop(s);
    },
  );
});

describe("the DEFAULT repair (a missed month), in one transaction, with a TEMPORARY ... ON COMMIT DROP copy", () => {
  // The repair, step by step: copy both DEFAULT partitions into temporary tables; detach and drop the subjects DEFAULT,
  // then the logs DEFAULT (subjects before logs: a detached subjects table would still reference the logs DEFAULT);
  // create the missed month and new DEFAULT partitions; put the rows back through the parents. No DELETE anywhere.
  const repair = (s: string) => [
    "SET LOCAL lock_timeout = '2s'",
    `CREATE TEMPORARY TABLE repair_logs ON COMMIT DROP AS SELECT * FROM ${s}.logs_default`,
    `CREATE TEMPORARY TABLE repair_subjects ON COMMIT DROP AS SELECT * FROM ${s}.subjects_default`,
    `ALTER TABLE ${s}.subjects DETACH PARTITION ${s}.subjects_default`,
    `DROP TABLE ${s}.subjects_default`,
    `ALTER TABLE ${s}.logs DETACH PARTITION ${s}.logs_default`,
    `DROP TABLE ${s}.logs_default`,
    month(s, "logs", "202705", "2027-05-01", "2027-06-01"),
    month(s, "subjects", "202705", "2027-05-01", "2027-06-01"),
    `CREATE TABLE ${s}.logs_default PARTITION OF ${s}.logs DEFAULT`,
    `CREATE TABLE ${s}.subjects_default PARTITION OF ${s}.subjects DEFAULT`,
    `INSERT INTO ${s}.logs SELECT * FROM repair_logs`,
    `INSERT INTO ${s}.subjects SELECT * FROM repair_subjects`,
  ];
  /** Every relation named like the copies (or `names`), in any schema, temporary ones included. */
  const copies = async (...names: string[]) =>
    (
      await owner.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_class WHERE relname = ANY ($1::text[])",
        [names.length > 0 ? names : ["repair_logs", "repair_subjects"]],
      )
    ).rows[0]!.n;
  /**
   * Runs `run` on a NEW migration-role session. Since audit foundation stop 3, `ops bootstrap` grants the migration role
   * TEMPORARY on the database (the owner's decision on the finding below), so no clone-scoped grant is needed any more.
   */
  const withTemporary = async (run: (session: pg.Client) => Promise<void>) => {
    const session = await clone.connect("migration");
    try {
      await session.query("SET statement_timeout = '20s'");
      await run(session);
    } finally {
      await session.end();
    }
  };

  it(
    "the FINDING of stop 1, answered in stop 3: the migration role as bootstrap makes it can create a temporary table; CONTROL: the runtime role cannot",
    SLOW,
    async () => {
      // Stop 1: CREATE TEMPORARY TABLE as the migration role was refused (42501, note N259); the owner decided that
      // `ops bootstrap` grants TEMPORARY to the migration role (stop 3). SQL (migration role): CREATE TEMPORARY TABLE
      // ... ON COMMIT DROP. RESULT: accepted, and gone at the commit.
      await owner.query("BEGIN");
      await owner.query("CREATE TEMPORARY TABLE repair_probe ON COMMIT DROP AS SELECT 1 AS x");
      await owner.query("COMMIT");
      expect(await copies("repair_probe")).toBe(0);
      // CONTROL (runtime role): the same statement. RESULT: refused, 42501: only the migration role holds TEMPORARY.
      await runtime.query("BEGIN");
      expect(
        await code(() =>
          runtime.query("CREATE TEMPORARY TABLE repair_probe ON COMMIT DROP AS SELECT 1 AS x"),
        ),
      ).toBe("42501");
      await runtime.query("ROLLBACK");
    },
  );

  it(
    "with TEMPORARY, the repair moves the rows into the new month, with the triggers, and afterwards no copy exists in any schema",
    SLOW,
    async () => {
      const s = await build();
      const missed = await event(s, "2027-05-15 00:00:00+00");
      await subject(s, missed, "2027-05-15 00:00:00+00");
      await withTemporary(async (session) => {
        await session.query("BEGIN");
        for (const statement of repair(s)) await session.query(statement);
        await session.query("COMMIT");
      });
      // RESULT: the event and its subject are in the May partitions, the DEFAULT partitions are empty and new, and the
      // row trigger is on every new partition.
      expect(await partitionOf(s, "logs", missed)).toEqual([`${s}.logs_202705`]);
      expect(await partitionOf(s, "subjects", missed, "audit_log_id")).toEqual([
        `${s}.subjects_202705`,
      ]);
      expect([await count(s, "logs_default"), await count(s, "subjects_default")]).toEqual([0, 0]);
      const { rows } = await owner.query<{ rel: string }>(
        `SELECT c.relname::text AS rel FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE t.tgname IN ('logs_refuse', 'subjects_refuse') AND c.relnamespace = $1::regnamespace
          AND c.relname IN ('logs_202705', 'logs_default', 'subjects_202705', 'subjects_default')
        ORDER BY 1`,
        [s],
      );
      expect(rows.map((row) => row.rel)).toEqual([
        "logs_202705",
        "logs_default",
        "subjects_202705",
        "subjects_default",
      ]);
      expect(await copies()).toBe(0);
      await drop(s);
    },
  );

  it(
    "A FAILURE HALFWAY THROUGH THE REPAIR (an error after its first statement) CHANGES NOTHING, and leaves no copy",
    SLOW,
    async () => {
      const s = await build();
      const missed = await event(s, "2027-05-15 00:00:00+00");
      await subject(s, missed, "2027-05-15 00:00:00+00");
      await withTemporary(async (session) => {
        const statements = repair(s);
        await session.query("BEGIN");
        await session.query(statements[0]!); // SET LOCAL lock_timeout
        await session.query(statements[1]!); // the first real statement: the logs copy
        expect(await code(() => session.query("SELECT 1 / 0"))).toBe("22012"); // the injected error
        await session.query("ROLLBACK");
      });
      // RESULT: the rows are still in the DEFAULT partitions, no May partition exists, and no copy is left anywhere.
      expect(await partitionOf(s, "logs", missed)).toEqual([`${s}.logs_default`]);
      expect(await partitionOf(s, "subjects", missed, "audit_log_id")).toEqual([
        `${s}.subjects_default`,
      ]);
      expect(await partitions(s, "logs")).toEqual(["logs_202610", "logs_202611", "logs_default"]);
      expect(await copies()).toBe(0);
      await drop(s);
    },
  );
});

describe("A7: locks, lock_timeout and DETACH CONCURRENTLY", () => {
  it("DETACH ... CONCURRENTLY is refused while a DEFAULT partition exists", SLOW, async () => {
    const s = await build();
    // SQL: ALTER TABLE logs DETACH PARTITION logs_202610 CONCURRENTLY.
    // RESULT: refused, 55000 "cannot detach partitions concurrently when a default partition exists".
    expect(
      await code(() =>
        owner.query(`ALTER TABLE ${s}.logs DETACH PARTITION ${s}.logs_202610 CONCURRENTLY`),
      ),
    ).toBe("55000");
    await drop(s);
  });

  it(
    "with SET LOCAL lock_timeout, creating or detaching a partition behind an open insert times out (55P03) and changes nothing; DDL on logs also waits on an insert into subjects",
    SLOW,
    async () => {
      const s = await build();
      const id = await event(s, "2026-11-15 00:00:00+00");
      const attempt = async (sql: string) => {
        await owner.query("BEGIN");
        try {
          await owner.query("SET LOCAL lock_timeout = '300ms'");
          return await code(() => owner.query(sql));
        } finally {
          await owner.query("ROLLBACK");
        }
      };
      await other.query("BEGIN");
      try {
        await other.query(
          `INSERT INTO ${s}.logs (occurred_at, organization_id, action) VALUES ('2026-11-20+00', $1, 'held.insert')`,
          [orgA],
        );
        // RESULT: both 55P03 "canceling statement due to lock timeout".
        expect(await attempt(month(s, "logs", "202612", "2026-12-01", "2027-01-01"))).toBe("55P03");
        expect(await attempt(`ALTER TABLE ${s}.logs DETACH PARTITION ${s}.logs_202610`)).toBe(
          "55P03",
        );
      } finally {
        await other.query("ROLLBACK");
      }
      await other.query("BEGIN");
      try {
        await other.query(
          `INSERT INTO ${s}.subjects (audit_log_id, occurred_at, organization_id, subject_kind) VALUES ($1, '2026-11-15+00', $2, 'actor')`,
          [id, orgA],
        );
        // The insert holds only the subjects parent. RESULT: detaching a LOGS partition still times out, 55P03: DDL on
        // logs locks subjects too, so the maintenance order (subjects, then logs) is also the lock order.
        expect(await attempt(`ALTER TABLE ${s}.logs DETACH PARTITION ${s}.logs_202610`)).toBe(
          "55P03",
        );
      } finally {
        await other.query("ROLLBACK");
      }
      // RESULT: nothing changed.
      expect(await partitions(s, "logs")).toEqual(["logs_202610", "logs_202611", "logs_default"]);
      await drop(s);
    },
  );

  it(
    "why SET LOCAL inside the transaction: a SET sent in one query with a failing statement is rolled back with it",
    SLOW,
    async () => {
      // CONTROL of the rule: SQL "SET lock_timeout = '300ms'; SELECT 1 / 0" as ONE simple query. RESULT: 22012, and the
      // setting is back to its default afterwards (the implicit transaction rolled it back). A command written this
      // way would then wait forever behind an open insert (it happened in the exploratory probe of note N259).
      const before = (await owner.query<{ lock_timeout: string }>("SHOW lock_timeout")).rows[0]!
        .lock_timeout;
      expect(await code(() => owner.query("SET lock_timeout = '300ms'; SELECT 1 / 0"))).toBe(
        "22012",
      );
      expect(
        (await owner.query<{ lock_timeout: string }>("SHOW lock_timeout")).rows[0]!.lock_timeout,
      ).toBe(before);
      // And SET LOCAL ends with its transaction. RESULT: the setting is back to its default after the ROLLBACK.
      await owner.query("BEGIN");
      await owner.query("SET LOCAL lock_timeout = '300ms'");
      expect(
        (await owner.query<{ lock_timeout: string }>("SHOW lock_timeout")).rows[0]!.lock_timeout,
      ).toBe("300ms");
      await owner.query("ROLLBACK");
      expect(
        (await owner.query<{ lock_timeout: string }>("SHOW lock_timeout")).rows[0]!.lock_timeout,
      ).toBe(before);
    },
  );
});

describe("the throwaway SQL leaves nothing behind", () => {
  it(
    "no scratch schema is left on the clone (each test drops its own, and afterEach catches a failed one)",
    SLOW,
    async () => {
      const { rows } = await owner.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_namespace WHERE nspname LIKE 's11\\_%'",
      );
      expect(rows[0]!.n).toBe(0);
    },
  );
});
