import pg from "pg";

// The audit partition maintenance (ADR 0010 and its amendments of 2026-11-13, decisions D6 and D10; register rows 2
// and 29). It follows S11 (test/audit-partitioning.test.ts) and the owner's option A:
//   - create-ahead: the current UTC month and `monthsAhead` after it, for both tables, each new partition with its
//     own statement-level TRUNCATE trigger (a statement trigger is not cloned to partitions, assumption 34);
//   - retention: subjects partitions older than 12 months are DROPPED directly (nothing references them), then logs
//     partitions older than 24 months are DETACHED and DROPPED in one transaction; a logs partition that a subject
//     row still references is refused by PostgreSQL (23503) and the transaction changes nothing (the built-in check);
//   - the report: headroom (whole months after the current one, present on both tables) and the rows held by the
//     DEFAULT partitions, with an alarm under 3 months of headroom and on any DEFAULT row;
//   - the DEFAULT repair: one transaction, copies only in TEMPORARY ... ON COMMIT DROP tables, no DELETE.
//
// Every change runs inside an explicit transaction that sets `lock_timeout` with SET LOCAL (never in one query with
// other statements: a SET sent with a failing statement is rolled back with it, S11), then takes a TRANSACTION-level
// advisory lock, so two runs at once queue: the second waits for the first, bounded by the lock timeout, and then
// either finds nothing left to do or fails with 55P03 having changed nothing. Only when there is work does a
// transaction lock the two parents, in the order the audit writer takes them (audit_logs, then audit_subjects), so
// a writer half way through an event can make maintenance wait or time out but never deadlock with it (note N267).
//
// Partition names and bounds are SQL text (DDL takes no bind parameters): they are built here from a validated year
// and month and checked against a strict pattern, never from input. The module issues no DELETE (a scan and the
// captured statements prove it), reports counts, months and SQLSTATEs only, never a row or a driver message (a 23503
// message carries key values), and reads no environment variable: the caller passes the connection string.

/** The demo defaults of decision D10 (ADR 0010): configurable here, not a legal claim. */
export const AUDIT_PARTITION_POLICY = {
  monthsAhead: 6,
  headroomAlarmBelow: 3,
  subjectsRetentionMonths: 12,
  logsRetentionMonths: 24,
  lockTimeoutMs: 5000,
} as const;

const TABLES = ["audit_logs", "audit_subjects"] as const;
type Table = (typeof TABLES)[number];
const LOCK_KEY = "saas-platform:audit-partitions";
const PARTITION_NAME = /^audit_(logs|subjects)_(\d{4})(\d{2})$/;

export interface AuditMaintenanceOptions {
  /** A connection string for the migration role, the owner of the audit tables. The caller reads it. */
  connectionString: string;
  /** The clock: its UTC month is "the current month". Tests inject it; the commands pass nothing. */
  now?: Date;
  monthsAhead?: number;
  headroomAlarmBelow?: number;
  subjectsRetentionMonths?: number;
  logsRetentionMonths?: number;
  lockTimeoutMs?: number;
  /** Sees every SQL text the module sends, before it is sent (the tests capture it to show no DELETE is issued). */
  onStatement?: (text: string) => void;
}

/** A refusal of the module itself (a wrong option, an unexpected partition, nothing to repair). */
export class AuditMaintenanceError extends Error {
  override name = "AuditMaintenanceError";
}

/** A stage that failed: its name and the SQLSTATE only, so no value from a row reaches the output. */
export interface StageFailure {
  stage: "create-ahead" | "subjects retention" | "logs retention";
  code: string;
}

export interface AuditPartitionStatus {
  /** "2026-11": the UTC month of the clock. */
  currentMonth: string;
  /** Whole months after the current one that have a partition on BOTH tables, counted without a gap. */
  headroomMonths: number;
  defaultRows: { logs: number; subjects: number };
  /** "headroom" when headroomMonths is under the alarm, "default" when a DEFAULT partition holds a row. */
  alarms: Array<"headroom" | "default">;
}

export interface AuditPartitionReport extends AuditPartitionStatus {
  /** The months created, on both tables ("2026-11"). */
  createdMonths: string[];
  /** Months not created because a DEFAULT partition holds rows of that month (creating it would fail, 23514). */
  skippedMonths: string[];
  droppedSubjectsMonths: string[];
  droppedLogsMonths: string[];
  failures: StageFailure[];
}

export interface AuditRepairReport {
  movedLogs: number;
  movedSubjects: number;
  /** The months whose partitions the repair created to receive the rows. */
  createdMonths: string[];
}

// ---------------------------------------------------------------------------------------------------- months

interface Month {
  year: number;
  /** 1 to 12. */
  month: number;
}

const toIndex = (m: Month) => m.year * 12 + (m.month - 1);
const fromIndex = (i: number): Month => ({ year: Math.floor(i / 12), month: (i % 12) + 1 });
const addMonths = (m: Month, n: number) => fromIndex(toIndex(m) + n);
const two = (n: number) => String(n).padStart(2, "0");
const label = (m: Month) => `${m.year}-${two(m.month)}`;
/** The first instant of the month, as the bound text PostgreSQL prints in UTC. */
const startOf = (m: Month) => `${m.year}-${two(m.month)}-01 00:00:00+00`;

function validMonth(m: Month): Month {
  if (!Number.isInteger(m.year) || m.year < 2000 || m.year > 9999) {
    throw new AuditMaintenanceError("the clock's year is outside 2000 to 9999");
  }
  if (!Number.isInteger(m.month) || m.month < 1 || m.month > 12) {
    throw new AuditMaintenanceError("not a month");
  }
  return m;
}

function monthOf(now: Date): Month {
  if (Number.isNaN(now.getTime())) throw new AuditMaintenanceError("the clock is not a date");
  return validMonth({ year: now.getUTCFullYear(), month: now.getUTCMonth() + 1 });
}

/** The partition's name: only ever made here, from a validated month, and checked against the pattern. */
function partitionName(table: Table, m: Month): string {
  const name = `${table}_${validMonth(m).year}${two(m.month)}`;
  if (!PARTITION_NAME.test(name))
    throw new AuditMaintenanceError("a partition name failed its pattern");
  return name;
}

const boundOf = (m: Month) =>
  `FOR VALUES FROM ('${startOf(m)}') TO ('${startOf(addMonths(m, 1))}')`;

function positive(name: string, value: number, min: number, max = 1200): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new AuditMaintenanceError(`${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

interface Settings {
  now: Month;
  monthsAhead: number;
  headroomAlarmBelow: number;
  subjectsRetentionMonths: number;
  logsRetentionMonths: number;
  lockTimeoutMs: number;
}

function settingsOf(options: AuditMaintenanceOptions): Settings {
  const p = AUDIT_PARTITION_POLICY;
  return {
    now: monthOf(options.now ?? new Date()),
    monthsAhead: positive("monthsAhead", options.monthsAhead ?? p.monthsAhead, 0),
    headroomAlarmBelow: positive(
      "headroomAlarmBelow",
      options.headroomAlarmBelow ?? p.headroomAlarmBelow,
      0,
    ),
    subjectsRetentionMonths: positive(
      "subjectsRetentionMonths",
      options.subjectsRetentionMonths ?? p.subjectsRetentionMonths,
      1,
    ),
    logsRetentionMonths: positive(
      "logsRetentionMonths",
      options.logsRetentionMonths ?? p.logsRetentionMonths,
      1,
    ),
    lockTimeoutMs: positive("lockTimeoutMs", options.lockTimeoutMs ?? p.lockTimeoutMs, 1, 600_000),
  };
}

// ---------------------------------------------------------------------------------------------------- sessions

interface Session {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<R[]>;
}

async function withSession<T>(
  options: AuditMaintenanceOptions,
  work: (s: Session) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({ connectionString: options.connectionString });
  await client.connect();
  try {
    return await work({
      async query<R extends pg.QueryResultRow>(text: string, values?: unknown[]) {
        options.onStatement?.(text);
        return (await client.query<R>(text, values)).rows;
      },
    });
  } finally {
    await client.end();
  }
}

/**
 * One explicit transaction: the lock timeout and the time zone with SET LOCAL, each its own statement, then the
 * transaction-level advisory lock that makes two runs queue. Any error rolls everything back.
 */
async function inTransaction<T>(
  s: Session,
  settings: Settings,
  work: () => Promise<T>,
): Promise<T> {
  await s.query("BEGIN");
  try {
    await s.query(`SET LOCAL lock_timeout = '${settings.lockTimeoutMs}ms'`);
    await s.query("SET LOCAL TimeZone = 'UTC'");
    await s.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [LOCK_KEY]);
    const result = await work();
    await s.query("COMMIT");
    return result;
  } catch (error) {
    await s.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

/** Both parents, in the order the audit writer takes them: a writer half way through an event cannot deadlock with this. */
const lockParents = (s: Session) =>
  s.query("LOCK TABLE audit.audit_logs, audit.audit_subjects IN ACCESS EXCLUSIVE MODE");

// ---------------------------------------------------------------------------------------------------- catalog

interface Partitions {
  /** Month index to month, per table. */
  months: Record<Table, Map<number, Month>>;
  hasDefault: Record<Table, boolean>;
}

/** The partitions of both parents, each checked: a dated one must have exactly its month's bounds. Needs TimeZone UTC. */
async function readPartitions(s: Session): Promise<Partitions> {
  const rows = await s.query<{ parent: Table; name: string; bound: string }>(
    `SELECT p.relname::text AS parent, c.relname::text AS name, pg_get_expr(c.relpartbound, c.oid) AS bound
       FROM pg_inherits i
       JOIN pg_class c ON c.oid = i.inhrelid
       JOIN pg_class p ON p.oid = i.inhparent
       JOIN pg_namespace n ON n.oid = p.relnamespace
      WHERE n.nspname = 'audit' AND p.relname IN ('audit_logs', 'audit_subjects')`,
  );
  const result: Partitions = {
    months: { audit_logs: new Map(), audit_subjects: new Map() },
    hasDefault: { audit_logs: false, audit_subjects: false },
  };
  for (const { parent, name, bound } of rows) {
    if (name === `${parent}_default` && bound === "DEFAULT") {
      result.hasDefault[parent] = true;
      continue;
    }
    const match = PARTITION_NAME.exec(name);
    const m = match ? { year: Number(match[2]), month: Number(match[3]) } : undefined;
    if (!m || !name.startsWith(`${parent}_`) || bound !== boundOf(validMonth(m))) {
      throw new AuditMaintenanceError(
        `${parent} has a partition this command did not make (${name}); nothing was changed`,
      );
    }
    result.months[parent].set(toIndex(m), m);
  }
  return result;
}

/** The report, read in a short read-only transaction of its own (the time zone set LOCAL to it), with no lock taken. */
async function readStatus(s: Session, settings: Settings): Promise<AuditPartitionStatus> {
  await s.query("BEGIN READ ONLY");
  try {
    await s.query("SET LOCAL TimeZone = 'UTC'");
    const status = await readStatusInTransaction(s, settings);
    await s.query("COMMIT");
    return status;
  } catch (error) {
    await s.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function readStatusInTransaction(
  s: Session,
  settings: Settings,
): Promise<AuditPartitionStatus> {
  const partitions = await readPartitions(s);
  let headroom = 0;
  for (let ahead = 1; ahead <= 1200; ahead += 1) {
    const i = toIndex(settings.now) + ahead;
    if (!partitions.months.audit_logs.has(i) || !partitions.months.audit_subjects.has(i)) break;
    headroom = ahead;
  }
  const [counts] = await s.query<{ logs: number; subjects: number }>(
    `SELECT (SELECT count(*) FROM audit.audit_logs_default)::int AS logs,
            (SELECT count(*) FROM audit.audit_subjects_default)::int AS subjects`,
  );
  const defaultRows = { logs: counts!.logs, subjects: counts!.subjects };
  const alarms: AuditPartitionStatus["alarms"] = [];
  if (headroom < settings.headroomAlarmBelow) alarms.push("headroom");
  if (defaultRows.logs > 0 || defaultRows.subjects > 0) alarms.push("default");
  return { currentMonth: label(settings.now), headroomMonths: headroom, defaultRows, alarms };
}

// ---------------------------------------------------------------------------------------------------- changes

async function createMonth(s: Session, table: Table, m: Month): Promise<void> {
  const name = partitionName(table, m);
  await s.query(`CREATE TABLE audit.${name} PARTITION OF audit.${table} ${boundOf(m)}`);
  // Statement triggers are not cloned to partitions (S11, 34a): every partition gets its own.
  await s.query(
    `CREATE TRIGGER ${name}_refuse_truncate BEFORE TRUNCATE ON audit.${name} FOR EACH STATEMENT EXECUTE FUNCTION audit.refuse_change()`,
  );
}

/** Does a DEFAULT partition hold a row of this month? Then the month cannot be created (23514) until a repair. */
async function defaultHoldsMonth(s: Session, m: Month): Promise<boolean> {
  const [row] = await s.query<{ held: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM audit.audit_logs_default WHERE occurred_at >= $1::timestamptz AND occurred_at < $2::timestamptz)
         OR EXISTS (SELECT 1 FROM audit.audit_subjects_default WHERE occurred_at >= $1::timestamptz AND occurred_at < $2::timestamptz) AS held`,
    [startOf(m), startOf(addMonths(m, 1))],
  );
  return row!.held;
}

async function createAhead(
  s: Session,
  settings: Settings,
): Promise<{ created: string[]; skipped: string[] }> {
  return inTransaction(s, settings, async () => {
    const partitions = await readPartitions(s);
    const wanted: Month[] = [];
    for (let ahead = 0; ahead <= settings.monthsAhead; ahead += 1)
      wanted.push(addMonths(settings.now, ahead));
    const missing = wanted.filter(
      (m) =>
        !partitions.months.audit_logs.has(toIndex(m)) ||
        !partitions.months.audit_subjects.has(toIndex(m)),
    );
    const created: string[] = [];
    const skipped: string[] = [];
    if (missing.length === 0) return { created, skipped };
    await lockParents(s);
    for (const m of missing) {
      if (await defaultHoldsMonth(s, m)) {
        skipped.push(label(m));
        continue;
      }
      for (const table of TABLES) {
        if (!partitions.months[table].has(toIndex(m))) await createMonth(s, table, m);
      }
      created.push(label(m));
    }
    return { created, skipped };
  });
}

/** The months of `table` whose whole partition lies before the first day of (current month - retention). */
function expired(
  partitions: Partitions,
  table: Table,
  settings: Settings,
  retentionMonths: number,
): Month[] {
  const cutoff = toIndex(settings.now) - retentionMonths; // the first month that is KEPT
  return [...partitions.months[table].entries()]
    .filter(([index]) => index < cutoff)
    .sort(([a], [b]) => a - b)
    .map(([, m]) => m);
}

async function dropExpiredSubjects(s: Session, settings: Settings): Promise<string[]> {
  return inTransaction(s, settings, async () => {
    const months = expired(
      await readPartitions(s),
      "audit_subjects",
      settings,
      settings.subjectsRetentionMonths,
    );
    if (months.length === 0) return [];
    await lockParents(s);
    // Nothing references a subjects partition, so it is dropped directly.
    for (const m of months) await s.query(`DROP TABLE audit.${partitionName("audit_subjects", m)}`);
    return months.map(label);
  });
}

async function dropExpiredLogs(s: Session, settings: Settings): Promise<string[]> {
  return inTransaction(s, settings, async () => {
    const months = expired(
      await readPartitions(s),
      "audit_logs",
      settings,
      settings.logsRetentionMonths,
    );
    if (months.length === 0) return [];
    await lockParents(s);
    for (const m of months) {
      const name = partitionName("audit_logs", m);
      // A plain DROP is refused while the foreign key exists (2BP01, S11); DETACH is refused (23503) while any
      // subject row still references the partition, which rolls back this whole transaction.
      await s.query(`ALTER TABLE audit.audit_logs DETACH PARTITION audit.${name}`);
      await s.query(`DROP TABLE audit.${name}`);
    }
    return months.map(label);
  });
}

function stageFailure(stage: StageFailure["stage"], error: unknown): StageFailure {
  const code = (error as { code?: unknown }).code;
  if (typeof code !== "string") throw error; // not a database refusal: a bug, let it surface
  return { stage, code };
}

// ---------------------------------------------------------------------------------------------------- entry points

/** `ops audit-partitions`: create ahead, drop what has expired (subjects first), then report. */
export async function maintainAuditPartitions(
  options: AuditMaintenanceOptions,
): Promise<AuditPartitionReport> {
  const settings = settingsOf(options);
  return withSession(options, async (s) => {
    const failures: StageFailure[] = [];
    let ahead = { created: [] as string[], skipped: [] as string[] };
    let droppedSubjects: string[] = [];
    let droppedLogs: string[] = [];
    try {
      ahead = await createAhead(s, settings);
    } catch (error) {
      failures.push(stageFailure("create-ahead", error));
    }
    try {
      droppedSubjects = await dropExpiredSubjects(s, settings);
    } catch (error) {
      failures.push(stageFailure("subjects retention", error));
    }
    // Logs only after subjects, and only if the subjects stage did not fail.
    if (!failures.some((f) => f.stage === "subjects retention")) {
      try {
        droppedLogs = await dropExpiredLogs(s, settings);
      } catch (error) {
        failures.push(stageFailure("logs retention", error));
      }
    }
    const status = await readStatus(s, settings);
    return {
      ...status,
      createdMonths: ahead.created,
      skippedMonths: ahead.skipped,
      droppedSubjectsMonths: droppedSubjects,
      droppedLogsMonths: droppedLogs,
      failures,
    };
  });
}

/** The create-ahead part alone, which `ops migrate` runs on every deploy. */
export async function createAuditPartitionsAhead(
  options: AuditMaintenanceOptions,
): Promise<{ createdMonths: string[]; skippedMonths: string[] }> {
  const settings = settingsOf(options);
  return withSession(options, async (s) => {
    const { created, skipped } = await createAhead(s, settings);
    return { createdMonths: created, skippedMonths: skipped };
  });
}

/** `ops audit-partitions status`: the report alone. Changes nothing and takes no lock. */
export async function auditPartitionStatus(
  options: AuditMaintenanceOptions,
): Promise<AuditPartitionStatus> {
  const settings = settingsOf(options);
  return withSession(options, (s) => readStatus(s, settings));
}

/**
 * `ops audit-partitions repair-default`: the rows of the DEFAULT partitions moved into their months, in ONE
 * transaction (S11, option A): copy both DEFAULT partitions into TEMPORARY ... ON COMMIT DROP tables, drop the subjects
 * DEFAULT partition, detach and drop the logs one, create the rows' months and new DEFAULT partitions (each with its
 * TRUNCATE trigger), and insert the rows back through the parents. No DELETE. It refuses to run when both DEFAULT
 * partitions are empty. Needs TEMPORARY on the database for the migration role (`ops bootstrap` grants it).
 */
export async function repairAuditDefault(
  options: AuditMaintenanceOptions,
): Promise<AuditRepairReport> {
  const settings = settingsOf(options);
  return withSession(options, (s) =>
    inTransaction(s, settings, async () => {
      await lockParents(s);
      const partitions = await readPartitions(s);
      if (!partitions.hasDefault.audit_logs || !partitions.hasDefault.audit_subjects) {
        throw new AuditMaintenanceError("a DEFAULT partition is missing; nothing was changed");
      }
      const [before] = await s.query<{ logs: number; subjects: number }>(
        `SELECT (SELECT count(*) FROM audit.audit_logs_default)::int AS logs,
                (SELECT count(*) FROM audit.audit_subjects_default)::int AS subjects`,
      );
      if (before!.logs === 0 && before!.subjects === 0) {
        throw new AuditMaintenanceError(
          "the DEFAULT partitions hold no row: there is nothing to repair",
        );
      }
      await s.query(
        "CREATE TEMPORARY TABLE audit_repair_logs ON COMMIT DROP AS SELECT * FROM audit.audit_logs_default",
      );
      await s.query(
        "CREATE TEMPORARY TABLE audit_repair_subjects ON COMMIT DROP AS SELECT * FROM audit.audit_subjects_default",
      );
      await s.query("DROP TABLE audit.audit_subjects_default");
      await s.query("ALTER TABLE audit.audit_logs DETACH PARTITION audit.audit_logs_default");
      await s.query("DROP TABLE audit.audit_logs_default");
      const monthRows = await s.query<{ y: number; m: number }>(
        `SELECT DISTINCT extract(year FROM occurred_at)::int AS y, extract(month FROM occurred_at)::int AS m
           FROM (SELECT occurred_at FROM audit_repair_logs UNION ALL SELECT occurred_at FROM audit_repair_subjects) t
          ORDER BY 1, 2`,
      );
      const createdMonths: string[] = [];
      for (const { y, m } of monthRows) {
        const month = validMonth({ year: y, month: m });
        for (const table of TABLES) {
          if (!partitions.months[table].has(toIndex(month))) await createMonth(s, table, month);
        }
        createdMonths.push(label(month));
      }
      for (const table of TABLES) {
        await s.query(`CREATE TABLE audit.${table}_default PARTITION OF audit.${table} DEFAULT`);
        await s.query(
          `CREATE TRIGGER ${table}_default_refuse_truncate BEFORE TRUNCATE ON audit.${table}_default FOR EACH STATEMENT EXECUTE FUNCTION audit.refuse_change()`,
        );
      }
      await s.query("INSERT INTO audit.audit_logs SELECT * FROM audit_repair_logs");
      await s.query("INSERT INTO audit.audit_subjects SELECT * FROM audit_repair_subjects");
      const [after] = await s.query<{ logs: number; subjects: number; left: number }>(
        `SELECT (SELECT count(*) FROM audit_repair_logs)::int AS logs,
                (SELECT count(*) FROM audit_repair_subjects)::int AS subjects,
                ((SELECT count(*) FROM audit.audit_logs_default) + (SELECT count(*) FROM audit.audit_subjects_default))::int AS left`,
      );
      if (
        after!.logs !== before!.logs ||
        after!.subjects !== before!.subjects ||
        after!.left !== 0
      ) {
        throw new AuditMaintenanceError("the repair's counts do not add up; nothing was changed");
      }
      return { movedLogs: before!.logs, movedSubjects: before!.subjects, createdMonths };
    }),
  );
}
