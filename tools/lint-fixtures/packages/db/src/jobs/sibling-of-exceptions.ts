// Deliberate violations: a new file in the same folder as two registered modules. An exception
// covers one exact file, not its folder, so none of it carries over. Linted as
// "packages/db/src/jobs/sibling-of-exceptions.ts".

// expect: no-restricted-imports boundary:raw-sql static
import { sql } from "drizzle-orm";
// expect: no-restricted-imports boundary:connection static
import pg from "pg";
// expect: no-restricted-syntax boundary:raw-call query
export const a = (c: C) => c.query("select 1");

export const all = [sql, pg];
