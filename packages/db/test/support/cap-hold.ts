import pg from "pg";
import { describe, it } from "vitest";
import { adminUrl } from "./database.js";
import { createClone } from "./harness.js";

// The body of every file of the cap proof (test/cap-fixture/hold-*.ts, run by test/harness.test.ts in a
// NESTED Vitest process). Each file makes one clone and then waits on a shared advisory lock that the parent
// test holds exclusively. While the parent holds it, a file that has started stays alive with its clone, so
// the number of clones on the server is exactly the number of files Vitest is running at once. There is no
// sleep: the parent counts clones and blocked files in the catalog, and releases the lock when the number of
// blocked files has reached what the configuration allows.

/** The two integers of the advisory lock that the parent holds. */
export const BARRIER: readonly [number, number] = [4711, 2026];

export function holdClone(): void {
  describe("cap fixture", () => {
    it("holds one clone until the parent releases the barrier", async () => {
      const template = { name: process.env["CAP_TEMPLATE"]!, runId: process.env["CAP_RUN_ID"]! };
      const clone = await createClone(template);
      const waiter = new pg.Client({ connectionString: adminUrl() });
      await waiter.connect();
      try {
        await waiter.query("SELECT pg_advisory_lock_shared($1::int, $2::int)", [...BARRIER]);
        await waiter.query("SELECT pg_advisory_unlock_shared($1::int, $2::int)", [...BARRIER]);
      } finally {
        await waiter.end();
        await clone.drop();
      }
    });
  });
}
