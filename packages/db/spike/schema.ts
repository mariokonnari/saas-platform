// THROWAWAY (runnable spike, step c). A tiny two-table domain that stands in for organizations and
// their projects, so the migration tooling can be exercised on a real PostgreSQL. It is not the real
// schema: the real tables arrive in the data-and-tenancy step, from an empty migration baseline.
import { pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";

export const spikeOrganizations = pgTable("spike_organizations", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const spikeProjects = pgTable(
  "spike_projects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => spikeOrganizations.id),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // ADR 0001 rule 5: a parent exposes UNIQUE (organization_id, id) so a child can point at the pair.
    unique("spike_projects_organization_id_id_unique").on(table.organizationId, table.id),
  ],
);
