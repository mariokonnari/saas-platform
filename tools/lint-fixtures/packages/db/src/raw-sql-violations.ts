// Deliberate violations: a module of packages/db/src that is not in the exceptions register using
// the sql tag (decision note N71; ADR 0001 rules 5 and 7, ADR 0007 rules 1 and 5). Linted as
// "packages/db/src/raw-sql-violations.ts". Only `sql` is banned by name: eq, and, SQL (a type) are not.

// expect: no-restricted-imports boundary:raw-sql static
import { sql } from "drizzle-orm";
// expect: no-restricted-imports boundary:raw-sql alias
import { sql as raw } from "drizzle-orm";
// expect: no-restricted-imports boundary:raw-sql among-others
import { eq, sql as s1, and } from "drizzle-orm";
// expect: no-restricted-imports boundary:raw-sql namespace
import * as orm from "drizzle-orm";
// expect: no-restricted-imports boundary:raw-sql type-only
import type { sql as s2 } from "drizzle-orm";
// expect: no-restricted-imports boundary:raw-sql inline-type
import { type sql as s3 } from "drizzle-orm";
// expect: no-restricted-imports boundary:raw-sql subpath
import { sql as s4 } from "drizzle-orm/sql";
// expect: no-restricted-imports boundary:raw-sql deep-subpath
import { sql as s5 } from "drizzle-orm/sql/sql.js";
// expect: no-restricted-imports boundary:raw-sql reexport
export { sql } from "drizzle-orm";
// expect: no-restricted-imports boundary:raw-sql reexport
export { sql as renamed } from "drizzle-orm/sql";
// expect: no-restricted-imports boundary:raw-sql reexport-all
export * from "drizzle-orm";
// expect: no-restricted-imports boundary:raw-sql reexport-all
export * from "drizzle-orm/sql";
// expect: no-restricted-syntax boundary:raw-sql dynamic
export const a = await import("drizzle-orm");
// expect: no-restricted-syntax boundary:raw-sql dynamic-template
export const b = await import(`drizzle-orm`);
// expect: no-restricted-syntax boundary:raw-sql dynamic-subpath
export const c = await import("drizzle-orm/node-postgres");
// expect: no-restricted-syntax boundary:raw-sql require
export const d = require("drizzle-orm");
// expect: no-restricted-syntax boundary:raw-sql require-template
export const e = require(`drizzle-orm/sql`);
// expect: no-restricted-syntax boundary:raw-sql import-equals
import f = require("drizzle-orm");
// expect: no-restricted-syntax boundary:raw-sql new-sql
export const g = new SQL([]);
