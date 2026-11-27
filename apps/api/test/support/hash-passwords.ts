import { hashPassword } from "@saas/core";

// The password hasher of the browser suite's account pool (the housekeeping pull request of the projects step; the owner's choice, N400).
// packages/db may not import @saas/core (N163, lint `boundary:core-users`), so the seed command of its e2e database CLI runs THIS compiled
// program as a child process, the way packages/db's tests run apps/api's session test server (N214):
//
//   stdin   {"accounts":[{"email":"...","password":"..."}, ...]}   (one JSON document; at most MAX_ACCOUNTS)
//   stdout  {"hashes":["$argon2id$...", ...]}                       (in the same order; nothing else, ever)
//   stderr  one FIXED line on a failure, which names no address and no password; nothing on success
//   exit    0, or 1 on any failure
//
// `hashPassword` is the API's own hasher (packages/core): the policy with the account's address as its context (so the address, or its
// local part, is refused as a password, as the verify route refuses it), then argon2id with the current parameters. The hashes are made
// one at a time, so the hasher's gate never answers "busy".
//
// The owner's conditions (N400): it lives under apps/api/test/support and is never part of a shipped build (apps/api/src imports nothing
// from test/, which apps/api/test/hash-passwords.test.ts reads); it reads passwords ONLY from standard input (no argument, no variable);
// it writes ONLY PHC hashes to standard output; it has no logger and writes no log line. The test feeds it a run-time sentinel and finds it
// in no output.

/** The pool of the browser suite holds a few dozen at most; more is a mistake, refused before any hash. */
const MAX_ACCOUNTS = 200;

class Refusal extends Error {}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function parseAccounts(text: string): { email: string; password: string }[] {
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    throw new Refusal("standard input is not one JSON document");
  }
  const accounts = (input as { accounts?: unknown } | null)?.accounts;
  if (!Array.isArray(accounts) || accounts.length === 0 || accounts.length > MAX_ACCOUNTS) {
    throw new Refusal(`"accounts" must be a list of 1 to ${MAX_ACCOUNTS} entries`);
  }
  return accounts.map((entry: unknown, index) => {
    const { email, password } = (entry ?? {}) as { email?: unknown; password?: unknown };
    if (typeof email !== "string" || typeof password !== "string") {
      throw new Refusal(`account ${index + 1} needs a string email and a string password`);
    }
    return { email, password };
  });
}

async function main(): Promise<void> {
  if (process.argv.length > 2)
    throw new Refusal("takes no argument: passwords come on standard input");
  const accounts = parseAccounts(await readStdin());
  const hashes: string[] = [];
  for (const [index, account] of accounts.entries()) {
    try {
      hashes.push(await hashPassword(account.password, { email: account.email }));
    } catch {
      // The error of the hasher names no value either; this line says which entry, and nothing about it.
      throw new Refusal(`account ${index + 1}: the password was refused or could not be hashed`);
    }
  }
  process.stdout.write(`${JSON.stringify({ hashes })}\n`);
}

main().then(
  () => {
    process.exitCode = 0;
  },
  (error: unknown) => {
    process.stderr.write(
      `hash-passwords: ${error instanceof Refusal ? error.message : "failed"}\n`,
    );
    process.exitCode = 1;
  },
);
