import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  AuditMaintenanceError,
  auditPartitionStatus,
  createAuditPartitionsAhead,
  maintainAuditPartitions,
  repairAuditDefault,
  type AuditMaintenanceOptions,
} from "../src/audit-maintenance.js";
import { refused } from "./support/failure.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { packageRoot } from "./support/kit.js";
import { runOps } from "./support/ops-cli.js";
import { newOrganization } from "./support/seed.js";

// Audit foundation stop 3: `ops audit-partitions` (packages/db/src/audit-maintenance.ts, register row 29), on clones of
// the template the real `ops migrate` built, which already holds the current month and six ahead (the create-ahead
// of ops migrate). The clock is INJECTED: every test reads the template's first month R from the catalog and runs the
// module at R plus some months, so nothing waits and nothing depends on today's date. Each guarantee has a control.
// "No DELETE" is shown three ways: the module's statements are captured (`onStatement`) and none is a DELETE, the
// module's source holds no DELETE outside its comments, and the append-only trigger refuses any row deletion on the
// audit tables, so a run that succeeded deleted no audit row (the rows that must stay are compared by hash).

const SLOW = { timeout: 120_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);

// ------------------------------------------------------------------------------------------------- months

const toIndex = (label: string) => Number(label.slice(0, 4)) * 12 + Number(label.slice(5, 7)) - 1;
const toLabel = (index: number) =>
  `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
const plus = (label: string, n: number) => toLabel(toIndex(label) + n);
const range = (from: string, to: string) => {
  const out: string[] = [];
  for (let i = toIndex(from); i <= toIndex(to); i += 1) out.push(toLabel(i));
  return out;
};
/** A clock inside the month (the 15th at noon UTC), for the injected `now`. */
const clockAt = (label: string) => new Date(`${label}-15T12:00:00Z`);
const suffix = (label: string) => label.replace("-", "");

// ------------------------------------------------------------------------------------------------- one clone

interface World {
  clone: CloneDatabase;
  owner: pg.Client;
  org: string;
  /** The template's first month partition: the month `ops migrate` ran in. */
  R: string;
  options: (
    extra?: Partial<AuditMaintenanceOptions>,
  ) => AuditMaintenanceOptions & { statements: string[] };
}

async function world(): Promise<World> {
  const clone = await clones.create();
  const owner = await clone.connect("migration");
  await owner.query("SET statement_timeout = '30s'");
  const org = (await newOrganization(owner)).id;
  const { rows } = await owner.query<{ m: string }>(
    `SELECT min(substring(relname FROM '\\d{6}$')) AS m FROM pg_class
      WHERE relnamespace = 'audit'::regnamespace AND relname ~ '^audit_logs_\\d{6}$'`,
  );
  const R = `${rows[0]!.m.slice(0, 4)}-${rows[0]!.m.slice(4)}`;
  return {
    clone,
    owner,
    org,
    R,
    options(extra = {}) {
      const statements: string[] = [];
      return {
        connectionString: clone.url.migration,
        onStatement: (text) => statements.push(text),
        statements,
        ...extra,
      };
    },
  };
}

const done = (w: World | undefined) => w?.owner.end();

/** An event and its actor subject, written by the owner at a chosen time (the runtime role cannot choose one). */
async function event(w: World, label: string, day = 15): Promise<string> {
  const at = `${label}-${String(day).padStart(2, "0")} 08:00:00+00`;
  const { rows } = await w.owner.query<{ id: string; at: string }>(
    `INSERT INTO audit.audit_logs (occurred_at, organization_id, action, actor_type, actor_user_id, actor_role, target_type)
     VALUES ($1, $2, 'project.created', 'user', $3, 'owner', 'project') RETURNING id, occurred_at::text AS at`,
    [at, w.org, randomUUID()],
  );
  await w.owner.query(
    `INSERT INTO audit.audit_subjects (audit_log_id, occurred_at, organization_id, subject_kind, subject_user_id, email)
     VALUES ($1, $2::timestamptz, $3, 'actor', $4, $5)`,
    [
      rows[0]!.id,
      rows[0]!.at,
      w.org,
      randomUUID(),
      `${randomBytes(6).toString("hex")}@example.test`,
    ],
  );
  return rows[0]!.id;
}

/** The month partitions of one parent, as months ("2026-11"), and whether its DEFAULT partition exists. */
async function monthsOf(w: World, table: "audit_logs" | "audit_subjects"): Promise<string[]> {
  const { rows } = await w.owner.query<{ name: string }>(
    `SELECT c.relname::text AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent = $1::regclass AND c.relname ~ '_\\d{6}$' ORDER BY 1`,
    [`audit.${table}`],
  );
  return rows.map(({ name }) => `${name.slice(-6, -2)}-${name.slice(-2)}`);
}

/** Every partition of both parents that lacks its OWN statement-level BEFORE TRUNCATE trigger calling refuse_change. */
async function partitionsWithoutTruncateTrigger(w: World): Promise<string[]> {
  const { rows } = await w.owner.query<{ name: string }>(
    `SELECT c.relname::text AS name
       FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent IN ('audit.audit_logs'::regclass, 'audit.audit_subjects'::regclass)
        AND NOT EXISTS (SELECT 1 FROM pg_trigger t
                         WHERE t.tgrelid = c.oid AND NOT t.tgisinternal AND t.tgparentid = 0
                           AND t.tgtype & 32 <> 0 AND t.tgfoid = 'audit.refuse_change()'::regprocedure)
      ORDER BY 1`,
  );
  return rows.map((row) => row.name);
}

const partitionCount = async (w: World) =>
  (
    await w.owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_inherits
        WHERE inhparent IN ('audit.audit_logs'::regclass, 'audit.audit_subjects'::regclass)`,
    )
  ).rows[0]!.n;

/** Every audit row as text, ordered, hashed: "these rows are unchanged" means an equal hash. */
const rowsHash = async (w: World, where = "true") =>
  (
    await w.owner.query<{ h: string; n: number }>(
      `SELECT md5(coalesce(string_agg(t, '|' ORDER BY t), '')) AS h, count(*)::int AS n FROM (
         SELECT l::text AS t FROM audit.audit_logs l WHERE ${where}
         UNION ALL SELECT s::text FROM audit.audit_subjects s WHERE ${where}) x`,
    )
  ).rows[0]!;

const deletes = (statements: readonly string[]) => statements.filter((s) => /\bDELETE\b/i.test(s));

beforeAll(() => clones.reserve(6, "the sessions of the maintenance tests"));
afterAll(() => clones.finish(), 120_000);

// ------------------------------------------------------------------------------------------------- tests

describe("create-ahead: the current month and six after it, each partition with its own TRUNCATE trigger", () => {
  let w: World;
  beforeAll(async () => (w = await world()), SLOW.timeout);
  afterAll(() => done(w));

  it("the template (built by the real ops migrate) already holds R and six months after it, each with its trigger", async () => {
    expect(await monthsOf(w, "audit_logs")).toEqual(range(w.R, plus(w.R, 6)));
    expect(await monthsOf(w, "audit_subjects")).toEqual(range(w.R, plus(w.R, 6)));
    expect(await partitionsWithoutTruncateTrigger(w)).toEqual([]);
  });

  it(
    "at R+3 it creates R+7 to R+9 on both tables, each with its own TRUNCATE trigger that refuses; headroom 6, no alarm",
    SLOW,
    async () => {
      const options = w.options({ now: clockAt(plus(w.R, 3)) });
      const report = await maintainAuditPartitions(options);
      expect(report.createdMonths).toEqual(range(plus(w.R, 7), plus(w.R, 9)));
      expect(report).toMatchObject({
        headroomMonths: 6,
        alarms: [],
        failures: [],
        skippedMonths: [],
      });
      expect(await monthsOf(w, "audit_logs")).toEqual(range(w.R, plus(w.R, 9)));
      expect(await monthsOf(w, "audit_subjects")).toEqual(range(w.R, plus(w.R, 9)));
      expect(await partitionsWithoutTruncateTrigger(w)).toEqual([]);
      const truncate = await refused(() =>
        w.owner.query(`TRUNCATE audit.audit_subjects_${suffix(plus(w.R, 9))}`),
      );
      expect([truncate.code, truncate.message]).toEqual([
        "42501",
        `audit rows are append-only: TRUNCATE on audit.audit_subjects_${suffix(plus(w.R, 9))} is refused`,
      ]);
      expect(deletes(options.statements)).toEqual([]);
    },
  );

  it(
    "CONTROL, idempotent: a second run at R+3 creates nothing, takes no table lock, and leaves the catalog as it was",
    SLOW,
    async () => {
      const before = await partitionCount(w);
      const options = w.options({ now: clockAt(plus(w.R, 3)) });
      const report = await maintainAuditPartitions(options);
      expect(report).toMatchObject({ createdMonths: [], failures: [], alarms: [] });
      expect(await partitionCount(w)).toBe(before);
      expect(options.statements.filter((s) => s.startsWith("LOCK TABLE"))).toEqual([]);
      expect(options.statements.filter((s) => s.startsWith("CREATE"))).toEqual([]);
    },
  );
});

describe("the alarms: headroom under 3 months, and any row in a DEFAULT partition", () => {
  let w: World;
  beforeAll(async () => (w = await world()), SLOW.timeout);
  afterAll(() => done(w));

  it("status at R+4 sees 2 months ahead and raises the headroom alarm; CONTROL: at R+3 it sees 3 and raises none", async () => {
    const two = await auditPartitionStatus(w.options({ now: clockAt(plus(w.R, 4)) }));
    expect(two).toMatchObject({ headroomMonths: 2, alarms: ["headroom"] });
    const three = await auditPartitionStatus(w.options({ now: clockAt(plus(w.R, 3)) }));
    expect(three).toMatchObject({ headroomMonths: 3, alarms: [] });
  });

  it(
    "a row 9 months ahead lands in the DEFAULT partition and raises the DEFAULT alarm, counts only; CONTROL: none before it",
    SLOW,
    async () => {
      expect(await auditPartitionStatus(w.options({ now: clockAt(w.R) }))).toMatchObject({
        defaultRows: { logs: 0, subjects: 0 },
        alarms: [],
      });
      const id = await event(w, plus(w.R, 9));
      const where = await w.owner.query<{ p: string }>(
        "SELECT tableoid::regclass::text AS p FROM audit.audit_logs WHERE id = $1",
        [id],
      );
      expect(where.rows[0]!.p).toBe("audit.audit_logs_default");
      const status = await auditPartitionStatus(w.options({ now: clockAt(w.R) }));
      expect(status).toMatchObject({ defaultRows: { logs: 1, subjects: 1 }, alarms: ["default"] });
      expect(JSON.stringify(status)).not.toContain(id); // counts, never a row
    },
  );

  it(
    "a run at R+3 skips the month the DEFAULT partition holds (creating it would fail, 23514), creates the others, and reports both",
    SLOW,
    async () => {
      const report = await maintainAuditPartitions(w.options({ now: clockAt(plus(w.R, 3)) }));
      expect(report.createdMonths).toEqual([plus(w.R, 7), plus(w.R, 8)]);
      expect(report.skippedMonths).toEqual([plus(w.R, 9)]);
      expect(report).toMatchObject({ headroomMonths: 5, alarms: ["default"], failures: [] });
    },
  );
});

describe("retention: exactly the expired partitions, subjects before logs, never a DELETE", () => {
  let w: World;
  beforeAll(async () => (w = await world()), SLOW.timeout);
  afterAll(() => done(w));

  it(
    "at R+13 the subjects partition of R is dropped and that of R+1 (the first month kept) stays; no logs partition is expired yet",
    SLOW,
    async () => {
      await event(w, w.R);
      const kept = await event(w, plus(w.R, 1));
      const options = w.options({ now: clockAt(plus(w.R, 13)) });
      const report = await maintainAuditPartitions(options);
      expect(report).toMatchObject({
        droppedSubjectsMonths: [w.R],
        droppedLogsMonths: [],
        failures: [],
      });
      expect((await monthsOf(w, "audit_subjects"))[0]).toBe(plus(w.R, 1));
      expect((await monthsOf(w, "audit_logs"))[0]).toBe(w.R);
      // The event of R keeps its log row (24 months) and has lost its personal details (12 months).
      const left = await w.owner.query<{ logs: number; subjects: number }>(
        `SELECT (SELECT count(*) FROM audit.audit_logs)::int AS logs, (SELECT count(*) FROM audit.audit_subjects)::int AS subjects`,
      );
      expect(left.rows[0]).toEqual({ logs: 2, subjects: 1 });
      expect(
        (await w.owner.query("SELECT 1 FROM audit.audit_subjects WHERE audit_log_id = $1", [kept]))
          .rowCount,
      ).toBe(1);
      expect(deletes(options.statements)).toEqual([]);
    },
  );

  it(
    "at R+25 the subjects partitions R+1 to R+6 go first, then the logs partition of R by DETACH then DROP; R+1's log stays",
    SLOW,
    async () => {
      const logsOfR1 = async () =>
        (
          await w.owner.query<{ h: string; n: number }>(
            `SELECT md5(coalesce(string_agg(l::text, '|' ORDER BY l::text), '')) AS h, count(*)::int AS n
             FROM audit.audit_logs l WHERE occurred_at >= '${plus(w.R, 1)}-01'`,
          )
        ).rows[0]!;
      const keptLogs = await logsOfR1();
      expect(keptLogs.n).toBe(1);
      const options = w.options({ now: clockAt(plus(w.R, 25)) });
      const report = await maintainAuditPartitions(options);
      expect(report).toMatchObject({
        // R+1 to R+6 (from ops migrate) are the expired ones: create-ahead makes the current month and six after it,
        // never the months before, so R+7 to R+12 never existed (the run at R+13 made R+13 to R+19).
        droppedSubjectsMonths: range(plus(w.R, 1), plus(w.R, 6)),
        droppedLogsMonths: [w.R],
        failures: [],
      });
      expect((await monthsOf(w, "audit_logs"))[0]).toBe(plus(w.R, 1));
      expect((await monthsOf(w, "audit_subjects"))[0]).toBe(plus(w.R, 13));
      // The order, read from the statements sent: every subjects DROP before the first logs DETACH, and each logs
      // partition detached before it is dropped (a plain DROP is refused, 2BP01, S11).
      const firstDetach = options.statements.findIndex((s) =>
        s.includes("DETACH PARTITION audit.audit_logs_"),
      );
      const lastSubjectsDrop = options.statements.findLastIndex((s) =>
        s.startsWith("DROP TABLE audit.audit_subjects_"),
      );
      expect(firstDetach).toBeGreaterThan(lastSubjectsDrop);
      expect(options.statements[firstDetach + 1]).toBe(
        `DROP TABLE audit.audit_logs_${suffix(w.R)}`,
      );
      expect(deletes(options.statements)).toEqual([]);
      // The log row of R+1 is byte for byte as it was (R+1's subject row expired with its partition).
      expect(await logsOfR1()).toEqual(keptLogs);
    },
  );

  it(
    "one run that finds a month expired on both tables at once (R+25 on a fresh clone) drops subjects first and succeeds",
    SLOW,
    async () => {
      const fresh = await world();
      try {
        await event(fresh, fresh.R);
        const report = await maintainAuditPartitions(
          fresh.options({ now: clockAt(plus(fresh.R, 25)) }),
        );
        expect(report.failures).toEqual([]);
        expect(report.droppedLogsMonths).toEqual([fresh.R]);
        expect(report.droppedSubjectsMonths).toContain(fresh.R);
      } finally {
        await done(fresh);
      }
    },
  );

  it("the module's source issues no DELETE: the word appears only in its comments", () => {
    const source = readFileSync(path.join(packageRoot, "src", "audit-maintenance.ts"), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(source).toMatch(/DELETE/); // the comments do mention it, so the strip is what makes the next line pass
    expect(code).not.toMatch(/DELETE/i);
  });
});

describe("the built-in check: a logs partition still referenced by a subject row cannot be removed (23503)", () => {
  let w: World;
  beforeAll(async () => (w = await world()), SLOW.timeout);
  afterAll(() => done(w));

  it(
    "with subjects kept 36 months and logs 24, the logs stage at R+25 fails with 23503 and changes nothing; CONTROL: the default policy drops it",
    SLOW,
    async () => {
      await event(w, w.R);
      const logsBefore = await monthsOf(w, "audit_logs");
      const rowsBefore = await rowsHash(w);
      const report = await maintainAuditPartitions(
        w.options({
          now: clockAt(plus(w.R, 25)),
          subjectsRetentionMonths: 36,
          logsRetentionMonths: 24,
        }),
      );
      expect(report.failures).toEqual([{ stage: "logs retention", code: "23503" }]);
      expect(report.droppedLogsMonths).toEqual([]);
      // Nothing of the logs stage happened: R is still attached and every row is there (create-ahead's new months aside).
      const logsAfter = await monthsOf(w, "audit_logs");
      expect(logsAfter.filter((m) => logsBefore.includes(m))).toEqual(logsBefore);
      expect(await rowsHash(w)).toEqual(rowsBefore);
      expect(JSON.stringify(report)).not.toMatch(/Key \(|still referenced/); // the driver's message is not reported
      const control = await maintainAuditPartitions(w.options({ now: clockAt(plus(w.R, 25)) }));
      expect(control.failures).toEqual([]);
      expect(control.droppedLogsMonths).toEqual([w.R]);
    },
  );
});

describe("locks: the lock timeout, the writer's lock order, and two runs at once", () => {
  let w: World;
  beforeAll(async () => (w = await world()), SLOW.timeout);
  afterAll(() => done(w));

  it(
    "an open audit insert makes the run time out (55P03) and change nothing; the writer then finishes; CONTROL: after it commits, the run creates the months",
    SLOW,
    async () => {
      const writer = await w.clone.connect("runtime");
      try {
        await writer.query("BEGIN");
        const { rows } = await writer.query<{ id: string; at: string }>(
          `INSERT INTO audit.audit_logs (organization_id, action, actor_type, actor_user_id, actor_role, target_type)
         VALUES ($1, 'project.created', 'user', $2, 'owner', 'project') RETURNING id, occurred_at::text AS at`,
          [w.org, randomUUID()],
        );
        const before = await partitionCount(w);
        const report = await maintainAuditPartitions(
          w.options({ now: clockAt(plus(w.R, 3)), lockTimeoutMs: 300 }),
        );
        expect(report.failures).toContainEqual({ stage: "create-ahead", code: "55P03" });
        expect(report.createdMonths).toEqual([]);
        expect(await partitionCount(w)).toBe(before);
        // The writer is not a victim: it writes its subject and commits.
        await writer.query(
          `INSERT INTO audit.audit_subjects (audit_log_id, occurred_at, organization_id, subject_kind, email)
         VALUES ($1, $2::timestamptz, $3, 'actor', $4)`,
          [rows[0]!.id, rows[0]!.at, w.org, `${randomBytes(6).toString("hex")}@example.test`],
        );
        await writer.query("COMMIT");
      } finally {
        await writer.end();
      }
      const control = await maintainAuditPartitions(w.options({ now: clockAt(plus(w.R, 3)) }));
      expect(control).toMatchObject({
        createdMonths: range(plus(w.R, 7), plus(w.R, 9)),
        failures: [],
      });
    },
  );

  it(
    "a writer half way through an event and a run at once: the run waits on audit_logs holding nothing, the writer finishes its event, then the run creates its months; no deadlock",
    SLOW,
    async () => {
      const writer = await w.clone.connect("runtime");
      try {
        await writer.query("BEGIN");
        const { rows } = await writer.query<{ id: string; at: string }>(
          `INSERT INTO audit.audit_logs (organization_id, action, actor_type, actor_user_id, actor_role, target_type)
           VALUES ($1, 'project.created', 'user', $2, 'owner', 'project') RETURNING id, occurred_at::text AS at`,
          [w.org, randomUUID()],
        );
        const run = maintainAuditPartitions(
          w.options({ now: clockAt(plus(w.R, 20)), lockTimeoutMs: 10_000 }),
        );
        // Wait until the run is blocked on a lock (on audit_logs, which the writer holds), then let the writer go on.
        for (let i = 0; i < 400; i += 1) {
          const waiting = await w.owner.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
          );
          if (waiting.rows[0]!.n > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        await writer.query(
          `INSERT INTO audit.audit_subjects (audit_log_id, occurred_at, organization_id, subject_kind, email)
           VALUES ($1, $2::timestamptz, $3, 'actor', $4)`,
          [rows[0]!.id, rows[0]!.at, w.org, `${randomBytes(6).toString("hex")}@example.test`],
        );
        await writer.query("COMMIT");
        const report = await run;
        expect(report.failures).toEqual([]);
        expect(report.createdMonths.length).toBeGreaterThan(0);
      } finally {
        await writer.query("ROLLBACK").catch(() => undefined);
        await writer.end();
      }
    },
  );

  it(
    "CONTROL for the lock order: locking audit_subjects BEFORE audit_logs deadlocks with a writer half way through an event (40P01)",
    SLOW,
    async () => {
      const writer = await w.clone.connect("runtime");
      const maintenance = await w.clone.connect("migration");
      try {
        await writer.query("BEGIN");
        const { rows } = await writer.query<{ id: string; at: string }>(
          `INSERT INTO audit.audit_logs (organization_id, action, actor_type, actor_user_id, actor_role, target_type)
         VALUES ($1, 'project.created', 'user', $2, 'owner', 'project') RETURNING id, occurred_at::text AS at`,
          [w.org, randomUUID()],
        );
        await maintenance.query("BEGIN");
        await maintenance.query("SET LOCAL lock_timeout = '10s'");
        await maintenance.query("LOCK TABLE audit.audit_subjects IN ACCESS EXCLUSIVE MODE");
        const second = maintenance.query("LOCK TABLE audit.audit_logs IN ACCESS EXCLUSIVE MODE");
        const subject = writer.query(
          `INSERT INTO audit.audit_subjects (audit_log_id, occurred_at, organization_id, subject_kind, email)
         VALUES ($1, $2::timestamptz, $3, 'actor', $4)`,
          [rows[0]!.id, rows[0]!.at, w.org, `${randomBytes(6).toString("hex")}@example.test`],
        );
        const outcomes = await Promise.allSettled([second, subject]);
        const codes = outcomes.map((o) =>
          o.status === "rejected" ? (o.reason as { code?: string }).code : "ok",
        );
        expect(codes.filter((c) => c === "40P01")).toHaveLength(1); // PostgreSQL broke a deadlock
      } finally {
        await writer.query("ROLLBACK").catch(() => undefined);
        await maintenance.query("ROLLBACK").catch(() => undefined);
        await writer.end();
        await maintenance.end();
      }
    },
  );

  it(
    "a run that finds the advisory lock held waits, and with a short lock timeout fails 55P03 in every stage and changes nothing; CONTROL: once released it runs",
    SLOW,
    async () => {
      const holder = await w.clone.connect("migration");
      try {
        await holder.query("BEGIN");
        await holder.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('saas-platform:audit-partitions', 0))",
        );
        const before = await partitionCount(w);
        const report = await maintainAuditPartitions(
          w.options({ now: clockAt(plus(w.R, 6)), lockTimeoutMs: 300 }),
        );
        expect(report.failures).toEqual([
          { stage: "create-ahead", code: "55P03" },
          { stage: "subjects retention", code: "55P03" },
        ]);
        expect(await partitionCount(w)).toBe(before);
        await holder.query("COMMIT");
      } finally {
        await holder.end();
      }
      const control = await maintainAuditPartitions(w.options({ now: clockAt(plus(w.R, 6)) }));
      expect(control.failures).toEqual([]);
      expect(control.createdMonths.length).toBeGreaterThan(0);
    },
  );

  it(
    "two runs at once, both queued behind a held table lock: the second waits for the first and finds nothing to do; each month is created once",
    SLOW,
    async () => {
      const holder = await w.clone.connect("migration");
      const waiting = async (n: number) => {
        for (let i = 0; i < 200; i += 1) {
          const { rows } = await w.owner.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
          );
          if (rows[0]!.n >= n) return;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        throw new Error(`${n} sessions never waited on a lock`);
      };
      let reports;
      try {
        await holder.query("BEGIN");
        await holder.query("LOCK TABLE audit.audit_logs IN ACCESS EXCLUSIVE MODE");
        const now = clockAt(plus(w.R, 12));
        const runs = [
          maintainAuditPartitions(w.options({ now })),
          maintainAuditPartitions(w.options({ now })),
        ];
        await waiting(2); // one run on the table lock, the other on the advisory lock
        await holder.query("COMMIT");
        reports = await Promise.all(runs);
      } finally {
        await holder.end();
      }
      expect(reports.map((r) => r.failures)).toEqual([[], []]);
      const created = reports.flatMap((r) => r.createdMonths).sort();
      expect(created).toEqual([...new Set(created)]); // no month twice
      expect(reports.map((r) => r.createdMonths.length).sort()).toEqual([0, created.length]);
      const logs = await monthsOf(w, "audit_logs");
      expect(logs).toEqual([...new Set(logs)]);
      // Every month the two runs wanted (R+12 to R+18) is there, each once (later months come from an earlier test).
      expect(logs).toEqual(expect.arrayContaining(range(plus(w.R, 12), plus(w.R, 18))));
    },
  );
});

describe("repair-default: the rows of the DEFAULT partitions moved into their months, in one transaction", () => {
  let w: World;
  beforeAll(async () => (w = await world()), SLOW.timeout);
  afterAll(() => done(w));

  it("refuses when the DEFAULT partitions are empty, and changes nothing", async () => {
    const before = await partitionCount(w);
    const failure = await refused(() => repairAuditDefault(w.options({ now: clockAt(w.R) })));
    expect(failure.message).toBe("the DEFAULT partitions hold no row: there is nothing to repair");
    expect(await partitionCount(w)).toBe(before);
    await expect(repairAuditDefault(w.options({ now: clockAt(w.R) }))).rejects.toBeInstanceOf(
      AuditMaintenanceError,
    );
  });

  it(
    "moves rows of R+9 and R+10 into new month partitions, with their triggers, no DELETE, no copy left anywhere, every row unchanged",
    SLOW,
    async () => {
      const a = await event(w, plus(w.R, 9));
      const b = await event(w, plus(w.R, 10), 3);
      const before = await rowsHash(w);
      const options = w.options({ now: clockAt(w.R) });
      const report = await repairAuditDefault(options);
      expect(report).toEqual({
        movedLogs: 2,
        movedSubjects: 2,
        createdMonths: [plus(w.R, 9), plus(w.R, 10)],
      });
      const homes = await w.owner.query<{ p: string }>(
        `SELECT tableoid::regclass::text AS p FROM audit.audit_logs WHERE id IN ($1, $2)
       UNION ALL SELECT tableoid::regclass::text FROM audit.audit_subjects WHERE audit_log_id IN ($1, $2) ORDER BY 1`,
        [a, b],
      );
      expect(homes.rows.map((r) => r.p)).toEqual(
        [
          `audit.audit_logs_${suffix(plus(w.R, 10))}`,
          `audit.audit_logs_${suffix(plus(w.R, 9))}`,
          `audit.audit_subjects_${suffix(plus(w.R, 10))}`,
          `audit.audit_subjects_${suffix(plus(w.R, 9))}`,
        ].sort(),
      );
      expect(await rowsHash(w)).toEqual(before);
      expect(await partitionsWithoutTruncateTrigger(w)).toEqual([]);
      expect(
        (
          await w.owner.query(
            "SELECT 1 FROM pg_class WHERE relname IN ('audit_logs_default', 'audit_subjects_default')",
          )
        ).rowCount,
      ).toBe(2);
      const copies = await w.owner.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE 'audit\\_repair\\_%'",
      );
      expect(copies.rows[0]!.n).toBe(0);
      expect(deletes(options.statements)).toEqual([]);
      expect(options.statements.filter((s) => s.startsWith("CREATE TEMPORARY TABLE"))).toHaveLength(
        2,
      );
      expect(await auditPartitionStatus(w.options({ now: clockAt(w.R) }))).toMatchObject({
        defaultRows: { logs: 0, subjects: 0 },
        alarms: [],
      });
    },
  );
});

describe("the TEMPORARY privilege that the repair needs (the owner's decision of stop 1)", () => {
  let w: World;
  beforeAll(async () => (w = await world()), SLOW.timeout);
  afterAll(() => done(w));

  it("the migration role can create a temporary table; CONTROL: the runtime role cannot (42501)", async () => {
    await w.owner.query("BEGIN");
    await w.owner.query("CREATE TEMPORARY TABLE probe_temp ON COMMIT DROP AS SELECT 1 AS x");
    await w.owner.query("COMMIT");
    const runtime = await w.clone.connect("runtime");
    try {
      const failure = await refused(() =>
        runtime.query("CREATE TEMPORARY TABLE probe_temp (x int)"),
      );
      expect(failure.code).toBe("42501");
    } finally {
      await runtime.end();
    }
  });
});

describe("the real command, as a child process: counts only, exit codes, and create-ahead from ops migrate", () => {
  let w: World;
  beforeAll(async () => (w = await world()), SLOW.timeout);
  afterAll(() => done(w));
  const ops = (...args: string[]) =>
    runOps(["audit-partitions", ...args], { MIGRATION_DATABASE_URL: w.clone.url.migration });

  it(
    "status with a row in a DEFAULT partition: exit 1, the DEFAULT alarm, counts only (no id, no address); repair-default then run: exit 0",
    SLOW,
    async () => {
      const marker = `${randomBytes(8).toString("hex")}@example.test`;
      const { rows } = await w.owner.query<{ id: string; at: string }>(
        `INSERT INTO audit.audit_logs (occurred_at, organization_id, action, actor_type, actor_user_id, actor_role, target_type)
       VALUES ($1, $2, 'project.created', 'user', $3, 'owner', 'project') RETURNING id, occurred_at::text AS at`,
        [`${plus(w.R, 9)}-15 08:00:00+00`, w.org, randomUUID()],
      );
      await w.owner.query(
        `INSERT INTO audit.audit_subjects (audit_log_id, occurred_at, organization_id, subject_kind, email)
       VALUES ($1, $2::timestamptz, $3, 'actor', $4)`,
        [rows[0]!.id, rows[0]!.at, w.org, marker],
      );
      const status = await ops("status");
      const all = `${status.stdout}${status.stderr}`;
      expect(status.code, all).toBe(1);
      expect(status.stdout).toContain(
        "the DEFAULT partitions hold 1 audit_logs row(s) and 1 audit_subjects row(s).",
      );
      expect(status.stderr).toContain("ALARM DEFAULT");
      for (const value of [marker, rows[0]!.id, w.org]) expect(all).not.toContain(value);

      const repair = await ops("repair-default");
      expect(repair.code, repair.stderr).toBe(0);
      expect(repair.stdout).toContain(
        `repaired: 1 audit_logs row(s) and 1 audit_subjects row(s) moved out of the DEFAULT partitions, into the month(s) ${plus(w.R, 9)}.`,
      );
      expect(`${repair.stdout}${repair.stderr}`).not.toContain(marker);

      const run = await ops();
      expect(run.code, `${run.stdout}${run.stderr}`).toBe(0);
      expect(run.stdout).toContain("headroom");
      expect(run.stderr).toBe("");
    },
  );

  it(
    "a wrong subcommand exits 64 and changes nothing; repair-default on empty DEFAULT partitions exits 1",
    SLOW,
    async () => {
      const before = await partitionCount(w);
      const wrong = await ops("drop-everything");
      expect(wrong.code).toBe(64);
      const empty = await ops("repair-default");
      expect(empty.code).toBe(1);
      expect(empty.stderr).toContain("there is nothing to repair");
      expect(await partitionCount(w)).toBe(before);
    },
  );

  it(
    "the create-ahead of ops migrate is the module's: called on a fresh month it creates exactly the missing ones",
    SLOW,
    async () => {
      const report = await createAuditPartitionsAhead(w.options({ now: clockAt(plus(w.R, 8)) }));
      // It wants R+8 to R+14; R+9 came from the repair above, so R+8 and R+10 to R+14 are the missing ones.
      expect(report).toEqual({
        createdMonths: [plus(w.R, 8), ...range(plus(w.R, 10), plus(w.R, 14))],
        skippedMonths: [],
      });
    },
  );
});
