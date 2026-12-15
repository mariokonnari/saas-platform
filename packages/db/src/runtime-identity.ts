import { ROLE_NAMES } from "./roles/names.js";

// The startup identity check of the API and the worker (going-public stop 2; the landing row "The API and the worker do not check which
// database user they are connected as", note N408; register row 34). Every isolation rule that rests on the runtime role's grants (the
// column grants, the append-only audit tables, no DDL) is void if the process is connected as a more powerful user: a superuser passes
// every grant. So before the API listens and before the worker takes a job, each asks the database who it is, and refuses to start
// unless it is `saas_runtime` without superuser.
//
// The two timeouts are checked in the same statement (the owner's choice Q1 = A, note N435): `ops bootstrap` sets them on the runtime
// role (`ALTER ROLE ... SET`), so a database whose roles were made before that change, or by hand, has them at 0 (no limit). A forgotten
// re-run of the bootstrap then stops the start instead of passing silently.
//
// The values read are the SESSION's effective settings, what really applies to this connection (a role setting, or a URL option), not
// the catalog row. Every problem is a fixed sentence: the user name is part of the URL and is never written out.

/** What the check reads, in one statement. */
export interface RuntimeIdentity {
  name: string;
  superuser: boolean;
  statementTimeoutMs: number;
  idleInTransactionTimeoutMs: number;
}

/** The smallest client this needs: one query with no parameters. Structural on purpose, so this file imports no driver. */
export interface IdentityClient {
  query(text: string): Promise<{ rows: unknown[] }>;
}

/**
 * One statement. `pg_roles` and `pg_settings` are readable by every role; `setting` is in milliseconds for both timeouts. The cast to
 * text and to bigint keeps the answer's types plain whatever the driver does with `name` and `int8`.
 */
export const IDENTITY_STATEMENT = `SELECT current_user::text AS name,
       r.rolsuper AS superuser,
       (SELECT s.setting FROM pg_settings s WHERE s.name = 'statement_timeout') AS statement_timeout_ms,
       (SELECT s.setting FROM pg_settings s WHERE s.name = 'idle_in_transaction_session_timeout') AS idle_ms
  FROM pg_roles r
 WHERE r.rolname = current_user`;

/** Reads the identity on a connection the caller checked out. A malformed answer is an error, never a pass. */
export async function readRuntimeIdentity(client: IdentityClient): Promise<RuntimeIdentity> {
  const { rows } = await client.query(IDENTITY_STATEMENT);
  const row = rows[0] as
    | { name?: unknown; superuser?: unknown; statement_timeout_ms?: unknown; idle_ms?: unknown }
    | undefined;
  if (
    rows.length !== 1 ||
    row === undefined ||
    typeof row.name !== "string" ||
    typeof row.superuser !== "boolean"
  ) {
    throw new Error("the identity check got an unexpected answer from the database");
  }
  return {
    name: row.name,
    superuser: row.superuser,
    statementTimeoutMs: Number(row.statement_timeout_ms),
    idleInTransactionTimeoutMs: Number(row.idle_ms),
  };
}

/**
 * Why this identity may not run the API or the worker: fixed sentences, empty when it may. Each half is its own sentence, so a test can
 * show that removing either one is noticed. A timeout that is not a positive number (0 means no limit) is refused.
 */
export function runtimeIdentityProblems(identity: RuntimeIdentity): string[] {
  const problems: string[] = [];
  if (identity.name !== ROLE_NAMES.runtime) {
    problems.push(`connects as a user other than the runtime role (${ROLE_NAMES.runtime})`);
  }
  if (identity.superuser) problems.push("connects as a superuser");
  if (!(identity.statementTimeoutMs > 0)) {
    problems.push(
      "connects with no statement_timeout (run ops bootstrap: it sets it on the runtime role)",
    );
  }
  if (!(identity.idleInTransactionTimeoutMs > 0)) {
    problems.push(
      "connects with no idle_in_transaction_session_timeout (run ops bootstrap: it sets it on the runtime role)",
    );
  }
  return problems;
}
