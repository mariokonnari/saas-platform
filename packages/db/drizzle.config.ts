// The configuration of `drizzle-kit generate` for the real migrations in ./drizzle (run from packages/db:
// `pnpm --filter @saas/db generate`). It has no database credentials on purpose: `generate` never connects.
// Schema changes reach a database only through `ops migrate`, never through `push` (decision note N56).
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema/index.ts",
  out: "./drizzle",
});
