// ADR 0001 rule 6: every table is declared tenant-owned or global, with a reason, and CI fails on one that is not.
// This file is the declaration; test/classification.test.ts compares it with the catalog of a migrated database.
// It holds data only, imports nothing and is not exported from the package entry: a new table is a new line here,
// in the same change as the migration that creates it.

/**
 * A table of schema `public`, or of a schema declared `tenant-tables` (today `audit`), keyed `schema.table`. A view,
 * a materialized view or a foreign table there needs a line too (a view can only be `global`: it has no NOT NULL
 * `organization_id` with a foreign key to give).
 * - `global`: not owned by one organization (no `organization_id`).
 * - `tenant-owned`, `scopedBy: "organization_id"`: every row belongs to one organization through a NOT NULL
 *   `organization_id` that has a foreign key to `organizations`.
 * - `tenant-owned`, `scopedBy: "id"`: the tenant root. Its rows ARE the tenants, so it is scoped by its own id.
 *   Only `public.organizations` may be this (the test fails on any other).
 */
export type TableDeclaration =
  | { readonly kind: "global"; readonly reason: string }
  | {
      readonly kind: "tenant-owned";
      readonly scopedBy: "organization_id" | "id";
      readonly reason: string;
    };

/**
 * A schema that is not `public`.
 * - `infrastructure`: machinery of a library or of the migration tool, not product data. The declaration covers every
 *   table in it, and the test fails if one of them has an `organization_id` or a foreign key to the tenant root.
 * - `tenant-tables`: product data outside `public` (the audit tables, ADR 0010 amendment of 2026-11-13, decision D1).
 *   The declaration covers NO table: each one needs its own line in TABLE_DECLARATIONS, and an undeclared one fails
 *   (note N131 (c): a schema-wide declaration would hide tenant-owned tables).
 */
export interface SchemaDeclaration {
  readonly kind: "infrastructure" | "tenant-tables";
  readonly reason: string;
}

/** Every table of `public` and of each `tenant-tables` schema, keyed `schema.table`. A one-line reason each (ADR 0001 rule 6). */
export const TABLE_DECLARATIONS: Readonly<Record<string, TableDeclaration>> = {
  "public.users": {
    kind: "global",
    reason:
      "A person exists once and joins any number of organizations through memberships, so a user row has no organization of its own.",
  },
  "public.user_credentials": {
    kind: "global",
    reason:
      "A password hash belongs to one person, who exists once across organizations (ADR 0013 D2); it carries no organization_id.",
  },
  "public.sessions": {
    kind: "global",
    reason:
      "Identity-only by design: a session names a user and carries no organization_id and no role; membership is looked up per request (ADR 0003 rule 1).",
  },
  "public.auth_tokens": {
    kind: "global",
    reason:
      "Single-use emailed tokens for email verification and password reset belong to a person, before and outside any organization (ADR 0013).",
  },
  "public.rate_limits": {
    kind: "global",
    reason:
      "Counters keyed by a hash of an IP address or of a submitted email, for requests that have no organization (login, sign-up, forgot-password).",
  },
  "public.organizations": {
    kind: "tenant-owned",
    scopedBy: "id",
    reason:
      "The tenant root: a row is the tenant itself, so it is scoped by its own id and has no organization_id column.",
  },
  "public.memberships": {
    kind: "tenant-owned",
    scopedBy: "organization_id",
    reason:
      "Which user holds which role in which organization; every row belongs to one organization.",
  },
  "public.projects": {
    kind: "tenant-owned",
    scopedBy: "organization_id",
    reason: "The product's first tenant-owned resource; every project belongs to one organization.",
  },
  "public.invitations": {
    kind: "tenant-owned",
    scopedBy: "organization_id",
    reason:
      "A pending invitation into one organization (ADR 0014); it grants no access until accepted, and every row belongs to that organization.",
  },
  "public.demo_organizations": {
    kind: "tenant-owned",
    scopedBy: "organization_id",
    reason:
      "Marks one organization as a demo and holds when it ends (ADR 0016, amendment of 2026-12-22, C3 A); its key is the organization itself.",
  },
  "public.demo_members": {
    kind: "tenant-owned",
    scopedBy: "organization_id",
    reason:
      "A passwordless person of one demo organization (C3 A): the demo mark lives here, never on users, which is global, or on sessions (ADR 0003 rule 1).",
  },
  "public.demo_inbox": {
    kind: "tenant-owned",
    scopedBy: "organization_id",
    reason:
      "A demo invitation's message with its link (C5 A, register row 38), in one demo organization; its key to demo_organizations refuses a real one.",
  },
  "audit.audit_logs": {
    kind: "tenant-owned",
    scopedBy: "organization_id",
    reason:
      "The append-only audit log (ADR 0010): every event happened in one organization, and the row holds ids, types and roles only.",
  },
  "audit.audit_subjects": {
    kind: "tenant-owned",
    scopedBy: "organization_id",
    reason:
      "The erasable personal details of an event's actor and target (ADR 0010 P2), tied to its event in the same organization by the composite foreign key.",
  },
};

/**
 * Every schema other than `public` (ADR 0001 amendment of 2026-10-21, register row 5).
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
  audit: {
    kind: "tenant-tables",
    reason:
      "The two audit tables (ADR 0010, decision D1), in their own schema so the erasure role reaches them without USAGE on public; each is declared above.",
  },
};
