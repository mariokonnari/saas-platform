// Deliberate violations: apps/worker importing other driver and ORM packages.
// Linted by tools/test/lint-boundaries.test.ts as "apps/worker/src/driver-other-packages.ts" (the path under tools/lint-fixtures/).
// Each "expect" comment names the rule, the tag and the form that must flag the next line.
// The normal lint run ignores this folder, and so does the tools tsconfig.

// expect: no-restricted-imports boundary:driver static
import postgres from "postgres";
// expect: no-restricted-imports boundary:driver static
import { sql } from "drizzle-orm";
// expect: no-restricted-imports boundary:driver static
import { pgTable } from "drizzle-orm/pg-core";
// expect: no-restricted-imports boundary:driver static
import { defineConfig } from "drizzle-kit";
// expect: no-restricted-syntax boundary:driver dynamic
export const a = await import("drizzle-orm/node-postgres");
// expect: no-restricted-syntax boundary:driver require
export const b = require("postgres");
// expect: no-restricted-imports boundary:driver relative
import c from "../../../node_modules/.pnpm/postgres@3.4.5/node_modules/postgres/src/index.js";
