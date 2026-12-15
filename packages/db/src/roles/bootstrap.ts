import pg from "pg";
import { type RoleKind } from "./names.js";

// Creates the three database roles and says who may enter which database and schema (register row 19,
// decision note N81). It is a library function: it reads no environment variable, the caller passes the
// URLs (apps/ops reads them through its bootstrap loader, the test harness through its own helper).
//
// What it does, in one transaction and idempotently (a second run changes nothing, and a role that was
// edited by hand is put back):
//   1. one login role per URL, with the user name and password of that URL and no privilege beyond LOGIN;
//   2. the database-level access (CONNECT for the three, CREATE for the migration role) with nothing left
//      to PUBLIC, so a new role has no way in;
//   3. the schema-level access on `public` (USAGE for runtime, USAGE and CREATE for migration), with
//      nothing left to PUBLIC;
//   4. (going-public stop 2) the runtime role's statement_timeout and idle_in_transaction_session_timeout.
// What it does not do: any table-level grant. Those are explicit statements in the reviewed migrations
// and in the pg-boss grant step, checked against a manifest (notes N81 and N82).
//
// No message that this module creates contains a URL or a password. Errors that come from the server
// are passed on as they are: PostgreSQL does not echo the statement or its literals.

void 0;
export class BootstrapError extends Error {
  override name = "BootstrapError";
}

export interface BootstrapOptions {
  /** The admin credential: a role that may create roles. Never held by an application. */
  adminUrl: string;
  runtimeUrl: string;
  migrationUrl: string;
  erasureUrl: string;
}

export interface BootstrapResult {
  /** The database whose access was set. */
  database: string;
  roles: Array<{ kind: RoleKind; name: string; created: boolean }>;
}

export type RoleNames = Record<RoleKind, string>;

interface Credentials {
  name: string;
  password: string;
}

const KINDS: RoleKind[] = ["runtime", "migration", "erasure"];
/** Everything a role may NOT be: it can log in, and nothing else. */
const ROLE_ATTRIBUTES =
  "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT CONNECTION LIMIT -1";
const SAFE_NAME = /^[a-z_][a-z0-9_]*$/;
/**
 * The two timeouts of the RUNTIME role (going-public stop 2; the landing row "Set `statement_timeout` and
 * `idle_in_transaction_session_timeout`", note N137; the owner's choice Q1 = A, note N435), set with `ALTER ROLE ... SET`, so every
 * connection the API and the worker open as that role (their pools, the job sender, pg-boss) gets them, and so would any pool added later.
 *   - statement_timeout 15 s: the longest statement the app runs is a page of the audit log or a pg-boss fetch, milliseconds at this
 *     size. A statement that runs for 15 s is a bug or a lock wait, and it holds a pooled connection (10 per process) and its locks.
 *   - idle_in_transaction_session_timeout 30 s: no code path keeps a transaction open across slow work. The password hash runs before
 *     the transaction (checked in stop 2: every hashPassword and checkPassword call is outside one), and the email handler closes its
 *     transaction before the send (apps/worker/src/handlers.ts). A transaction idle for 30 s is a stuck caller; the server ends it,
 *     and the database module destroys that client instead of reusing it (`runInTransaction`).
 * The startup identity check refuses to start when either is 0 (register row 34), so a database bootstrapped before this change
 * fails at start until `ops bootstrap` is run again. The migration and erasure roles get none: migrations and the partition
 * maintenance can legitimately run longer, and they set their own lock timeouts.
 */
export const RUNTIME_ROLE_SETTINGS = {
  statement_timeout: "15s",
  idle_in_transaction_session_timeout: "30s",
} as const;

/** Errors that two bootstraps running at once can cause. A retry settles them. */
const RETRYABLE = new Set(["23505", "XX000", "40P01", "40001"]);
const MAX_ATTEMPTS = 4;

interface Target {
  host: string;
  port: string;
  database: string;
}

function parse(label: string, url: string): { target: Target; credentials: Credentials } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // The message names the setting, never the value.
    throw new BootstrapError(`the ${label} URL is not a valid URL`);
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  const name = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  if (database === "") throw new BootstrapError(`the ${label} URL names no database`);
  if (name === "") throw new BootstrapError(`the ${label} URL has no user name`);
  if (password === "") throw new BootstrapError(`the ${label} URL has no password`);
  return {
    target: { host: parsed.hostname, port: parsed.port || "5432", database },
    credentials: { name, password },
  };
}

function sameTarget(a: Target, b: Target): boolean {
  return a.host === b.host && a.port === b.port && a.database === b.database;
}

/** Checks the four URLs against each other and returns what the roles need. Pure: it connects to nothing. */
export function planBootstrap(options: BootstrapOptions): {
  database: string;
  roles: Record<RoleKind, Credentials>;
} {
  const admin = parse("admin", options.adminUrl);
  const parsed = {
    runtime: parse("runtime", options.runtimeUrl),
    migration: parse("migration", options.migrationUrl),
    erasure: parse("erasure", options.erasureUrl),
  };
  for (const kind of KINDS) {
    const { target, credentials } = parsed[kind];
    if (!SAFE_NAME.test(credentials.name)) {
      throw new BootstrapError(
        `the ${kind} user name must be lower-case letters, digits and underscores`,
      );
    }
    if (!sameTarget(target, admin.target)) {
      throw new BootstrapError(
        `the ${kind} URL must point at the same server and database as the admin URL`,
      );
    }
    if (credentials.name === admin.credentials.name) {
      throw new BootstrapError(`the ${kind} role must not be the admin user`);
    }
    if (credentials.password === admin.credentials.password) {
      throw new BootstrapError(`the ${kind} password must differ from the admin password`);
    }
  }
  for (let i = 0; i < KINDS.length; i++) {
    for (let j = i + 1; j < KINDS.length; j++) {
      const a = parsed[KINDS[i]!].credentials;
      const b = parsed[KINDS[j]!].credentials;
      if (a.name === b.name) {
        throw new BootstrapError(`the ${KINDS[i]} and ${KINDS[j]} roles must have different names`);
      }
      if (a.password === b.password) {
        throw new BootstrapError(
          `the ${KINDS[i]} and ${KINDS[j]} roles must have different passwords`,
        );
      }
    }
  }
  return {
    database: admin.target.database,
    roles: {
      runtime: parsed.runtime.credentials,
      migration: parsed.migration.credentials,
      erasure: parsed.erasure.credentials,
    },
  };
}

function code(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

interface RoleRow {
  rolsuper: boolean;
  rolinherit: boolean;
  rolcreaterole: boolean;
  rolcreatedb: boolean;
  rolcanlogin: boolean;
  rolreplication: boolean;
  rolbypassrls: boolean;
  rolconnlimit: number;
}

/**
 * The attribute keywords that put a role back to "login and nothing else", for the attributes that differ.
 * Only those are named: PostgreSQL lets a role change an attribute only if it holds that attribute itself,
 * so an admin with CREATEROLE alone (a managed host) is refused for `NOSUPERUSER` and `NOREPLICATION` even
 * though they are already off. Naming only what is wrong keeps the common run, which changes only the
 * password, within what such an admin may do. A real difference that the admin cannot fix is still refused.
 */
function attributeFixes(row: RoleRow): string[] {
  const fixes: string[] = [];
  if (row.rolsuper) fixes.push("NOSUPERUSER");
  if (row.rolcreatedb) fixes.push("NOCREATEDB");
  if (row.rolcreaterole) fixes.push("NOCREATEROLE");
  if (row.rolreplication) fixes.push("NOREPLICATION");
  if (row.rolbypassrls) fixes.push("NOBYPASSRLS");
  if (!row.rolinherit) fixes.push("INHERIT");
  if (row.rolconnlimit !== -1) fixes.push("CONNECTION LIMIT -1");
  return fixes;
}

async function upsertRole(client: pg.Client, { name, password }: Credentials): Promise<boolean> {
  const existing = await client.query<RoleRow>(
    `SELECT rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls, rolconnlimit
       FROM pg_roles WHERE rolname = $1`,
    [name],
  );
  const identifier = client.escapeIdentifier(name);
  const literal = client.escapeLiteral(password);
  if (existing.rowCount === 0) {
    await client.query(`CREATE ROLE ${identifier} WITH ${ROLE_ATTRIBUTES} PASSWORD ${literal}`);
    return true;
  }
  const fixes = attributeFixes(existing.rows[0]!);
  await client.query(`ALTER ROLE ${identifier} WITH LOGIN ${fixes.join(" ")} PASSWORD ${literal}`);
  return false;
}

/**
 * Sets the runtime role's timeouts (RUNTIME_ROLE_SETTINGS) for every database. Idempotent: setting the same value again changes nothing.
 * A role that may not do it (no CREATEROLE, or no ADMIN on the role) gets an error from the server, and the whole bootstrap rolls back.
 */
async function applyRuntimeSettings(client: pg.Client, runtimeName: string): Promise<void> {
  const identifier = client.escapeIdentifier(runtimeName);
  for (const [setting, value] of Object.entries(RUNTIME_ROLE_SETTINGS)) {
    await client.query(`ALTER ROLE ${identifier} SET ${setting} = ${client.escapeLiteral(value)}`);
  }
}

/**
 * The database-level access of the three roles. It is a separate function because the access list of a
 * database is not copied when a database is created from a template: the test harness calls it for every
 * clone (statements run on any connection of the server, as the admin).
 */
export async function applyDatabaseAccess(
  client: pg.Client,
  database: string,
  names: RoleNames,
): Promise<void> {
  const db = client.escapeIdentifier(database);
  const [runtime, migration, erasure] = KINDS.map((kind) => client.escapeIdentifier(names[kind]));
  await client.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
  await client.query(`REVOKE ALL ON DATABASE ${db} FROM ${runtime}, ${migration}, ${erasure}`);
  await client.query(`GRANT CONNECT ON DATABASE ${db} TO ${runtime}, ${migration}, ${erasure}`);
  // TEMPORARY (audit foundation stop 3, the owner's decision of stop 1, note N261): the DEFAULT repair of
  // `ops audit-partitions` holds its copies in TEMPORARY ... ON COMMIT DROP tables, session-private and gone at
  // commit. The migration role can already create permanent tables; a temporary one is strictly less.
  await client.query(`GRANT CREATE, TEMPORARY ON DATABASE ${db} TO ${migration}`);
}

/** The schema-level access on `public`, run on a connection to the database itself. */
export async function applySchemaAccess(client: pg.Client, names: RoleNames): Promise<void> {
  const [runtime, migration, erasure] = KINDS.map((kind) => client.escapeIdentifier(names[kind]));
  await client.query("REVOKE ALL ON SCHEMA public FROM PUBLIC");
  await client.query(`REVOKE ALL ON SCHEMA public FROM ${runtime}, ${migration}, ${erasure}`);
  await client.query(`GRANT USAGE ON SCHEMA public TO ${runtime}`);
  await client.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${migration}`);
}

/**
 * Checks, before anything is committed, that the access really is what the statements above were meant to
 * set. PostgreSQL does not fail a GRANT or REVOKE by someone who may not make it (a role that does not own the
 * database, say): it prints a warning and changes nothing, so without this check a bootstrap could report
 * success and leave the database open or shut. It names what is wrong and never a URL or a password.
 */
async function verifyAccess(client: pg.Client, database: string, names: RoleNames): Promise<void> {
  const wanted: Array<{
    who: string;
    label: string;
    on: "database" | "schema";
    privilege: string;
    expected: boolean;
  }> = [];
  const add = (
    who: string,
    label: string,
    on: "database" | "schema",
    privilege: string,
    expected: boolean,
  ) => wanted.push({ who, label, on, privilege, expected });
  for (const kind of KINDS) add(names[kind], kind, "database", "CONNECT", true);
  add(names.migration, "migration", "database", "CREATE", true);
  add(names.runtime, "runtime", "database", "CREATE", false);
  add(names.erasure, "erasure", "database", "CREATE", false);
  add(names.migration, "migration", "database", "TEMPORARY", true);
  add(names.runtime, "runtime", "database", "TEMPORARY", false);
  add(names.erasure, "erasure", "database", "TEMPORARY", false);
  add("public", "PUBLIC", "database", "CONNECT", false);
  add("public", "PUBLIC", "database", "TEMPORARY", false);
  add(names.runtime, "runtime", "schema", "USAGE", true);
  add(names.runtime, "runtime", "schema", "CREATE", false);
  add(names.migration, "migration", "schema", "USAGE", true);
  add(names.migration, "migration", "schema", "CREATE", true);
  add(names.erasure, "erasure", "schema", "USAGE", false);
  add(names.erasure, "erasure", "schema", "CREATE", false);
  add("public", "PUBLIC", "schema", "USAGE", false);
  add("public", "PUBLIC", "schema", "CREATE", false);

  const wrong: string[] = [];
  for (const item of wanted) {
    const result =
      item.on === "database"
        ? await client.query<{ ok: boolean }>("SELECT has_database_privilege($1, $2, $3) AS ok", [
            item.who,
            database,
            item.privilege,
          ])
        : await client.query<{ ok: boolean }>(
            "SELECT has_schema_privilege($1, 'public', $2) AS ok",
            [item.who, item.privilege],
          );
    if (result.rows[0]!.ok !== item.expected) {
      wrong.push(
        `${item.label} ${item.expected ? "lacks" : "has"} ${item.privilege} on the ${item.on}`,
      );
    }
  }
  if (wrong.length > 0) {
    throw new BootstrapError(
      `the admin could not set the expected access (${wrong.join("; ")}). The admin has to own the database, or be a superuser. Nothing was changed.`,
    );
  }
}

async function bootstrapOnce(
  options: BootstrapOptions,
  plan: ReturnType<typeof planBootstrap>,
): Promise<BootstrapResult> {
  const client = new pg.Client({ connectionString: options.adminUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    try {
      // One bootstrap at a time per database, so two operators cannot interleave.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('saas-platform:bootstrap-roles'))");
      const roles: BootstrapResult["roles"] = [];
      for (const kind of KINDS) {
        const created = await upsertRole(client, plan.roles[kind]);
        roles.push({ kind, name: plan.roles[kind].name, created });
      }
      await applyRuntimeSettings(client, plan.roles.runtime.name);
      const names = Object.fromEntries(
        KINDS.map((kind) => [kind, plan.roles[kind].name]),
      ) as RoleNames;
      await applyDatabaseAccess(client, plan.database, names);
      await applySchemaAccess(client, names);
      await verifyAccess(client, plan.database, names);
      await client.query("COMMIT");
      return { database: plan.database, roles };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * Creates or corrects the three roles and their database- and schema-level access. Safe to run again.
 * Throws a BootstrapError (a message with no URL and no password) for a configuration mistake, and passes
 * on the server's own error otherwise.
 */
export async function bootstrapRoles(options: BootstrapOptions): Promise<BootstrapResult> {
  const plan = planBootstrap(options);
  for (let attempt = 1; ; attempt++) {
    try {
      return await bootstrapOnce(options, plan);
    } catch (error) {
      const retryable = RETRYABLE.has(code(error) ?? "");
      if (!retryable || attempt >= MAX_ATTEMPTS) throw error;
    }
  }
}
