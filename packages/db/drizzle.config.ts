// The configuration of `drizzle-kit generate` for the real migrations in ./drizzle (run from packages/db:
// `pnpm --filter @saas/db generate`). It has no database credentials on purpose: `generate` never connects.
// Schema changes reach a database only through `ops migrate`, never through `push` (decision note N56).
// `schemaFilter` keeps every command that reads a database (`pull`, `studio`, and the banned `push`) inside `public`:
// the audit tables live in schema `audit` as hand-written SQL that drizzle-kit cannot describe (ADR 0007 A1), and a
// tool that saw them would offer to rewrite or drop their partitions (decision D9, note N257; proven in
// test/audit-a1-drizzle-kit.test.ts). `generate` never connects, so it is not affected.
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema/index.ts",
  out: "./drizzle",
  schemaFilter: ["public"],
});
