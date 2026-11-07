// ADR 0001 rule 6: every table is declared tenant-owned or global, with a reason, and CI fails on one that is not.
// This file is the declaration; test/classification.test.ts compares it with the catalog of a migrated database.
// It holds data only, imports nothing and is not exported from the package entry: a new table is a new line here,
// in the same change as the migration that creates it.

/**
 * A table in schema `public`. A view, a materialized view or a foreign table in `public` needs a line here too
 * (a view can only be `global`: it has no NOT NULL `organization_id` with a foreign key to give).
 * - `global`: not owned by one organization (no `organization_id`).
 * - `tenant-owned`, `scopedBy: "organization_id"`: every row belongs to one organization through a NOT NULL
 *   `organization_id` that has a foreign key to `organizations`.
 * - `tenant-owned`, `scopedBy: "id"`: the tenant root. Its rows ARE the tenants, so it is scoped by its own id.
 *   Only `organizations` may be this (the test fails on any other).
 */
export type TableDeclaration =
  | { readonly kind: "global"; readonly reason: string }
  | {
      readonly kind: "tenant-owned";
      readonly scopedBy: "organization_id" | "id";
      readonly reason: string;
    };

/** A whole schema that is not `public`: machinery of a library or of the migration tool, not product data. */
export interface SchemaDeclaration {
  readonly kind: "infrastructure";
  readonly reason: string;
}

/** Every table of schema `public`. A one-line reason each (ADR 0001 rule 6). */
export const TABLE_DECLARATIONS: Readonly<Record<string, TableDeclaration>> = {
  users: {
    kind: "global",
    reason:
      "A person exists once and joins any number of organizations through memberships, so a user row has no organization of its own.",
  },
  user_credentials: {
    kind: "global",
    reason:
      "A password hash belongs to one person, who exists once across organizations (ADR 0013 D2); it carries no organization_id.",
  },
  sessions: {
    kind: "global",
    reason:
      "Identity-only by design: a session names a user and carries no organization_id and no role; membership is looked up per request (ADR 0003 rule 1).",
  },
  auth_tokens: {
    kind: "global",
    reason:
      "Single-use emailed tokens for email verification and password reset belong to a person, before and outside any organization (ADR 0013).",
  },
  rate_limits: {
    kind: "global",
    reason:
      "Counters keyed by a hash of an IP address or of a submitted email, for requests that have no organization (login, sign-up, forgot-password).",
  },
  organizations: {
    kind: "tenant-owned",
    scopedBy: "id",
    reason:
      "The tenant root: a row is the tenant itself, so it is scoped by its own id and has no organization_id column.",
  },
  memberships: {
    kind: "tenant-owned",
    scopedBy: "organization_id",
    reason:
      "Which user holds which role in which organization; every row belongs to one organization.",
  },
  projects: {
    kind: "tenant-owned",
    scopedBy: "organization_id",
    reason: "The product's first tenant-owned resource; every project belongs to one organization.",
  },
};

/**
 * Every schema other than `public`, declared as a whole (ADR 0001 amendment of 2026-10-21, register row 5).
 * PostgreSQL's own schemas (`pg_catalog`, `information_schema`, `pg_toast` and the temporary ones) are not
 * listed: the test skips them by name.
 */
export const SCHEMA_DECLARATIONS: Readonly<Record<string, SchemaDeclaration>> = {
  drizzle: {
    kind: "infrastructure",
    reason:
      "Holds __drizzle_migrations, the history of applied migrations that the migration role writes; no tenant data.",
  },
  pgboss: {
    kind: "infrastructure",
    reason:
      "pg-boss's queue tables (ADR 0005, register row 5): the library owns them, they cannot carry organization_id, and payloads carry ids only.",
  },
};
