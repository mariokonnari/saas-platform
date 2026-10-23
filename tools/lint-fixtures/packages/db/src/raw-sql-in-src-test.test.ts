// Deliberate violations: a unit test that sits in packages/db/src gets the in-package boundaries and
// the skipped-test rule together (the block for test files replaces the block for the folder, so it
// must carry both). Linted as "packages/db/src/raw-sql-in-src-test.test.ts".
import { it } from "vitest";

// expect: no-restricted-imports boundary:raw-sql static
import { sql } from "drizzle-orm";
// expect: no-restricted-imports boundary:connection static
import pg from "pg";

// expect: no-restricted-syntax tests:no-skip skip
it.skip("a skipped test", () => [sql, pg]);
