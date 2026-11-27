import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createDatabase, withUnscoped } from "../../src/index.js";
import { urlForDatabase } from "./database.js";
import {
  buildTemplate,
  createClone,
  dropRunDatabases,
  newRunId,
  runClones,
  sweepStaleDatabases,
} from "./harness.js";
import { roleUrlsFor } from "./ops-cli.js";

// The database of the real-browser suite (auth stop 8a). The suite drives the real API and worker, so it needs a database of its own:
// never the developer's `saas_dev`, and never one that another run is using. It gets one the way every test file of this package does
// (ADR 0008 rules 6 and 7): an empty database, the three roles set by the same function `ops bootstrap` runs, the REAL `ops migrate`
// under the migration role (buildTemplate), then a clone with its CONNECT grants (createClone). The browser suite lives in apps/web,
// which may not import the database driver (lint `boundary:driver`), so it runs this file as a child process and reads one JSON line:
//
//   node packages/db/dist/test/support/e2e-database.js create           -> {"runId","database","runtimeUrl","swept"}
//   node packages/db/dist/test/support/e2e-database.js seed <id>        -> {"seeded":<n>}     (the accounts on STANDARD INPUT)
//   node packages/db/dist/test/support/e2e-database.js rate-limits <id> -> {"buckets":{"<bucket>":<count>,...}}
//   node packages/db/dist/test/support/e2e-database.js drop <id>        -> {"dropped":[...]}
//
// The names are the harness's (`saas_tpl_<run>` and `saas_test_<run>_<8 hex>`), so a run that was killed before its teardown is swept by
// the next run of this file or of the db tests, once it is an hour old and nobody is connected (sweepStaleDatabases). Every command after
// `create` takes a run id, never a name, and acts only on what that run made (the harness refuses anything that is not a harness name).
//
// SEED (the housekeeping pull request of the projects step; N396 to N398, N400): the browser suite's pool of verified accounts. Standard
// input is one JSON document, {"accounts":[{"name","email","password"}]}; a password never comes on the command line, which other processes
// of the machine can read. The passwords are hashed by apps/api's compiled `test/support/hash-passwords.js` (the API's own hasher, with the
// policy; packages/db may not import @saas/core, N163), which gets them on ITS standard input and an environment with no database URL.
// Each account then goes through the data layer's own sign-up and verify paths, in the transactions the routes use: `users.ensureByEmail`
// and `authTokens.issue` (what sign-up and the worker do), then `authTokens.consume`, `users.markEmailVerified` and `credentials.set` (what
// verify does), as the RUNTIME role. No email job is enqueued: nobody needs the link. It prints how many it made, and no address or password.
//
// RATE-LIMITS: the run's `rate_limits` rows, summed per bucket over every window (the browser suite's teardown compares them with its
// ledger, D1 = A of N398). Read as the admin of the clone, after the API has stopped and before the drop.
//
// What it reads: ADMIN_DATABASE_URL and the three role URLs, from the environment or from the repository's .env, as the harness does.
// What it prints: the runtime URL of the new database only (the API and the worker connect as the runtime role, nothing else). The admin
// and migration credentials stay inside this process.

const [command, argument, ...extra] = process.argv.slice(2);

/** The repository root: the folder with pnpm-workspace.yaml above this file (it runs compiled, from dist/, and its tests import it from source). */
function findRepoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!existsSync(path.join(dir, "pnpm-workspace.yaml"))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error("the repository root was not found");
    dir = parent;
  }
  return dir;
}

const HASHER = path.join(
  findRepoRoot(),
  "apps",
  "api",
  "dist",
  "test",
  "support",
  "hash-passwords.js",
);

/** The pool holds a few dozen; the hasher refuses more than 200 too. */
const MAX_SEED = 200;
/** The verification token's life: it is consumed a moment later, in the same command. */
const SEED_TOKEN_SECONDS = 600;
/** The variables Node needs to start on Linux and Windows; none is a credential. */
const OS_VARIABLES = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "HOME"];

interface SeedAccount {
  name: string;
  email: string;
  password: string;
}

class Refusal extends Error {}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function parseSeed(text: string): SeedAccount[] {
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    throw new Refusal("seed: standard input is not one JSON document");
  }
  const accounts = (input as { accounts?: unknown } | null)?.accounts;
  if (!Array.isArray(accounts) || accounts.length === 0 || accounts.length > MAX_SEED) {
    throw new Refusal(`seed: "accounts" must be a list of 1 to ${MAX_SEED} entries`);
  }
  return accounts.map((entry: unknown, index) => {
    const { name, email, password } = (entry ?? {}) as Record<string, unknown>;
    if (typeof name !== "string" || typeof email !== "string" || typeof password !== "string") {
      throw new Refusal(`seed: account ${index + 1} needs a string name, email and password`);
    }
    return { name, email, password };
  });
}

/** The API's hasher as a child: the passwords on its standard input, the PHC strings on its standard output, no database URL in its env. */
function hashAll(accounts: SeedAccount[]): string[] {
  if (!existsSync(HASHER)) {
    throw new Refusal(
      "seed: apps/api is not built (test/support/hash-passwords.js). Run `pnpm build` from the root.",
    );
  }
  const env: Record<string, string> = {};
  for (const name of OS_VARIABLES) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  const run = spawnSync(process.execPath, [HASHER], {
    input: JSON.stringify({
      accounts: accounts.map(({ email, password }) => ({ email, password })),
    }),
    env,
    encoding: "utf8",
    timeout: 120_000,
  });
  // The hasher's failure line names no value (apps/api/test/hash-passwords.test.ts), so it is passed on as it is.
  if (run.status !== 0) throw new Refusal(`seed: ${(run.stderr || "the hasher failed").trim()}`);
  const hashes = (JSON.parse(run.stdout) as { hashes?: unknown }).hashes;
  if (
    !Array.isArray(hashes) ||
    hashes.length !== accounts.length ||
    !hashes.every((hash) => typeof hash === "string" && hash.startsWith("$argon2id$"))
  ) {
    throw new Refusal("seed: the hasher's answer is not one argon2id hash per account");
  }
  return hashes as string[];
}

/** The run's one clone. */
async function cloneOf(runId: string): Promise<string> {
  const clones = await runClones(runId);
  if (clones.length !== 1) {
    throw new Refusal(
      `run ${runId} has ${clones.length} databases, not the one clone of a suite run`,
    );
  }
  return clones[0]!;
}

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

async function seed(runId: string): Promise<void> {
  const database = await cloneOf(runId);
  const accounts = parseSeed(await readStdin());
  const hashes = hashAll(accounts);
  const db = createDatabase({
    connectionString: roleUrlsFor(database).runtime,
    max: 2,
    onError: () => undefined,
  });
  try {
    for (const [index, account] of accounts.entries()) {
      const token = randomBytes(32).toString("base64url");
      const tokenHash = createHash("sha256").update(token).digest();
      // Sign-up, then the worker's token: one transaction, as the route and the job commit theirs.
      const userId = await withUnscoped(db, async (scope) => {
        const user = await scope.users.ensureByEmail({ email: account.email, name: account.name });
        if (user.emailVerifiedAt !== null) {
          throw new Refusal(`seed: account ${index + 1} already exists and is verified`);
        }
        await scope.authTokens.issue({
          userId: user.id,
          purpose: "email_verification",
          tokenHash,
          ttlSeconds: SEED_TOKEN_SECONDS,
        });
        return user.id;
      });
      // Verify: consume the token (it holds the user's row, the lock order of N224), mark the address, store the first credential.
      await withUnscoped(db, async (scope) => {
        const consumed = await scope.authTokens.consume("email_verification", tokenHash);
        if (consumed?.userId !== userId) {
          throw new Refusal(`seed: account ${index + 1}'s token was not consumed`);
        }
        await scope.users.markEmailVerified(userId);
        if ((await scope.credentials.get(userId)) !== null) {
          throw new Refusal(`seed: account ${index + 1} already has a password`);
        }
        await scope.credentials.set(userId, hashes[index]!);
      });
    }
  } finally {
    await db.close();
  }
  process.stdout.write(`${JSON.stringify({ seeded: accounts.length })}\n`);
}

async function rateLimits(runId: string): Promise<void> {
  const database = await cloneOf(runId);
  const client = new pg.Client({ connectionString: urlForDatabase(database) });
  await client.connect();
  try {
    const rows = await client.query<{ bucket: string; count: number }>(
      "SELECT bucket, sum(count)::int AS count FROM rate_limits GROUP BY bucket ORDER BY bucket",
    );
    const buckets = Object.fromEntries(rows.rows.map(({ bucket, count }) => [bucket, count]));
    process.stdout.write(`${JSON.stringify({ buckets })}\n`);
  } finally {
    await client.end();
  }
}

async function drop(runId: string): Promise<void> {
  const dropped = await dropRunDatabases(runId);
  process.stdout.write(`${JSON.stringify({ dropped })}\n`);
}

async function main(): Promise<number> {
  if (extra.length === 0) {
    if (command === "create" && argument === undefined) {
      await create();
      return 0;
    }
    if (command === "seed" && argument !== undefined) {
      await seed(argument);
      return 0;
    }
    if (command === "rate-limits" && argument !== undefined) {
      await rateLimits(argument);
      return 0;
    }
    if (command === "drop" && argument !== undefined) {
      await drop(argument);
      return 0;
    }
  }
  process.stderr.write(
    "usage: e2e-database.js create | seed <runId> (accounts on standard input) | rate-limits <runId> | drop <runId>\n",
  );
  return 64;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    // The harness's messages name databases and steps, never a password (ops prints no URL); a seed refusal names an entry by its number.
    process.stderr.write(`e2e-database: ${error instanceof Error ? error.message : "failed"}\n`);
    process.exitCode = 1;
  },
);
