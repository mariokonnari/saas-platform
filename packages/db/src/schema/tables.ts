// The four tables of the data foundation (data foundation sub-step 3; notes N120 and N126). Registered raw-SQL
// module (exceptions-register row 21): the CHECK constraints and the expression index below are written with
// the `sql` tag because the query builder cannot express them. This file defines tables and runs no query.
//
// Classification (ADR 0001 rule 6; the classification test of sub-step 4 reads the same facts from the catalog):
//   users          global       a person's identity spans organizations (ADR 0002)
//   organizations  tenant root  the tenant itself, scoped by its own `id` (ADR 0002)
//   memberships    tenant-owned carries organization_id; the role lives here, never on the user (ADR 0002 rule 3)
//   projects       tenant-owned carries organization_id; the demo resource (project brief)
//   invitations    tenant-owned carries organization_id; a pending invitation is NOT a membership (ADR 0002 rule 5, ADR 0014)
//   demo_organizations, demo_members, demo_inbox (going-public stop 6, ADR 0016's amendment of 2026-12-22): tenant-owned, each
//                  with organization_id; a demo is marked by rows of its organization, never by a column of users or sessions
//   user_credentials, sessions, auth_tokens, rate_limits (auth step, ADR 0013): all GLOBAL, none carries an
//                  organization_id: they hold who a person is and how they prove it, which spans organizations
//                  (ADR 0003: a session is identity-only). Their foreign keys to users are ON DELETE CASCADE, a
//                  deliberate exception to the RESTRICT of the four tables above (note N191).
//
// Every constraint says in a comment which attack or bug it prevents. The migration that creates them is
// generated from this file (`pnpm --filter @saas/db generate`) and reviewed; the grants are a second,
// hand-written migration, so that the access review is its own file.
import { AUTH_TOKEN_PURPOSES, INVITATION_ROLES, ROLES } from "@saas/shared";
import { sql } from "drizzle-orm";
import {
  check,
  customType,
  foreignKey,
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

/** The roles an invitation may grant, as the SQL list of its CHECK. The input is the constant INVITATION_ROLES (no owner). */
const INVITATION_ROLE_LIST = sql.raw(INVITATION_ROLES.map((role) => `'${role}'`).join(", "));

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
    // "List my organizations" (register row 10) reads a person's memberships by user_id; the unique key above leads with
    // organization_id, so without this index that read scans every membership of every tenant (orgs-and-invites stop 2).
    index("memberships_user_id_idx").on(table.userId),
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
// invitations: tenant-owned (ADR 0014, orgs-and-invites stop 2). A pending invitation grants no access (ADR 0002 rule 5):
// it becomes a membership only when the invited person accepts. Accepting or revoking deletes the row; the audit log keeps
// the history. The repository arrives in stop 4; until then the leak suite lists the table as not yet reached.
// ---------------------------------------------------------------------------------------------------------
export const invitations = pgTable(
  "invitations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // RESTRICT, as every tenant-owned table: deleting an organization that still has invitations fails loudly.
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    // Stored as typed; compared only through lower(), as users.email (note N58).
    email: text("email").notNull(),
    role: text("role").notNull(),
    // SHA-256 of the token in the emailed link, written by the invitation job (stop 4); NULL until that job has run
    // ("Not sent"). The token itself is never stored and never in a job payload (ADR 0005 rule 3).
    tokenHash: bytea("token_hash"),
    // Who invited, set by the data layer from the verified context, never from input (stop 4). RESTRICT: the inviter's
    // account cannot be removed while the invitation exists.
    invitedByUserId: uuid("invited_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamptz("created_at"),
    // Seven days, on the DATABASE clock (ADR 0014). The runtime role is granted no INSERT on this column (migration 0007),
    // so the application cannot choose an expiry: the default is the only way a value gets here.
    expiresAt: timestamp("expires_at", { withTimezone: true })
      .notNull()
      .default(sql`now() + interval '7 days'`),
  },
  (table) => [
    // Lets a lookup, and any future child, use the PAIR (organization_id, id): an invitation id from organization B is not
    // found through organization A (ADR 0011 rule 6, ADR 0001 rule 5).
    unique("invitations_organization_id_id_unique").on(table.organizationId, table.id),
    // One live invitation per organization and address: two would be an email-bombing amplifier and two links to the
    // same seat. Case-insensitive, as users.email: A@x.com and a@x.com are one address (note N58).
    uniqueIndex("invitations_organization_id_email_lower_unique").on(
      table.organizationId,
      sql`lower(${table.email})`,
    ),
    // One token opens one invitation: a hash shared by two rows would make one link accept the wrong invitation.
    unique("invitations_token_hash_unique").on(table.tokenHash),
    // The same rule as users.email: a space, tab or newline (header and log injection, a near-duplicate past the lower()
    // index) and an unbounded value in an index.
    check(
      "invitations_email_check",
      sql`${table.email} !~ '[[:space:][:cntrl:]]' and length(${table.email}) between 3 and 254`,
    ),
    // A link that makes an owner (ADR 0014 D4). The list is INVITATION_ROLES: every role but the owner.
    check("invitations_role_check", sql`${table.role} in (${INVITATION_ROLE_LIST})`),
    // A stored value that is not a SHA-256 digest (a raw token stored by mistake): a leaked table must open no link.
    check("invitations_token_hash_check", sql`length(${table.tokenHash}) = 32`),
    // An immortal invitation, or one born expired.
    check("invitations_expires_after_created_check", sql`${table.expiresAt} > ${table.createdAt}`),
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

// ---------------------------------------------------------------------------------------------------------
// The demo tables (going-public stop 6, sub-step 6.1; ADR 0016's amendment of 2026-12-22, C3 A; notes N448 to N450). All
// three are TENANT-OWNED. A demo is marked by rows that belong to its organization, never by a column of users (a global
// table has no organization_id) or of sessions (ADR 0003 rule 1: identity only). Each has the foreign key to organizations
// that the classification asks of every tenant-owned table, AND a key to demo_organizations, so a demo row can exist only
// for an organization that is a demo. Every key is RESTRICT, as on every tenant table (note N126), except demo_inbox's key
// to its invitation, which CASCADEs (the owner's choice at 6.1, N450): accept, register, revoke and the replacement of an
// expired invitation delete the invitation row, and its message goes with it, so a raw link lives only as long as the
// invitation it opens.
// ---------------------------------------------------------------------------------------------------------

// demo_organizations: which organizations are demos, and until when (C2 A: sealed at expiry, never deleted here).
export const demoOrganizations = pgTable(
  "demo_organizations",
  {
    // The primary key IS the foreign key: an organization is a demo at most once.
    organizationId: uuid("organization_id")
      .primaryKey()
      .references(() => organizations.id, { onDelete: "restrict" }),
    createdAt: timestamptz("created_at"),
    // 24 hours on the DATABASE clock (N449 Q3). The runtime role may INSERT only organization_id (migration 0011), so the
    // application cannot choose a demo's length: the default is the only way a value gets here.
    expiresAt: timestamp("expires_at", { withTimezone: true })
      .notNull()
      .default(sql`now() + interval '24 hours'`),
  },
  (table) => [
    // An immortal demo, or a demo of any other length (a session clamped to it would then outlive the 24 hours).
    check(
      "demo_organizations_expires_check",
      sql`${table.expiresAt} = ${table.createdAt} + interval '24 hours'`,
    ),
  ],
);

// demo_members: the passwordless people of a demo (fictional users made by the seed or by the demo accept). A users row with a
// demo_members row is a demo user; it has no user_credentials row, so the login form can never open it.
export const demoMembers = pgTable(
  "demo_members",
  {
    // The primary key IS the user: a demo user belongs to exactly one demo, so a switch can never reach another demo's people
    // through a second row. RESTRICT, as every tenant table.
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "restrict" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
  },
  (table) => [
    // A demo member of an organization that is not a demo: a real organization's member made passwordless and switchable.
    foreignKey({
      name: "demo_members_demo_organizations_fk",
      columns: [table.organizationId],
      foreignColumns: [demoOrganizations.organizationId],
    }).onDelete("restrict"),
    // The switch's list of a demo's people, and both keys above (foreign-key-indexes.test.ts).
    index("demo_members_organization_id_idx").on(table.organizationId),
  ],
);

// demo_inbox: a demo invitation's message with its RAW link (register row 38; C5 A). The one table that holds a raw token at
// rest, and only for a demo: the key to demo_organizations makes the database refuse a row for a real organization (M16).
export const demoInbox = pgTable(
  "demo_inbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    invitationId: uuid("invitation_id").notNull(),
    // The token of the link, as the worker made it (32 random bytes as base64url). The invitation stores only its hash, and
    // the demo accept compares the hash of what the browser presents with that, never this column (row 37).
    linkToken: text("link_token").notNull(),
    createdAt: timestamptz("created_at"),
  },
  (table) => [
    // A raw token for a real organization (the owner's addition, N449): only a demo has an inbox.
    foreignKey({
      name: "demo_inbox_demo_organizations_fk",
      columns: [table.organizationId],
      foreignColumns: [demoOrganizations.organizationId],
    }).onDelete("restrict"),
    // A message for an invitation of another organization (the pair, ADR 0001 rule 5). CASCADE (N450): the message dies with
    // its invitation (accepted, revoked or replaced), so no dead raw token stays at rest.
    foreignKey({
      name: "demo_inbox_invitation_fk",
      columns: [table.organizationId, table.invitationId],
      foreignColumns: [invitations.organizationId, invitations.id],
    }).onDelete("cascade"),
    // Two messages for one invitation: a resend replaces the link (the earlier one stops working, ADR 0014).
    unique("demo_inbox_organization_id_invitation_id_unique").on(
      table.organizationId,
      table.invitationId,
    ),
    // Anything that is not a token of the worker's shape: an address, a whole URL or a hash stored by mistake.
    check("demo_inbox_link_token_check", sql`${table.linkToken} ~ '^[A-Za-z0-9_-]{43}$'`),
  ],
);
