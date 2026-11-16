import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ROLES } from "@saas/shared";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import { ROLE_NAMES } from "../src/roles/names.js";
import { refused } from "./support/failure.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { packageRoot } from "./support/kit.js";
import { newOrganization } from "./support/seed.js";

// Audit foundation stop 2: migration 0005_audit, the audit schema as built (ADR 0010 and its amendments of 2026-11-13;
// the evidence is S11, test/audit-partitioning.test.ts). Each refusal is attempted AS THE ROLE, with its SQLSTATE, the
// message that says WHAT refused it (a missing privilege, the append-only trigger, or the foreign key), and a check
// that no row changed. Each guarantee has a control: the same statement where the guard is absent, and it goes through.
//
// Who does what (the approved table, note N257): the runtime role SELECTs both tables, INSERTs into audit_logs on a
// column list without id and occurred_at, and INSERTs into audit_subjects; the erasure role SELECTs and DELETEs
// audit_subjects; the migration role owns everything, and the triggers refuse its row changes too. Nobody is granted
// anything on a partition (privileges are checked on what a statement names, S11).

const SLOW = { timeout: 120_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);

const LOGS = "audit.audit_logs";
const SUBJECTS = "audit.audit_subjects";
const LOGS_DEFAULT = "audit.audit_logs_default";
const SUBJECTS_DEFAULT = "audit.audit_subjects_default";
/** The current month's partitions, created ahead by ops migrate (stop 3); resolved per clone by `nameOf`. */
const LOGS_MONTH = "audit.audit_logs_<current month>";
const SUBJECTS_MONTH = "audit.audit_subjects_<current month>";
const RELATIONS = [
  LOGS,
  SUBJECTS,
  LOGS_DEFAULT,
  SUBJECTS_DEFAULT,
  LOGS_MONTH,
  SUBJECTS_MONTH,
] as const;
type Relation = (typeof RELATIONS)[number];
/** A DEFAULT row's time: after every month partition, so it lands in the DEFAULT partition. */
const BEYOND = "2099-06-15 08:00:00+00";
/** The real name of a relation of the matrix in this clone. */
const nameOf = (world: World, relation: Relation) =>
  relation.replace("<current month>", world.month);
const STATEMENTS = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"] as const;
type Statement = (typeof STATEMENTS)[number];
type Actor = "runtime" | "erasure" | "migration";

/** What happens to one statement: it goes through, or it is refused by one of the three guards. */
type Outcome = "allowed" | "privilege" | "trigger" | "foreign key";
const REFUSAL: Record<Exclude<Outcome, "allowed">, { code: string; message: RegExp }> = {
  privilege: { code: "42501", message: /^permission denied for table / },
  trigger: { code: "42501", message: /^audit rows are append-only: / },
  "foreign key": {
    code: "0A000",
    message: /^cannot truncate a table referenced in a foreign key constraint$/,
  },
};

/** A test value nobody could mistake for real data, made at run time (CLAUDE.md rule 15). */
const marker = () => randomBytes(6).toString("hex");

interface World {
  clone: CloneDatabase;
  as: Record<Actor, pg.Client>;
  orgA: string;
  orgB: string;
  /** An event of organization A with an actor subject only, so a target subject can still be inserted for it. */
  open: Event;
  /** The same in the DEFAULT partition (written by the owner, dated BEYOND every month partition). */
  defaultOpen: Event;
  /** "202611": the month of the partitions the runtime role's rows land in. */
  month: string;
}

/**
 * An event's key. `occurredAt` is TEXT, never a JavaScript Date: a Date holds milliseconds and `now()` microseconds, so
 * a time sent back through a Date no longer equals the event's and the composite foreign key refuses the subject
 * (23503). Found by this file's first run; the writer of stop 4 must keep the time in SQL or as text.
 */
interface Event {
  id: string;
  occurredAt: string;
}

/** One organization's event, written by the runtime role as the application will write it, with its subjects. */
async function writeEvent(
  runtime: pg.Client,
  organization: string,
  subjects: ReadonlyArray<"actor" | "target">,
): Promise<Event> {
  const { rows } = await runtime.query<{ id: string; occurred_at: string }>(
    `INSERT INTO ${LOGS} (organization_id, action, actor_type, actor_user_id, actor_role, target_type, target_id, metadata, correlation_id)
     VALUES ($1, 'project.created', 'user', $2, 'owner', 'project', $3, '{}', $4) RETURNING id, occurred_at::text`,
    [organization, randomUUID(), randomUUID(), randomUUID()],
  );
  const event = { id: rows[0]!.id, occurredAt: rows[0]!.occurred_at };
  for (const kind of subjects) {
    await runtime.query(
      `INSERT INTO ${SUBJECTS} (audit_log_id, occurred_at, organization_id, subject_kind, subject_user_id, email, display_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        event.id,
        event.occurredAt,
        organization,
        kind,
        randomUUID(),
        `${marker()}@example.test`,
        `Person ${marker()}`,
      ],
    );
  }
  return event;
}

async function startWorld(clone: CloneDatabase): Promise<World> {
  const as = {
    runtime: await clone.connect("runtime"),
    erasure: await clone.connect("erasure"),
    migration: await clone.connect("migration"),
  };
  try {
    for (const client of Object.values(as)) await client.query("SET statement_timeout = '20s'");
    const orgA = (await newOrganization(as.migration)).id;
    const orgB = (await newOrganization(as.migration)).id;
    await writeEvent(as.runtime, orgA, ["actor", "target"]);
    await writeEvent(as.runtime, orgB, ["actor", "target"]);
    const open = await writeEvent(as.runtime, orgA, ["actor"]);
    // One event in the DEFAULT partition, so the matrix's DEFAULT cells have rows for the row trigger to fire on.
    const beyond = await as.migration.query<{ id: string; occurred_at: string }>(
      `INSERT INTO ${LOGS} (occurred_at, organization_id, action, actor_type, actor_user_id, actor_role, target_type)
       VALUES ($1, $2, 'project.created', 'user', $3, 'owner', 'project') RETURNING id, occurred_at::text`,
      [BEYOND, orgA, randomUUID()],
    );
    const defaultOpen = { id: beyond.rows[0]!.id, occurredAt: beyond.rows[0]!.occurred_at };
    await as.migration.query(
      `INSERT INTO ${SUBJECTS} (audit_log_id, occurred_at, organization_id, subject_kind, email) VALUES ($1, $2, $3, 'actor', $4)`,
      [defaultOpen.id, defaultOpen.occurredAt, orgA, `${marker()}@example.test`],
    );
    const home = await as.migration.query<{ p: string }>(
      `SELECT tableoid::regclass::text AS p FROM ${LOGS} WHERE id = $1`,
      [open.id],
    );
    const month = /_(\d{6})$/.exec(home.rows[0]!.p)?.[1];
    if (!month)
      throw new Error(`the runtime's event landed in ${home.rows[0]!.p}, not in a month partition`);
    return { clone, as, orgA, orgB, open, defaultOpen, month };
  } catch (error) {
    for (const client of Object.values(as)) await client.end();
    throw error;
  }
}

const stopWorld = async (world: World | undefined) => {
  for (const client of Object.values(world?.as ?? {})) await client.end();
};

/** Every row of both audit tables, read by the owner, as one comparable value: "no row changed" means equal. */
async function state(owner: pg.Client): Promise<{ logs: string[]; subjects: string[] }> {
  const logs = await owner.query<{ row: string }>(
    `SELECT l::text AS row FROM ${LOGS} l ORDER BY l.id`,
  );
  const subjects = await owner.query<{ row: string }>(
    `SELECT s::text AS row FROM ${SUBJECTS} s ORDER BY s.audit_log_id, s.subject_kind`,
  );
  return { logs: logs.rows.map((r) => r.row), subjects: subjects.rows.map((r) => r.row) };
}

/** The SQL of one cell: each statement touches every row it can, so a row trigger has rows to fire on. */
function sqlOf(
  world: World,
  statement: Statement,
  relation: Relation,
): { text: string; values: unknown[] } {
  const logsLike = relation === LOGS || relation === LOGS_DEFAULT || relation === LOGS_MONTH;
  const isDefault = relation === LOGS_DEFAULT || relation === SUBJECTS_DEFAULT;
  const name = nameOf(world, relation);
  const event = isDefault ? world.defaultOpen : world.open;
  switch (statement) {
    case "SELECT":
      return { text: `SELECT count(*) FROM ${name}`, values: [] };
    case "INSERT":
      return logsLike
        ? isDefault
          ? {
              text: `INSERT INTO ${name} (occurred_at, organization_id, action, actor_type, actor_user_id, actor_role, target_type)
                     VALUES ($1, $2, 'matrix.insert', 'user', $3, 'member', 'project')`,
              values: [BEYOND, world.orgA, randomUUID()],
            }
          : {
              text: `INSERT INTO ${name} (organization_id, action, actor_type, actor_user_id, actor_role, target_type)
                     VALUES ($1, 'matrix.insert', 'user', $2, 'member', 'project')`,
              values: [world.orgA, randomUUID()],
            }
        : {
            text: `INSERT INTO ${name} (audit_log_id, occurred_at, organization_id, subject_kind, email)
                   VALUES ($1, $2, $3, 'target', $4)`,
            values: [event.id, event.occurredAt, world.orgA, `${marker()}@example.test`],
          };
    case "UPDATE":
      return logsLike
        ? { text: `UPDATE ${name} SET action = 'tampered.row'`, values: [] }
        : { text: `UPDATE ${name} SET email = $1`, values: [`${marker()}@example.test`] };
    case "DELETE":
      return { text: `DELETE FROM ${name}`, values: [] };
    case "TRUNCATE":
      return { text: `TRUNCATE ${name}`, values: [] };
  }
}

/**
 * Runs one cell inside BEGIN ... ROLLBACK, so an allowed write changes nothing either, and returns what happened.
 * The rows are compared before and after by the caller.
 */
async function attempt(
  world: World,
  actor: Actor,
  statement: Statement,
  relation: Relation,
): Promise<
  { outcome: "allowed" } | { outcome: "refused"; code: string | undefined; message: string }
> {
  const client = world.as[actor];
  const { text, values } = sqlOf(world, statement, relation);
  await client.query("BEGIN");
  try {
    await client.query(text, values);
    return { outcome: "allowed" };
  } catch (error) {
    const failure = error as { code?: string; message?: string };
    return { outcome: "refused", code: failure.code, message: String(failure.message) };
  } finally {
    await client.query("ROLLBACK");
  }
}

type Matrix = Record<Actor, Record<Relation, Record<Statement, Outcome>>>;
const row = (
  select: Outcome,
  insert: Outcome,
  update: Outcome,
  remove: Outcome,
  truncate: Outcome,
): Record<Statement, Outcome> => ({
  SELECT: select,
  INSERT: insert,
  UPDATE: update,
  DELETE: remove,
  TRUNCATE: truncate,
});

/**
 * THE MATRIX OF THE REAL GRANTS (migration 0005). An `audit_logs` table is refused TRUNCATE by the foreign key from
 * audit_subjects (0A000) before its own TRUNCATE trigger would run (S11, 34a): both guards are there, the key speaks first.
 */
const REAL: Matrix = {
  runtime: {
    [LOGS]: row("allowed", "allowed", "privilege", "privilege", "privilege"),
    [SUBJECTS]: row("allowed", "allowed", "privilege", "privilege", "privilege"),
    [LOGS_DEFAULT]: row("privilege", "privilege", "privilege", "privilege", "privilege"),
    [SUBJECTS_DEFAULT]: row("privilege", "privilege", "privilege", "privilege", "privilege"),
    [LOGS_MONTH]: row("privilege", "privilege", "privilege", "privilege", "privilege"),
    [SUBJECTS_MONTH]: row("privilege", "privilege", "privilege", "privilege", "privilege"),
  },
  erasure: {
    [LOGS]: row("privilege", "privilege", "privilege", "privilege", "privilege"),
    [SUBJECTS]: row("allowed", "privilege", "privilege", "allowed", "privilege"),
    [LOGS_DEFAULT]: row("privilege", "privilege", "privilege", "privilege", "privilege"),
    [SUBJECTS_DEFAULT]: row("privilege", "privilege", "privilege", "privilege", "privilege"),
    [LOGS_MONTH]: row("privilege", "privilege", "privilege", "privilege", "privilege"),
    [SUBJECTS_MONTH]: row("privilege", "privilege", "privilege", "privilege", "privilege"),
  },
  migration: {
    [LOGS]: row("allowed", "allowed", "trigger", "trigger", "foreign key"),
    [SUBJECTS]: row("allowed", "allowed", "trigger", "trigger", "trigger"),
    [LOGS_DEFAULT]: row("allowed", "allowed", "trigger", "trigger", "foreign key"),
    [SUBJECTS_DEFAULT]: row("allowed", "allowed", "trigger", "trigger", "trigger"),
    [LOGS_MONTH]: row("allowed", "allowed", "trigger", "trigger", "foreign key"),
    [SUBJECTS_MONTH]: row("allowed", "allowed", "trigger", "trigger", "trigger"),
  },
};

/**
 * THE MATRIX WITH THE PRIVILEGES DELIBERATELY GRANTED (ADR 0010's required test): SELECT, INSERT, UPDATE, DELETE and
 * TRUNCATE on all four relations to the runtime and the erasure role, on a scratch clone. Every UPDATE, DELETE and
 * TRUNCATE is still refused, by the trigger (or, for TRUNCATE of a log table, by the foreign key first), except the
 * one exception of decision D7: DELETE on the subjects by the erasure role.
 */
const ALL_GRANTED: Matrix = {
  runtime: {
    [LOGS]: row("allowed", "allowed", "trigger", "trigger", "foreign key"),
    [SUBJECTS]: row("allowed", "allowed", "trigger", "trigger", "trigger"),
    [LOGS_DEFAULT]: row("allowed", "allowed", "trigger", "trigger", "foreign key"),
    [SUBJECTS_DEFAULT]: row("allowed", "allowed", "trigger", "trigger", "trigger"),
    [LOGS_MONTH]: row("allowed", "allowed", "trigger", "trigger", "foreign key"),
    [SUBJECTS_MONTH]: row("allowed", "allowed", "trigger", "trigger", "trigger"),
  },
  erasure: {
    [LOGS]: row("allowed", "allowed", "trigger", "trigger", "foreign key"),
    [SUBJECTS]: row("allowed", "allowed", "trigger", "allowed", "trigger"),
    [LOGS_DEFAULT]: row("allowed", "allowed", "trigger", "trigger", "foreign key"),
    [SUBJECTS_DEFAULT]: row("allowed", "allowed", "trigger", "allowed", "trigger"),
    [LOGS_MONTH]: row("allowed", "allowed", "trigger", "trigger", "foreign key"),
    [SUBJECTS_MONTH]: row("allowed", "allowed", "trigger", "allowed", "trigger"),
  },
  migration: REAL.migration,
};

/** Runs the whole matrix and returns every cell whose outcome, code or message differs from the expected one. */
async function mismatches(world: World, expected: Matrix): Promise<string[]> {
  const wrong: string[] = [];
  for (const actor of Object.keys(expected) as Actor[]) {
    for (const relation of RELATIONS) {
      for (const statement of STATEMENTS) {
        const want = expected[actor][relation][statement];
        const before = await state(world.as.migration);
        const got = await attempt(world, actor, statement, relation);
        const cell = `${actor} ${statement} ${relation}`;
        if (want === "allowed") {
          if (got.outcome !== "allowed")
            wrong.push(`${cell}: expected allowed, refused ${got.code} ${got.message}`);
        } else if (got.outcome === "allowed") {
          wrong.push(`${cell}: expected refused by the ${want}, and it went through`);
        } else if (got.code !== REFUSAL[want].code || !REFUSAL[want].message.test(got.message)) {
          wrong.push(
            `${cell}: expected the ${want} (${REFUSAL[want].code}), got ${got.code} ${got.message}`,
          );
        }
        const after = await state(world.as.migration);
        if (JSON.stringify(after) !== JSON.stringify(before)) wrong.push(`${cell}: a row changed`);
      }
    }
  }
  return wrong;
}

let world: World;

beforeAll(async () => {
  clones.reserve(6, "the sessions of the real and the scratch clone");
  world = await startWorld(await clones.create());
}, SLOW.timeout);

afterEach(async () => {
  for (const client of Object.values(world.as))
    await client.query("ROLLBACK").catch(() => undefined);
});

afterAll(async () => {
  await stopWorld(world);
  await clones.finish();
}, 120_000);

describe("the catalog of the audit schema, as migration 0005 built it", () => {
  it("the migration role owns the schema, both parents, both DEFAULT partitions, every month partition and both trigger functions", async () => {
    const { rows } = await world.as.migration.query<{ what: string; owner: string }>(
      `SELECT 'schema audit' AS what, pg_get_userbyid(nspowner)::text AS owner FROM pg_namespace WHERE nspname = 'audit'
       UNION ALL
       SELECT format('%I.%I', n.nspname, c.relname), pg_get_userbyid(c.relowner)::text
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'audit' AND c.relkind IN ('r', 'p')
       UNION ALL
       SELECT p.oid::regprocedure::text, pg_get_userbyid(p.proowner)::text
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'audit'
       ORDER BY 1`,
    );
    // The month partitions that ops migrate created ahead (stop 3) are owned the same way; they are counted below.
    const months = rows.filter((row) => /_\d{6}$/.test(row.what));
    expect(months).toHaveLength(14);
    expect(months.every((row) => row.owner === ROLE_NAMES.migration)).toBe(true);
    expect(rows.filter((row) => !/_\d{6}$/.test(row.what))).toEqual(
      [
        LOGS,
        LOGS_DEFAULT,
        SUBJECTS,
        SUBJECTS_DEFAULT,
        "audit.refuse_change()",
        "audit.refuse_subject_change()",
        "schema audit",
      ]
        .sort()
        .map((what) => ({ what, owner: ROLE_NAMES.migration })),
    );
  });

  it("each parent has its DEFAULT partition and seven consecutive months, made by the create-ahead of ops migrate (stop 3), each exactly its UTC month", async () => {
    const { rows } = await world.as.migration.query<{ pair: string }>(
      `SELECT i.inhparent::regclass::text || ' <- ' || i.inhrelid::regclass::text || ' ' || pg_get_expr(c.relpartbound, c.oid) AS pair
         FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
        WHERE i.inhparent IN ($1::regclass, $2::regclass) ORDER BY 1`,
      [LOGS, SUBJECTS],
    );
    const pairs = rows.map((r) => r.pair);
    expect(pairs).toContain(`${LOGS} <- ${LOGS_DEFAULT} DEFAULT`);
    expect(pairs).toContain(`${SUBJECTS} <- ${SUBJECTS_DEFAULT} DEFAULT`);
    // No partition in the migration itself: the months come from ops migrate's create-ahead, which builds the template.
    const sql = readFileSync(path.join(packageRoot, "drizzle", "0005_audit.sql"), "utf8");
    expect(sql).not.toMatch(/FOR VALUES FROM/);
    for (const parent of ["audit_logs", "audit_subjects"]) {
      const months = pairs
        .map((pair) =>
          new RegExp(`^audit\\.${parent} <- audit\\.${parent}_(\\d{4})(\\d{2}) (.*)$`).exec(pair),
        )
        .filter((match): match is RegExpExecArray => match !== null);
      expect(months, parent).toHaveLength(7);
      for (const [i, match] of months.entries()) {
        const index = Number(match[1]) * 12 + Number(match[2]) - 1;
        const first = Number(months[0]![1]) * 12 + Number(months[0]![2]) - 1;
        expect(index, `${parent}: consecutive`).toBe(first + i);
        const next = index + 1;
        const label = (n: number) =>
          `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, "0")}`;
        expect(match[3]).toBe(
          `FOR VALUES FROM ('${label(index)}-01 00:00:00+00') TO ('${label(next)}-01 00:00:00+00')`,
        );
      }
    }
  });

  it("every table of schema audit, parent or partition, has its own statement-level BEFORE TRUNCATE trigger, and the row triggers are on both parents and cloned to every partition", async () => {
    const { rows } = await world.as.migration.query<{ relation: string; triggers: string[] }>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS relation,
              ARRAY(SELECT t.tgname || ' ' || CASE WHEN t.tgtype & 32 <> 0 THEN 'TRUNCATE statement'
                                                   WHEN t.tgtype & 1 <> 0 THEN 'row' ELSE 'statement' END
                           || ' ' || t.tgfoid::regprocedure::text || CASE WHEN t.tgparentid <> 0 THEN ' (cloned)' ELSE '' END
                      FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal ORDER BY t.tgname) AS triggers
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'audit' AND c.relkind IN ('r', 'p') ORDER BY 1`,
    );
    expect(rows.filter((row) => !/_\d{6}$/.test(row.relation))).toEqual([
      {
        relation: LOGS,
        triggers: [
          "audit_logs_refuse_change row audit.refuse_change()",
          "audit_logs_refuse_truncate TRUNCATE statement audit.refuse_change()",
        ],
      },
      {
        relation: LOGS_DEFAULT,
        triggers: [
          "audit_logs_default_refuse_truncate TRUNCATE statement audit.refuse_change()",
          "audit_logs_refuse_change row audit.refuse_change() (cloned)",
        ],
      },
      {
        relation: SUBJECTS,
        triggers: [
          "audit_subjects_refuse_change row audit.refuse_subject_change()",
          "audit_subjects_refuse_truncate TRUNCATE statement audit.refuse_change()",
        ],
      },
      {
        relation: SUBJECTS_DEFAULT,
        triggers: [
          "audit_subjects_default_refuse_truncate TRUNCATE statement audit.refuse_change()",
          "audit_subjects_refuse_change row audit.refuse_subject_change() (cloned)",
        ],
      },
    ]);
    // The general rule, which every month partition satisfies too: a TRUNCATE trigger of its own on every table, and
    // the row trigger of its parent, cloned.
    expect(rows.filter((row) => /_\d{6}$/.test(row.relation))).toHaveLength(14);
    for (const { relation, triggers } of rows.filter((row) => /_\d{6}$/.test(row.relation))) {
      const parent = relation.startsWith("audit.audit_logs") ? "audit_logs" : "audit_subjects";
      const fn = parent === "audit_logs" ? "refuse_change" : "refuse_subject_change";
      expect(triggers, relation).toContain(`${parent}_refuse_change row audit.${fn}() (cloned)`);
    }
    for (const { relation, triggers } of rows) {
      expect(
        triggers.some(
          (t) => t.includes("TRUNCATE statement audit.refuse_change()") && !t.includes("(cloned)"),
        ),
        relation,
      ).toBe(true);
    }
  });

  it("both trigger functions: EXECUTE revoked from PUBLIC (no role but the owner holds it), not SECURITY DEFINER, search_path fixed", async () => {
    const { rows } = await world.as.migration.query<{
      fn: string;
      definer: boolean;
      config: string[] | null;
      executors: string[];
    }>(
      `SELECT p.oid::regprocedure::text AS fn, p.prosecdef AS definer, p.proconfig AS config,
              ARRAY(SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee)::text END
                      FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
                     WHERE x.privilege_type = 'EXECUTE' ORDER BY 1) AS executors
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'audit' ORDER BY 1`,
    );
    expect(rows).toEqual([
      {
        fn: "audit.refuse_change()",
        definer: false,
        config: ["search_path=pg_catalog"],
        executors: [ROLE_NAMES.migration],
      },
      {
        fn: "audit.refuse_subject_change()",
        definer: false,
        config: ["search_path=pg_catalog"],
        executors: [ROLE_NAMES.migration],
      },
    ]);
    // CONTROL: a function created without the REVOKE is executable by PUBLIC (PostgreSQL's default, note N83).
    await world.as.migration.query("BEGIN");
    await world.as.migration.query(
      "CREATE FUNCTION audit.scratch_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$",
    );
    const open = await world.as.migration.query<{ ok: boolean }>(
      "SELECT has_function_privilege('public', 'audit.scratch_fn()', 'EXECUTE') AS ok",
    );
    await world.as.migration.query("ROLLBACK");
    expect(open.rows[0]!.ok).toBe(true);
  });

  it("D7: the one role name in the subjects trigger is the erasure role's, the name ops bootstrap creates and the harness connects as", async () => {
    const { rows } = await world.as.migration.query<{ src: string }>(
      "SELECT prosrc AS src FROM pg_proc WHERE oid = 'audit.refuse_subject_change()'::regprocedure",
    );
    const named = [...rows[0]!.src.matchAll(/'(saas_[a-z_]+)'/g)].map((m) => m[1]);
    expect(named).toEqual([ROLE_NAMES.erasure]);
    expect(rows[0]!.src).toContain(`current_user = '${ROLE_NAMES.erasure}'`);
    // `ops bootstrap` refuses an ERASURE_DATABASE_URL whose user is not ROLE_NAMES.erasure (apps/ops, commands/bootstrap.ts),
    // so the role that exists is that name, and it is the one this test's erasure session is.
    const who = await world.as.erasure.query<{ u: string }>("SELECT current_user::text AS u");
    expect(who.rows[0]!.u).toBe(ROLE_NAMES.erasure);
    // The refusal function names no role at all.
    const plain = await world.as.migration.query<{ src: string }>(
      "SELECT prosrc AS src FROM pg_proc WHERE oid = 'audit.refuse_change()'::regprocedure",
    );
    expect(plain.rows[0]!.src).not.toMatch(/saas_|current_user|session_user/);
  });

  it("the actor_role CHECK lists exactly ROLES, in order (ADR 0004 rule 7: one source of truth)", async () => {
    const { rows } = await world.as.migration.query<{ def: string }>(
      // On the parent only: each partition carries a copy of a parent's CHECK under the same name.
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'audit_logs_actor_role_check' AND conrelid = 'audit.audit_logs'::regclass",
    );
    expect(rows).toHaveLength(1);
    expect([...rows[0]!.def.matchAll(/'([^']+)'/g)].map((m) => m[1])).toEqual([...ROLES]);
  });

  it("no IP address or user-agent column in any audit table, and no inet or cidr type (ADR 0010 rule 11); CONTROL: a scratch column named ip_address is caught", async () => {
    const forbidden = async () =>
      (
        await world.as.migration.query<{ col: string }>(
          `SELECT format('%I.%I.%I', n.nspname, c.relname, a.attname) AS col
             FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'audit' AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
              AND (a.attname ~* '(^|_)(ip|ips|inet|addr|address|ip_address|remote_addr|user_agent|agent|ua|device)($|_)'
                   OR a.atttypid IN ('inet'::regtype, 'cidr'::regtype))
            ORDER BY 1`,
        )
      ).rows.map((r) => r.col);
    const columns = await world.as.migration.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
        WHERE c.oid IN ($1::regclass, $2::regclass) AND a.attnum > 0 AND NOT a.attisdropped`,
      [LOGS, SUBJECTS],
    );
    expect(columns.rows[0]!.n).toBe(19); // the scan saw both tables' columns (12 and 7)
    expect(await forbidden()).toEqual([]);
    await world.as.migration.query("BEGIN");
    try {
      await world.as.migration.query(`ALTER TABLE ${SUBJECTS} ADD COLUMN ip_address inet`);
      // The parent and every partition of it (the DEFAULT one and the months of ops migrate) gain the column.
      const family = await world.as.migration.query<{ name: string }>(
        `SELECT format('%I.%I', n.nspname, c.relname) || '.ip_address' AS name
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'audit' AND c.relname LIKE 'audit\\_subjects%' AND c.relkind IN ('r', 'p') ORDER BY 1`,
      );
      expect(family.rows).toHaveLength(9);
      expect(await forbidden()).toEqual(family.rows.map((r) => r.name));
    } finally {
      await world.as.migration.query("ROLLBACK");
    }
    expect(await forbidden()).toEqual([]);
  });
});

describe("every role, by statement, by table and DEFAULT partition, with the real grants", () => {
  it(
    "the matrix: each cell refused by what it should be (a privilege, the trigger or the foreign key) with its SQLSTATE, each allowed cell allowed, and no row changed by any",
    SLOW,
    async () => {
      const before = await state(world.as.migration);
      expect(before.logs.length).toBe(4); // the rows the cells try to change exist, in a month and in DEFAULT
      expect(before.subjects.length).toBe(6);
      expect(await mismatches(world, REAL)).toEqual([]);
      expect(await state(world.as.migration)).toEqual(before);
    },
  );

  it("the runtime role is refused id and occurred_at in its INSERT on the log, so the database alone sets the event's id and time; CONTROL: without them it inserts", async () => {
    for (const column of ["id", "occurred_at"]) {
      const value = column === "id" ? randomUUID() : "2020-01-01 00:00:00+00";
      const before = await state(world.as.migration);
      const failure = await refused(() =>
        world.as.runtime.query(
          `INSERT INTO ${LOGS} (${column}, organization_id, action, actor_type, actor_user_id, actor_role, target_type)
           VALUES ($1, $2, 'project.created', 'user', $3, 'owner', 'project')`,
          [value, world.orgA, randomUUID()],
        ),
      );
      expect(failure.code, column).toBe("42501");
      expect(failure.message, column).toBe("permission denied for table audit_logs");
      expect(await state(world.as.migration)).toEqual(before);
    }
    // CONTROL: the same insert without them goes through, and the database's clock is the transaction's.
    await world.as.runtime.query("BEGIN");
    try {
      const inserted = await world.as.runtime.query<{ same: boolean; v4: boolean }>(
        `INSERT INTO ${LOGS} (organization_id, action, actor_type, actor_user_id, actor_role, target_type)
         VALUES ($1, 'project.created', 'user', $2, 'owner', 'project')
         RETURNING occurred_at = now() AS same, substr(id::text, 15, 1) = '4' AS v4`,
        [world.orgA, randomUUID()],
      );
      expect(inserted.rows[0]).toEqual({ same: true, v4: true });
    } finally {
      await world.as.runtime.query("ROLLBACK");
    }
  });

  it("the runtime role's rows land in the current month's partition (created ahead by ops migrate), and a row dated beyond every month lands in DEFAULT", async () => {
    const { rows } = await world.as.migration.query<{ p: string; n: number }>(
      `SELECT tableoid::regclass::text AS p, count(*)::int AS n FROM ${LOGS} GROUP BY 1
       UNION ALL SELECT tableoid::regclass::text, count(*)::int FROM ${SUBJECTS} GROUP BY 1 ORDER BY 1`,
    );
    expect(rows).toEqual([
      { p: nameOf(world, LOGS_MONTH), n: 3 },
      { p: LOGS_DEFAULT, n: 1 },
      { p: nameOf(world, SUBJECTS_MONTH), n: 5 },
      { p: SUBJECTS_DEFAULT, n: 1 },
    ]);
  });

  it("the owner's refusals are the trigger's, and the stated limit is pinned: the owner can DISABLE TRIGGER and then change a row (register row 3)", async () => {
    const owner = world.as.migration;
    const before = await state(owner);
    const update = await refused(() => owner.query(`UPDATE ${LOGS} SET action = 'tampered.row'`));
    expect(update.code).toBe("42501");
    expect(update.message).toMatch(
      /^audit rows are append-only: UPDATE on audit\.audit_logs_(\d{6}|default) is refused$/,
    );
    // A TRUNCATE of both tables at once gets past the foreign key, and the TRUNCATE trigger refuses it.
    const both = await refused(() => owner.query(`TRUNCATE ${LOGS}, ${SUBJECTS}`));
    expect(both.code).toBe("42501");
    expect(both.message).toMatch(/^audit rows are append-only: TRUNCATE on audit\.audit_/);
    const cascade = await refused(() => owner.query(`TRUNCATE ${LOGS} CASCADE`));
    expect(cascade.code).toBe("42501");
    expect(await state(owner)).toEqual(before);

    // THE LIMIT (ADR 0010 known gap, R4): the owner disables the trigger, and the update goes through. Rolled back.
    await owner.query("BEGIN");
    try {
      await owner.query(`ALTER TABLE ${LOGS} DISABLE TRIGGER audit_logs_refuse_change`);
      const changed = await owner.query(
        `UPDATE ${LOGS} SET action = 'tampered.row' WHERE id = $1`,
        [world.open.id],
      );
      expect(changed.rowCount).toBe(1);
    } finally {
      await owner.query("ROLLBACK");
    }
    expect(await state(owner)).toEqual(before);
  });

  it("the erasure role deletes one organization's subject row and touches no event (CONTROL for its refusals: its one allowed write)", async () => {
    const before = await state(world.as.migration);
    await world.as.erasure.query("BEGIN");
    try {
      const deleted = await world.as.erasure.query(
        `DELETE FROM ${SUBJECTS} WHERE organization_id = $1 AND audit_log_id = $2`,
        [world.orgA, world.open.id],
      );
      expect(deleted.rowCount).toBe(1);
      const after = await world.as.erasure.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${SUBJECTS}`,
      );
      expect(after.rows[0]!.n).toBe(before.subjects.length - 1);
    } finally {
      await world.as.erasure.query("ROLLBACK");
    }
    expect(await state(world.as.migration)).toEqual(before);
  });
});

describe("the constraints of the two tables", () => {
  const owner = () => world.as.migration;
  const insertLog = (fields: Record<string, unknown>) => {
    const row: Record<string, unknown> = {
      organization_id: world.orgA,
      action: "project.created",
      actor_type: "user",
      actor_user_id: randomUUID(),
      actor_label: null,
      actor_role: "owner",
      target_type: "project",
      metadata: {},
      ...fields,
    };
    const names = Object.keys(row);
    return world.as.runtime.query(
      `INSERT INTO ${LOGS} (${names.join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")})`,
      names.map((name) => (name === "metadata" ? JSON.stringify(row[name]) : row[name])),
    );
  };

  it("a subject that names another organization or another occurred_at than its event is refused (23503); CONTROL: the event's own pair is accepted", async () => {
    const before = await state(owner());
    for (const [label, organization, shift] of [
      ["another organization", world.orgB, "0"],
      ["another occurred_at, one microsecond later", world.orgA, "1 microsecond"],
    ] as const) {
      const failure = await refused(() =>
        world.as.runtime.query(
          `INSERT INTO ${SUBJECTS} (audit_log_id, occurred_at, organization_id, subject_kind, email)
           VALUES ($1, $2::timestamptz + $5::interval, $3, 'target', $4)`,
          [world.open.id, world.open.occurredAt, organization, `${marker()}@example.test`, shift],
        ),
      );
      expect(failure.code, label).toBe("23503");
      expect(failure.message, label).toContain("audit_subjects_event_fk");
    }
    expect(await state(owner())).toEqual(before);
    await world.as.runtime.query("BEGIN");
    try {
      await world.as.runtime.query(
        `INSERT INTO ${SUBJECTS} (audit_log_id, occurred_at, organization_id, subject_kind, email) VALUES ($1, $2, $3, 'target', $4)`,
        [world.open.id, world.open.occurredAt, world.orgA, `${marker()}@example.test`],
      );
    } finally {
      await world.as.runtime.query("ROLLBACK");
    }
  });

  it("the actor CHECK: a user needs a user id and a role and no label, a system actor a slug label and neither (a NULL label is refused too); CONTROL: a valid system actor is accepted", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["a user with no user id", { actor_user_id: null }],
      ["a user with no role", { actor_role: null }],
      ["a user with a label", { actor_label: "stripe-webhook" }],
      [
        "a system actor with no label",
        { actor_type: "system", actor_user_id: null, actor_role: null },
      ],
      [
        "a system actor with a user id",
        { actor_type: "system", actor_label: "stripe-webhook", actor_role: null },
      ],
      [
        "a system actor with a role",
        { actor_type: "system", actor_user_id: null, actor_label: "stripe-webhook" },
      ],
      [
        "a label that is not a slug",
        {
          actor_type: "system",
          actor_user_id: null,
          actor_role: null,
          actor_label: "Stripe Webhook",
        },
      ],
      ["an unknown actor type", { actor_type: "robot" }],
      ["a role outside ROLES", { actor_role: "superadmin" }],
      ["an action that is not entity.action", { action: "created" }],
      ["a target type with a capital", { target_type: "Project" }],
      ["metadata that is an array", { metadata: [] }],
      ["metadata over 2048 bytes", { metadata: { note: "x".repeat(2100) } }],
    ];
    const before = await state(owner());
    for (const [label, fields] of cases) {
      const failure = await refused(() => insertLog(fields));
      expect(failure.code, `${label}: ${failure.message}`).toBe("23514");
    }
    expect(await state(owner())).toEqual(before);
    await world.as.runtime.query("BEGIN");
    try {
      await world.as.runtime.query(
        `INSERT INTO ${LOGS} (organization_id, action, actor_type, actor_label, target_type, metadata)
         VALUES ($1, 'plan.changed', 'system', 'stripe-webhook', 'organization', '{"plan":"pro"}')`,
        [world.orgA],
      );
    } finally {
      await world.as.runtime.query("ROLLBACK");
    }
  });

  it("a subject needs an email or a name, a known kind and bounded lengths (23514)", async () => {
    const cases: Array<[string, string, string | null, string | null]> = [
      ["neither email nor name", "target", null, null],
      ["an unknown kind", "witness", `${marker()}@example.test`, null],
      ["an email over 254 characters", "target", `${"a".repeat(250)}@example.test`, null],
      ["an empty name", "target", null, ""],
    ];
    const before = await state(owner());
    for (const [label, kind, email, name] of cases) {
      const failure = await refused(() =>
        world.as.runtime.query(
          `INSERT INTO ${SUBJECTS} (audit_log_id, occurred_at, organization_id, subject_kind, email, display_name)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [world.open.id, world.open.occurredAt, world.orgA, kind, email, name],
        ),
      );
      expect(failure.code, `${label}: ${failure.message}`).toBe("23514");
    }
    expect(await state(owner())).toEqual(before);
  });

  it("an organization with audit events cannot be deleted (23001, ON DELETE RESTRICT)", async () => {
    const before = await state(owner());
    const failure = await refused(() =>
      owner().query("DELETE FROM public.organizations WHERE id = $1", [world.orgB]),
    );
    // RESTRICT reports restrict_violation (23001); NO ACTION would report 23503.
    expect(failure.code).toBe("23001");
    expect(failure.message).toContain("audit_logs_organization_id_organizations_id_fk");
    expect(await state(owner())).toEqual(before);
  });
});

describe("the trigger refuses even with the privileges deliberately granted (ADR 0010's required test), on a scratch clone", () => {
  let scratch: World;

  beforeAll(async () => {
    scratch = await startWorld(await clones.create());
    for (const relation of RELATIONS) {
      await scratch.as.migration.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ${nameOf(scratch, relation)} TO ${ROLE_NAMES.runtime}, ${ROLE_NAMES.erasure}`,
      );
    }
  }, SLOW.timeout);
  afterAll(() => stopWorld(scratch), 60_000);

  it(
    "the matrix with every privilege granted: every UPDATE, DELETE and TRUNCATE refused by the trigger or the foreign key, except the erasure role's DELETE of subjects; no row changed",
    SLOW,
    async () => {
      const before = await state(scratch.as.migration);
      expect(await mismatches(scratch, ALL_GRANTED)).toEqual([]);
      expect(await state(scratch.as.migration)).toEqual(before);
    },
  );

  it("CONTROL: the same grants on trigger-less copies of the tables let the runtime role update, delete and truncate", async () => {
    const owner = scratch.as.migration;
    await owner.query(`CREATE SCHEMA scratch_audit`);
    try {
      await owner.query(`GRANT USAGE ON SCHEMA scratch_audit TO ${ROLE_NAMES.runtime}`);
      await owner.query(
        `CREATE TABLE scratch_audit.logs (LIKE ${LOGS} INCLUDING DEFAULTS) PARTITION BY RANGE (occurred_at)`,
      );
      await owner.query(
        "CREATE TABLE scratch_audit.logs_default PARTITION OF scratch_audit.logs DEFAULT",
      );
      await owner.query(`INSERT INTO scratch_audit.logs SELECT * FROM ${LOGS}`);
      await owner.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON scratch_audit.logs TO ${ROLE_NAMES.runtime}`,
      );
      const runtime = scratch.as.runtime;
      expect(
        (await runtime.query("UPDATE scratch_audit.logs SET action = 'tampered.row'")).rowCount,
      ).toBe(4);
      expect(
        (await runtime.query("DELETE FROM scratch_audit.logs WHERE id = $1", [scratch.open.id]))
          .rowCount,
      ).toBe(1);
      await runtime.query("TRUNCATE scratch_audit.logs");
      expect(
        (await owner.query<{ n: number }>("SELECT count(*)::int AS n FROM scratch_audit.logs"))
          .rows[0]!.n,
      ).toBe(0);
    } finally {
      await owner.query("DROP SCHEMA scratch_audit CASCADE");
    }
  });

  it("CONTROL: with the subjects trigger disabled for the test, the runtime role's DELETE of a subject goes through, so the trigger is what refused it", async () => {
    const owner = scratch.as.migration;
    await owner.query(`ALTER TABLE ${SUBJECTS} DISABLE TRIGGER audit_subjects_refuse_change`);
    try {
      await scratch.as.runtime.query("BEGIN");
      try {
        const deleted = await scratch.as.runtime.query(
          `DELETE FROM ${SUBJECTS} WHERE audit_log_id = $1`,
          [scratch.open.id],
        );
        expect(deleted.rowCount).toBe(1);
      } finally {
        await scratch.as.runtime.query("ROLLBACK");
      }
    } finally {
      await owner.query(`ALTER TABLE ${SUBJECTS} ENABLE TRIGGER audit_subjects_refuse_change`);
    }
    const back = await refused(() =>
      scratch.as.runtime.query(`DELETE FROM ${SUBJECTS} WHERE audit_log_id = $1`, [
        scratch.open.id,
      ]),
    );
    expect(back.code).toBe("42501");
    expect(back.message).toBe(
      `audit rows are append-only: DELETE on ${nameOf(scratch, SUBJECTS_MONTH)} is refused`,
    );
  });
});
