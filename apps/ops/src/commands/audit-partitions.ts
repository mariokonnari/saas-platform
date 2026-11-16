import {
  AuditMaintenanceError,
  auditPartitionStatus,
  maintainAuditPartitions,
  repairAuditDefault,
  ROLE_NAMES,
  type AuditPartitionStatus,
} from "@saas/db/ops";
import { EnvError, loadMigrationEnv } from "../env.js";
import { EXIT_CONFIG, EXIT_FAILURE, EXIT_OK, EXIT_USAGE, type CommandContext } from "../io.js";
import { describeFailure, secretsOf } from "./safe.js";

export interface AuditPartitionsDeps {
  maintainAuditPartitions: typeof maintainAuditPartitions;
  auditPartitionStatus: typeof auditPartitionStatus;
  repairAuditDefault: typeof repairAuditDefault;
  /** The clock. The command passes the real one; tests inject theirs. */
  now: () => Date;
}

const DEFAULT_DEPS: AuditPartitionsDeps = {
  maintainAuditPartitions,
  auditPartitionStatus,
  repairAuditDefault,
  now: () => new Date(),
};

const NAME = "ops audit-partitions";
const SUBCOMMANDS = ["run", "status", "repair-default"] as const;
type Subcommand = (typeof SUBCOMMANDS)[number];

/** The lines of the report that every subcommand prints: counts and months only, never a row. */
function statusLines(status: AuditPartitionStatus): { out: string[]; alarms: string[] } {
  const out = [
    `${NAME}: the current month is ${status.currentMonth}; headroom ${status.headroomMonths} month(s) ahead on both tables.`,
    `${NAME}: the DEFAULT partitions hold ${status.defaultRows.logs} audit_logs row(s) and ${status.defaultRows.subjects} audit_subjects row(s).`,
  ];
  const alarms: string[] = [];
  if (status.alarms.includes("headroom")) {
    alarms.push(
      `${NAME}: ALARM headroom: fewer than 3 months of partitions ahead. Run the command, and find out why it did not run or could not create them.`,
    );
  }
  if (status.alarms.includes("default")) {
    alarms.push(
      `${NAME}: ALARM DEFAULT: a DEFAULT partition holds rows, so a month was missing when they were written. Move them with \`${NAME} repair-default\`.`,
    );
  }
  return { out, alarms };
}

const months = (list: readonly string[]) => (list.length === 0 ? "none" : list.join(", "));

/**
 * `ops audit-partitions [run | status | repair-default]` (ADR 0010 and its amendments, decision D6), under the
 * migration role, which owns the audit tables. It reads only `MIGRATION_DATABASE_URL`.
 *   run (the default): create the current month and six ahead, drop expired partitions (subjects, then logs by
 *     detach-then-drop), report. Exit 1 on any alarm or failed stage, so a scheduler sees it.
 *   status: the report alone; changes nothing.
 *   repair-default: move the rows of the DEFAULT partitions into their months; refuses when they are empty.
 * It prints counts and months only, never a row, a key value or a driver message (a 23503 message carries keys).
 */
export async function runAuditPartitions(
  { io, env, args = [] }: CommandContext,
  deps: AuditPartitionsDeps = DEFAULT_DEPS,
): Promise<number> {
  const [requested = "run", ...extra] = args;
  if (!(SUBCOMMANDS as readonly string[]).includes(requested) || extra.length > 0) {
    io.err(
      `${NAME}: expected one of ${SUBCOMMANDS.join(", ")}, or nothing (run). Nothing was changed.`,
    );
    return EXIT_USAGE;
  }
  const subcommand = requested as Subcommand;

  let config;
  try {
    config = loadMigrationEnv(env);
  } catch (error) {
    if (error instanceof EnvError) {
      io.err(`${NAME}: ${error.message}`);
      return EXIT_CONFIG;
    }
    throw error;
  }
  const secrets = secretsOf(config, ["MIGRATION_DATABASE_URL"]);
  const user = decodeURIComponent(new URL(config.MIGRATION_DATABASE_URL).username);
  if (user !== ROLE_NAMES.migration) {
    io.err(
      `${NAME}: MIGRATION_DATABASE_URL must use the user ${ROLE_NAMES.migration} (the owner of the audit tables). Nothing was changed.`,
    );
    return EXIT_CONFIG;
  }
  const options = { connectionString: config.MIGRATION_DATABASE_URL, now: deps.now() };

  try {
    if (subcommand === "status") {
      const { out, alarms } = statusLines(await deps.auditPartitionStatus(options));
      out.forEach((line) => io.out(line));
      alarms.forEach((line) => io.err(line));
      return alarms.length > 0 ? EXIT_FAILURE : EXIT_OK;
    }
    if (subcommand === "repair-default") {
      const repaired = await deps.repairAuditDefault(options);
      io.out(
        `${NAME}: repaired: ${repaired.movedLogs} audit_logs row(s) and ${repaired.movedSubjects} audit_subjects row(s) moved out of the DEFAULT partitions, into the month(s) ${months(repaired.createdMonths)}.`,
      );
      return EXIT_OK;
    }
    const report = await deps.maintainAuditPartitions(options);
    io.out(`${NAME}: month partitions created on both tables: ${months(report.createdMonths)}.`);
    if (report.skippedMonths.length > 0) {
      io.err(
        `${NAME}: not created, because a DEFAULT partition holds rows of the month: ${months(report.skippedMonths)}.`,
      );
    }
    io.out(
      `${NAME}: expired partitions dropped: audit_subjects ${months(report.droppedSubjectsMonths)}; audit_logs ${months(report.droppedLogsMonths)}.`,
    );
    for (const failure of report.failures) {
      io.err(`${NAME}: the ${failure.stage} stage failed (${failure.code}) and changed nothing.`);
    }
    const { out, alarms } = statusLines(report);
    out.forEach((line) => io.out(line));
    alarms.forEach((line) => io.err(line));
    return alarms.length > 0 || report.failures.length > 0 || report.skippedMonths.length > 0
      ? EXIT_FAILURE
      : EXIT_OK;
  } catch (error) {
    if (error instanceof AuditMaintenanceError) {
      io.err(`${NAME}: ${error.message}`);
      return EXIT_FAILURE;
    }
    // A database error from a step that is not reported stage by stage (repair-default, status): its name and
    // SQLSTATE, the message redacted of the URL; never a row, because these paths carry none in their messages.
    const code = (error as { code?: unknown }).code;
    io.err(
      typeof code === "string"
        ? `${NAME}: failed (${code}). Nothing was changed.`
        : `${NAME}: failed. ${describeFailure(error, secrets)}`,
    );
    return EXIT_FAILURE;
  }
}
