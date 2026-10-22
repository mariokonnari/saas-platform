// The runnable migrate command of the spike: `pnpm --filter @saas/db spike:migrate <database>`.
// It is a test helper that stands in for `apps/ops migrate` (step c2). It refuses any database whose
// name does not start with "spike_", so it can never migrate the development database by mistake.
import path from "node:path";
import { runMigrations } from "../../src/index.js";
import { assertSpikeDatabaseName, urlForDatabase } from "./database.js";
import { spikeMigrations } from "./kit.js";

const name = process.argv[2];
try {
  assertSpikeDatabaseName(name);
} catch (error) {
  console.error(`${(error as Error).message}
usage: spike:migrate <database>`);
  process.exit(64);
}

await runMigrations({
  connectionString: urlForDatabase(name),
  migrationsFolder: spikeMigrations,
});
console.log(
  `migrated ${name} with the migrations in ${path.relative(process.cwd(), spikeMigrations)}`,
);
