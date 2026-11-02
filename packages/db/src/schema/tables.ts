// The four tables of the data foundation (data foundation sub-step 3; notes N120 and N126). Registered raw-SQL
// module (exceptions-register row 21): the CHECK constraints and the expression index below are written with
// the `sql` tag because the query builder cannot express them. This file defines tables and runs no query.
//
// Classification (ADR 0001 rule 6; the classification test of sub-step 4 reads the same facts from the catalog):
//   users          global       a person's identity spans organizations (ADR 0002)
//   organizations  tenant root  the tenant itself, scoped by its own `id` (ADR 0002)
//   memberships    tenant-owned carries organization_id; the role lives here, never on the user (ADR 0002 rule 3)
//   projects       tenant-owned carries organization_id; the demo resource (project brief)
//
// Every constraint says in a comment which attack or bug it prevents. The migration that creates them is
// generated from this file (`pnpm --filter @saas/db generate`) and reviewed; the grants are a second,
// hand-written migration, so that the access review is its own file.
import { ROLES } from "@saas/shared";
import { sql } from "drizzle-orm";
import { check, pgTable, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";

/** A timestamp column: `timestamptz`, set by the database, never null. */
const timestamptz = (name: string) =>
  timestamp(name, { withTimezone: true }).notNull().defaultNow();

/** The role names as the SQL list of the CHECK. The input is the constant ROLES, never a request value. */
const ROLE_LIST = sql.raw(ROLES.map((role) => `'${role}'`).join(", "));

// ---------------------------------------------------------------------------------------------------------
// users: global. No credential columns: the auth step decides whether they are columns or a table (ADR 0003).
// ---------------------------------------------------------------------------------------------------------
export const users = pgTable(
  "users",
  {
    // uuid v4 from gen_random_uuid() (core since PostgreSQL 13): unguessable, no extension, no version coupling.
    id: uuid("id").primaryKey().defaultRandom(),
    // Stored as typed; compared only through lower() (note N58). Uniqueness is the index below.
    email: text("email").notNull(),
    name: text("name").notNull(),
    createdAt: timestamptz("created_at"),
    updatedAt: timestamptz("updated_at"),
  },
  (table) => [
    // Two accounts for A@x.com and a@x.com: the identity would split, and an invite or a reset could reach the
    // wrong one (ADR 0002 rule 1).
    uniqueIndex("users_email_lower_unique").on(sql`lower(${table.email})`),
    // "a@x.com " or "a@x.com" + a newline or a tab slipping past the index above as a different value; and an
    // unbounded value in an index. No whitespace or control character anywhere (btrim() alone only strips
    // spaces, which the constraint test showed: a trailing newline passed). A quoted local part with a space,
    // legal in RFC 5322 and never seen in practice, is refused by design; Zod validates the real format.
    check(
      "users_email_check",
      sql`${table.email} !~ '[[:space:][:cntrl:]]' and length(${table.email}) between 3 and 254`,
    ),
    // An empty, blank or enormous name reaching a page or a log line when validation at the boundary is bypassed.
    check("users_name_check", sql`${table.name} ~ '[^[:space:]]' and length(${table.name}) <= 200`),
  ],
);

// ---------------------------------------------------------------------------------------------------------
// organizations: the tenant root. Nothing owns it, so it has no organization_id; it is scoped by its own id.
// ---------------------------------------------------------------------------------------------------------
export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Not unique: two organizations may both be called "Acme" (a unique name would be an enumeration oracle).
    name: text("name").notNull(),
    createdAt: timestamptz("created_at"),
    updatedAt: timestamptz("updated_at"),
  },
  (table) => [
    check(
      "organizations_name_check",
      sql`${table.name} ~ '[^[:space:]]' and length(${table.name}) <= 200`,
    ),
  ],
);

// ---------------------------------------------------------------------------------------------------------
// memberships: tenant-owned. A row is the whole of a person's access to an organization (ADR 0002 rule 6);
// removal deletes the row (rule 7). The role is a property of the membership, never of the user.
// ---------------------------------------------------------------------------------------------------------
export const memberships = pgTable(
  "memberships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // RESTRICT: deleting an organization or a user that still has memberships fails loudly instead of
    // silently wiping a tenant's access list.
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    role: text("role").notNull(),
    createdAt: timestamptz("created_at"),
  },
  (table) => [
    // A duplicate membership would give one person two roles in one organization (ADR 0002 rule 2).
    unique("memberships_organization_id_user_id_unique").on(table.organizationId, table.userId),
    // A fifth role is a privilege no permission matrix knows (ADR 0004 rule 7). The list is ROLES.
    check("memberships_role_check", sql`${table.role} in (${ROLE_LIST})`),
  ],
);

// ---------------------------------------------------------------------------------------------------------
// projects: tenant-owned, the demo resource. Its API and UI come in the Teams phase.
// ---------------------------------------------------------------------------------------------------------
export const projects = pgTable(
  "projects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    // Who created the project; never changes (it drives the `own` scope of ADR 0004). Set by the data layer
    // from the verified context, never from input. A plain foreign key to the global users table: the grants
    // migration also leaves this column, and organization_id, out of the runtime role's UPDATE.
    createdByUserId: uuid("created_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamptz("created_at"),
    updatedAt: timestamptz("updated_at"),
  },
  (table) => [
    // Lets any child of a project point at the PAIR (organization_id, id) with a composite foreign key, so a
    // child in organization A cannot reference a project of organization B (ADR 0001 rule 5, note N57).
    unique("projects_organization_id_id_unique").on(table.organizationId, table.id),
    // Per-organization uniqueness, never global (ADR 0001 rule 4); case-sensitive by decision (note N120).
    unique("projects_organization_id_name_unique").on(table.organizationId, table.name),
    check(
      "projects_name_check",
      sql`${table.name} ~ '[^[:space:]]' and length(${table.name}) <= 200`,
    ),
  ],
);
