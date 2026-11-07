// The four tables of the data foundation (data foundation sub-step 3; notes N120 and N126). Registered raw-SQL
// module (exceptions-register row 21): the CHECK constraints and the expression index below are written with
// the `sql` tag because the query builder cannot express them. This file defines tables and runs no query.
//
// Classification (ADR 0001 rule 6; the classification test of sub-step 4 reads the same facts from the catalog):
//   users          global       a person's identity spans organizations (ADR 0002)
//   organizations  tenant root  the tenant itself, scoped by its own `id` (ADR 0002)
//   memberships    tenant-owned carries organization_id; the role lives here, never on the user (ADR 0002 rule 3)
//   projects       tenant-owned carries organization_id; the demo resource (project brief)
//   user_credentials, sessions, auth_tokens, rate_limits (auth step, ADR 0013): all GLOBAL, none carries an
//                  organization_id: they hold who a person is and how they prove it, which spans organizations
//                  (ADR 0003: a session is identity-only). Their foreign keys to users are ON DELETE CASCADE, a
//                  deliberate exception to the RESTRICT of the four tables above (note N191).
//
// Every constraint says in a comment which attack or bug it prevents. The migration that creates them is
// generated from this file (`pnpm --filter @saas/db generate`) and reviewed; the grants are a second,
// hand-written migration, so that the access review is its own file.
import { AUTH_TOKEN_PURPOSES, ROLES } from "@saas/shared";
import { sql } from "drizzle-orm";
import {
  check,
  customType,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/** A timestamp column: `timestamptz`, set by the database, never null. */
const timestamptz = (name: string) =>
  timestamp(name, { withTimezone: true }).notNull().defaultNow();

/** A `bytea` column (Drizzle has no built-in one). Used only for SHA-256 digests, which the CHECKs below hold to 32 bytes. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

/** The token purposes as the SQL list of the CHECK. The input is the constant AUTH_TOKEN_PURPOSES, never a request value. */
const PURPOSE_LIST = sql.raw(AUTH_TOKEN_PURPOSES.map((purpose) => `'${purpose}'`).join(", "));

/** The role names as the SQL list of the CHECK. The input is the constant ROLES, never a request value. */
const ROLE_LIST = sql.raw(ROLES.map((role) => `'${role}'`).join(", "));

// ---------------------------------------------------------------------------------------------------------
// users: global. No credential columns: the password hash lives in user_credentials (ADR 0013 D2).
// ---------------------------------------------------------------------------------------------------------
export const users = pgTable(
  "users",
  {
    // uuid v4 from gen_random_uuid() (core since PostgreSQL 13): unguessable, no extension, no version coupling.
    id: uuid("id").primaryKey().defaultRandom(),
    // Stored as typed; compared only through lower() (note N58). Uniqueness is the index below.
    email: text("email").notNull(),
    name: text("name").notNull(),
    // NULL until the person uses the emailed link (ADR 0013 D1). An address nobody has proven is never treated as
    // owned. The runtime role may UPDATE only this column of users (the grants migration).
    emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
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

// ---------------------------------------------------------------------------------------------------------
// The auth tables (ADR 0013). All global. Expiry and windows are decided by the DATABASE clock (now()), never the
// application's: the repositories of stop 1b write the expressions, the tests backdate rows as the migration role.
// ---------------------------------------------------------------------------------------------------------

// user_credentials: the password hash, one row per user (ADR 0013 D2). A person who has not yet used the emailed link
// has no row; a later OAuth user would have none either.
export const userCredentials = pgTable(
  "user_credentials",
  {
    // The primary key IS the foreign key: two passwords for one user cannot exist. CASCADE: a credential is
    // meaningless without its user (note N191).
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    passwordHash: text("password_hash").notNull(),
    // The moment the password last changed: what a session issued earlier is judged against.
    passwordChangedAt: timestamptz("password_changed_at"),
  },
  (table) => [
    // A plaintext password, or another algorithm's output, stored by a bug: only an argon2id PHC string is accepted
    // (ADR 0013 D7), and an unbounded value is refused.
    check(
      "user_credentials_password_hash_check",
      sql`starts_with(${table.passwordHash}, '$argon2id$') and length(${table.passwordHash}) <= 255`,
    ),
  ],
);

// sessions: one row per logged-in browser (ADR 0003, ADR 0013). Identity only: no organization, no role.
export const sessions = pgTable(
  "sessions",
  {
    // SHA-256 of the cookie value; the cookie value itself is never stored (ADR 0003 rule 2).
    idHash: bytea("id_hash").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // 32 random bytes as base64url, rotated with the session id (ADR 0013 D3).
    csrfToken: text("csrf_token").notNull(),
    createdAt: timestamptz("created_at"),
    lastSeenAt: timestamptz("last_seen_at"),
    idleExpiresAt: timestamp("idle_expires_at", { withTimezone: true }).notNull(),
    absoluteExpiresAt: timestamp("absolute_expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    // "Log out everywhere" deletes by user, and a cascade from users finds a user's sessions by this column: without
    // the index both scan the whole table. It is the only index here besides the keys (note N191).
    index("sessions_user_id_idx").on(table.userId),
    // A stored value that is not a SHA-256 digest (a raw cookie value stored by mistake, or an empty one).
    check("sessions_id_hash_check", sql`length(${table.idHash}) = 32`),
    // An empty, short or oversized CSRF token: an empty token would make "the header equals the stored value" true
    // for a client that sends no header value at all. Exactly 43 base64url characters, the encoding of 32 bytes.
    check("sessions_csrf_token_check", sql`${table.csrfToken} ~ '^[A-Za-z0-9_-]{43}$'`),
    // Sliding the idle expiry past the hard maximum (ADR 0003 rule 5), enforced by the database whatever the code does.
    check(
      "sessions_idle_before_absolute_check",
      sql`${table.idleExpiresAt} <= ${table.absoluteExpiresAt}`,
    ),
  ],
);

// auth_tokens: single-use emailed tokens for email verification and password reset, stored hashed (ADR 0013).
export const authTokens = pgTable(
  "auth_tokens",
  {
    // SHA-256 of the token in the emailed link; the token is never stored, so a leaked table opens no link.
    tokenHash: bytea("token_hash").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    purpose: text("purpose").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    // Set by the one statement that uses the token; NULL while the token is live (single use).
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamptz("created_at"),
  },
  (table) => [
    // At most one live token per user and purpose: a resend replaces the first link instead of leaving two valid
    // ones (ADR 0005, ADR 0013). A partial index; its predicate is an `sql` literal, never eq() (issue #4790).
    uniqueIndex("auth_tokens_live_user_purpose_unique")
      .on(table.userId, table.purpose)
      .where(sql`${table.consumedAt} is null`),
    // A stored value that is not a SHA-256 digest.
    check("auth_tokens_token_hash_check", sql`length(${table.tokenHash}) = 32`),
    // A verification token usable as a reset token, or any third purpose. The list is AUTH_TOKEN_PURPOSES.
    check("auth_tokens_purpose_check", sql`${table.purpose} in (${PURPOSE_LIST})`),
    // An immortal token, or one that was born expired and could never be used.
    check("auth_tokens_expires_after_created_check", sql`${table.expiresAt} > ${table.createdAt}`),
  ],
);

// rate_limits: one counter per bucket, key and fixed window (ADR 0013 D4). The key is a hash of an IP or of a
// submitted email, never the raw value. No foreign key: a counter outlives nothing and belongs to no user.
export const rateLimits = pgTable(
  "rate_limits",
  {
    bucket: text("bucket").notNull(),
    keyHash: bytea("key_hash").notNull(),
    // The START of the fixed window as a timestamptz computed in the database
    // (to_timestamp(floor(extract(epoch from now()) / seconds) * seconds)): a plain timestamp, so a test backdates a
    // window with ordinary arithmetic and the cleanup is "window_start < now() - interval".
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    count: integer("count").notNull(),
  },
  (table) => [
    // The composite key IS the counter's identity: one row per bucket, key and window, which the single
    // INSERT ... ON CONFLICT DO UPDATE statement of stop 4 relies on.
    primaryKey({
      name: "rate_limits_pkey",
      columns: [table.bucket, table.keyHash, table.windowStart],
    }),
    // A bucket name that is empty, unbounded or not a plain lowercase word list (the names are constants in code).
    check("rate_limits_bucket_check", sql`${table.bucket} ~ '^[a-z][a-z-]{0,39}$'`),
    // A stored value that is not a SHA-256 digest: in particular, a raw IP or a raw email address.
    check("rate_limits_key_hash_check", sql`length(${table.keyHash}) = 32`),
    // A negative counter, which would give an attacker extra attempts.
    check("rate_limits_count_check", sql`${table.count} >= 0`),
  ],
);
