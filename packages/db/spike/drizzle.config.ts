// THROWAWAY (runnable spike, step c). Run from packages/db: drizzle-kit generate --config spike/drizzle.config.ts
// It has no database credentials on purpose: `generate` never connects, and the tests that run `push`
// build their own configuration for a throwaway database.
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./spike/schema.ts",
  out: "./spike/drizzle",
  // Tables written by hand because drizzle-kit cannot express them (PARTITION BY, ADR 0010). Commands that
  // read the database (push, pull, studio) must never see them, or they propose to drop them. The pattern
  // also covers the partitions, which are tables of their own.
  tablesFilter: ["!spike_audit_like*"],
});
