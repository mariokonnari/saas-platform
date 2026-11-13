import {
  buildTemplate,
  createClone,
  dropRunDatabases,
  newRunId,
  sweepStaleDatabases,
} from "./harness.js";

// The database of the real-browser suite (auth stop 8a). The suite drives the real API and worker, so it needs a database of its own:
// never the developer's `saas_dev`, and never one that another run is using. It gets one the way every test file of this package does
// (ADR 0008 rules 6 and 7): an empty database, the three roles set by the same function `ops bootstrap` runs, the REAL `ops migrate`
// under the migration role (buildTemplate), then a clone with its CONNECT grants (createClone). The browser suite lives in apps/web,
// which may not import the database driver (lint `boundary:driver`), so it runs this file as a child process and reads one JSON line:
//
//   node packages/db/dist/test/support/e2e-database.js create      -> {"runId","database","runtimeUrl","swept"}
//   node packages/db/dist/test/support/e2e-database.js drop <id>   -> {"dropped":[...]}
//
// The names are the harness's (`saas_tpl_<run>` and `saas_test_<run>_<8 hex>`), so a run that was killed before its teardown is swept by
// the next run of this file or of the db tests, once it is an hour old and nobody is connected (sweepStaleDatabases). `drop` takes a run
// id, never a name, and drops only what that run made (dropRunDatabases refuses anything that is not a harness name).
//
// What it reads: ADMIN_DATABASE_URL and the three role URLs, from the environment or from the repository's .env, as the harness does.
// What it prints: the runtime URL of the new database only (the API and the worker connect as the runtime role, nothing else). The admin
// and migration credentials stay inside this process.

const [command, argument] = process.argv.slice(2);

async function create(): Promise<void> {
  const swept = await sweepStaleDatabases();
  const runId = newRunId();
  try {
    const template = await buildTemplate(runId);
    const clone = await createClone(template);
    process.stdout.write(
      `${JSON.stringify({ runId, database: clone.name, runtimeUrl: clone.url.runtime, swept })}\n`,
    );
  } catch (error) {
    await dropRunDatabases(runId).catch(() => undefined);
    throw error;
  }
}

async function drop(runId: string): Promise<void> {
  const dropped = await dropRunDatabases(runId);
  process.stdout.write(`${JSON.stringify({ dropped })}\n`);
}

async function main(): Promise<number> {
  if (command === "create" && argument === undefined) {
    await create();
    return 0;
  }
  if (command === "drop" && argument !== undefined) {
    await drop(argument);
    return 0;
  }
  process.stderr.write("usage: e2e-database.js create | drop <runId>\n");
  return 64;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    // The harness's messages name databases and steps, never a password (ops prints no URL).
    process.stderr.write(`e2e-database: ${error instanceof Error ? error.message : "failed"}\n`);
    process.exitCode = 1;
  },
);
