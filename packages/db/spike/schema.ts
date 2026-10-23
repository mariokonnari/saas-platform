// THROWAWAY (runnable spike, step c). A tiny domain that stands in for organizations and what they own,
// so the migration tooling and the constraints the ADRs rely on can be exercised on a real PostgreSQL.
// It is not the real schema: the real tables arrive in the data-and-tenancy step, from an empty
// migration baseline.
import { sql } from "drizzle-orm";
import {
  check,
  customType,
  foreignKey,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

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
    // ADR 0001 rule 4: uniqueness is per organization, never global.
    unique("spike_projects_organization_id_name_unique").on(table.organizationId, table.name),
  ],
);

// A child of a project, and itself the parent of a note (nested resources carry two ids, ADR 0011 rule 6).
export const spikeTasks = pgTable(
  "spike_tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => spikeOrganizations.id),
    projectId: uuid("project_id").notNull(),
    title: text("title").notNull(),
    status: text("status").notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // The composite foreign key: a task can only point at a project of ITS OWN organization.
    foreignKey({
      name: "spike_tasks_project_fk",
      columns: [table.organizationId, table.projectId],
      foreignColumns: [spikeProjects.organizationId, spikeProjects.id],
    }),
    unique("spike_tasks_organization_id_id_unique").on(table.organizationId, table.id),
    // A CHECK constraint, written with the sql template.
    check("spike_tasks_status_check", sql`${table.status} in ('open', 'done')`),
    // A partial unique index: an OPEN title is unique within a project, a finished one may repeat.
    // The predicate is written with sql. Using eq() here generates a parameter placeholder (finding 16c).
    uniqueIndex("spike_tasks_open_title_unique")
      .on(table.organizationId, table.projectId, table.title)
      .where(sql`${table.status} = 'open'`),
  ],
);

export const spikeTaskNotes = pgTable(
  "spike_task_notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => spikeOrganizations.id),
    taskId: uuid("task_id").notNull(),
    body: text("body").notNull(),
  },
  (table) => [
    // The parent's UNIQUE (organization_id, id) is created in the same migration as this foreign key,
    // so the order of the statements matters (finding 16a, issue #4638).
    foreignKey({
      name: "spike_task_notes_task_fk",
      columns: [table.organizationId, table.taskId],
      foreignColumns: [spikeTasks.organizationId, spikeTasks.id],
    }),
  ],
);

// Case-insensitive email, way 1: a unique index on lower(email). The column is plain text.
export const spikeUsersLower = pgTable(
  "spike_users_lower",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email").notNull(),
    name: text("name").notNull(),
  },
  (table) => [uniqueIndex("spike_users_lower_email_unique").on(sql`lower(${table.email})`)],
);

// Case-insensitive email, way 2: the citext extension. The column type is declared with customType, and
// CREATE EXTENSION is a hand-written migration that precedes the one creating this table.
const citext = customType<{ data: string }>({
  dataType() {
    return "citext";
  },
});

export const spikeUsersCitext = pgTable("spike_users_citext", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: citext("email").notNull().unique("spike_users_citext_email_unique"),
  name: text("name").notNull(),
});
