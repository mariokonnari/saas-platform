import { migrateDatabase, ROLE_NAMES } from "@saas/db/ops";
import { EnvError, loadMigrationEnv } from "../env.js";
import { EXIT_CONFIG, EXIT_FAILURE, EXIT_OK, type CommandContext } from "../io.js";
import { describeFailure, secretsOf } from "./safe.js";

export interface MigrateDeps {
  migrateDatabase: typeof migrateDatabase;
}

/**
 * `ops migrate`: the reviewed SQL migrations, then the pg-boss schema, then the runtime role's grants on it, then the job queues,
 * then the audit month partitions ahead (audit foundation stop 3),
 * under the migration role (ADR 0007, ADR 0008 rule 6). It reads only `MIGRATION_DATABASE_URL`. The URL must
 * use the migration role's user name: running it as the admin or as another role would make that role the
 * owner of every table, which is the one thing the roles exist to prevent.
 */
export async function runMigrate(
  { io, env }: CommandContext,
  deps: MigrateDeps = { migrateDatabase },
): Promise<number> {
  let config;
  try {
    config = loadMigrationEnv(env);
  } catch (error) {
    if (error instanceof EnvError) {
      io.err(`ops migrate: ${error.message}`);
      return EXIT_CONFIG;
    }
    throw error;
  }
  const secrets = secretsOf(config, ["MIGRATION_DATABASE_URL"]);

  const user = decodeURIComponent(new URL(config.MIGRATION_DATABASE_URL).username);
  if (user !== ROLE_NAMES.migration) {
    io.err(
      `ops migrate: MIGRATION_DATABASE_URL must use the user ${ROLE_NAMES.migration} (the migration role owns every table). Nothing was changed.`,
    );
    return EXIT_CONFIG;
  }

  try {
    const result = await deps.migrateDatabase({ connectionString: config.MIGRATION_DATABASE_URL });
    const { before, after } = result.jobsSchema;
    const jobs =
      before === null
        ? `installed (version ${after})`
        : before === after
          ? `already at version ${after}`
          : `upgraded from version ${before} to ${after}`;
    io.out("ops migrate: the reviewed SQL migrations are applied.");
    io.out(`ops migrate: the pg-boss schema is ${jobs}.`);
    io.out(
      `ops migrate: ${ROLE_NAMES.runtime} has data access on ${result.grantedJobTables} pg-boss tables.`,
    );
    const { created, updated, unchanged } = result.queues;
    io.out(
      `ops migrate: the job queues are in place (${created.length} created, ${updated.length} updated, ${unchanged.length} unchanged).`,
    );
    const schedules = result.queues.schedules;
    io.out(
      `ops migrate: the job schedules are in place (${schedules.created.length} created, ${schedules.updated.length} updated, ${schedules.unchanged.length} unchanged, ${schedules.removed.length} removed).`,
    );
    const audit = result.auditPartitions;
    io.out(
      `ops migrate: audit month partitions created ahead: ${audit.createdMonths.length === 0 ? "none needed" : audit.createdMonths.join(", ")}.`,
    );
    // A skipped month means a DEFAULT partition holds rows of it: the deploy goes on (the schema is right), and the
    // alarm is printed; `ops audit-partitions` exits non-zero on it and `repair-default` resolves it.
    if (audit.skippedMonths.length > 0) {
      io.err(
        `ops migrate: ALARM DEFAULT: not created because a DEFAULT partition holds rows of the month: ${audit.skippedMonths.join(", ")}. Run \`ops audit-partitions repair-default\`.`,
      );
    }
    return EXIT_OK;
  } catch (error) {
    io.err(`ops migrate: failed. ${describeFailure(error, secrets)}`);
    return EXIT_FAILURE;
  }
}
