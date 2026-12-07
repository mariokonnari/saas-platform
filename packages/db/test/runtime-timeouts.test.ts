import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { RUNTIME_ROLE_SETTINGS } from "../src/roles/bootstrap.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { buildProblems } from "./support/ops-cli.js";

// The runtime role's two timeouts (going-public stop 2; the landing row "Set `statement_timeout` and `idle_in_transaction_session_timeout`",
// note N137; the owner's choice Q1 = A: `ALTER ROLE ... SET` in ops bootstrap, 15 s and 30 s, note N435). The harness builds every run's
// roles with the real bootstrap, so the role here has exactly what production gets:
//   - a runtime connection reports both values, and the migration role has neither (its migrations may run longer);
//   - a statement that runs past 15 s is cancelled (57014), and the session survives it;
//   - a transaction left idle for 30 s is ended by the server; the Database destroys that client instead of reusing it, the process does
//     not crash on the connection's `error` event (the listener in runInTransaction), and the next transaction gets a fresh connection
//     from a pool of ONE, so a leaked client would make it wait and fail. This case runs in a CHILD process, the compiled
//     support/idle-transaction-child.js: without the listener the event ends a real process, and an exit code is what the test can name
//     (inside the runner the same event was only an "unhandled error" of the run, with every test passing: the mutation proof of N435).
// The two slow cases run together, so the file takes about 31 s, not 46.

const SLOW = { timeout: 120_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;

beforeAll(async () => {
  clone = await clones.create();
}, SLOW.timeout);

afterAll(async () => {
  await clones.finish();
}, SLOW.timeout);

const here = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.resolve(here, "../dist/test/support/idle-transaction-child.js");

/** Runs the compiled idle-transaction child against `url` and waits for it to end. */
function runIdleChild(
  url: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const fix = "Run `pnpm build` from the repository root (`pnpm test` does it for you).";
  if (!existsSync(CHILD))
    throw new Error(`packages/db is not built: the idle-transaction child is missing. ${fix}`);
  const problems = buildProblems(path.resolve(here, "../tsconfig.json"));
  if (problems.length > 0)
    throw new Error(`the build of packages/db is out of date (${problems[0]}). ${fix}`);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD], {
      env: {
        PATH: process.env["PATH"],
        SystemRoot: process.env["SystemRoot"],
        IDLE_CHILD_DATABASE_URL: url,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function settingsOf(role: "runtime" | "migration") {
  const client = await clone.connect(role);
  try {
    const { rows } = await client.query<{ statement: string; idle: string }>(
      "SELECT current_setting('statement_timeout') AS statement, current_setting('idle_in_transaction_session_timeout') AS idle",
    );
    return rows[0]!;
  } finally {
    await client.end();
  }
}

describe("the runtime role's timeouts", () => {
  it("a runtime connection has 15 s and 30 s, the values of ops bootstrap; the migration role has neither", async () => {
    expect(RUNTIME_ROLE_SETTINGS).toEqual({
      statement_timeout: "15s",
      idle_in_transaction_session_timeout: "30s",
    });
    expect(await settingsOf("runtime")).toEqual({ statement: "15s", idle: "30s" });
    expect(await settingsOf("migration")).toEqual({ statement: "0", idle: "0" });
  });

  it(
    "a 16 s statement is cancelled at 15 s; a transaction idle for 30 s is ended, its client destroyed, and the next one works",
    async () => {
      // 1. The statement: a plain runtime connection, as any pool's would be.
      const statementCase = (async () => {
        const client = await clone.connect("runtime");
        try {
          const started = Date.now();
          const error = await client.query("SELECT pg_sleep(16)").then(
            () => undefined,
            (failure: unknown) => failure as { code?: string },
          );
          const elapsed = Date.now() - started;
          // A cancelled statement leaves the session usable: only the statement ended.
          const after = await client.query<{ one: number }>("SELECT 1 AS one");
          return { code: error?.code, elapsed, after: after.rows[0]!.one };
        } finally {
          await client.end();
        }
      })();

      // 2. The idle transaction, through the real Database with a pool of one connection, in a child process.
      const give = clones.reserve(1, "the idle-transaction child's pool of one");
      const idleCase = runIdleChild(clone.url.runtime);

      try {
        const [statement, idle] = await Promise.all([statementCase, idleCase]);
        expect(statement.code).toBe("57014"); // query_canceled: "canceling statement due to statement timeout"
        expect(statement.elapsed).toBeGreaterThanOrEqual(14_500);
        expect(statement.elapsed).toBeLessThan(16_000);
        expect(statement.after).toBe(1);
        // Exit 0 and one JSON line: the process survived the server ending its transaction, and the next transaction worked.
        expect({ code: idle.code, stderr: idle.stderr }).toEqual({ code: 0, stderr: "" });
        expect(JSON.parse(idle.stdout.trim())).toEqual({ stuck: "failed", next: null });
      } finally {
        give();
      }
    },
    SLOW.timeout,
  );
});
