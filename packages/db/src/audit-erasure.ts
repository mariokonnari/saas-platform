import pg from "pg";
import { isUuid } from "./guards.js";
import { ROLE_NAMES } from "./roles/names.js";

// The audit erasure (ADR 0010 "Erasure path" and its amendment of stop 7; register rows 1 and 30; audit foundation
// stop 7). It removes ONE person's personal snapshots (email and display name) from `audit.audit_subjects`, in every
// organization that holds them, and touches nothing else. Read it for five rules:
//
//   1. THE ERASURE ROLE ONLY. The caller passes a connection string; the module refuses to run unless the session's
//      `current_user` is `saas_erasure`. That role holds `SELECT` and `DELETE` on `audit.audit_subjects` and nothing on
//      any other table, and the subjects trigger lets no other role delete a subject (decision D7): the database, not
//      this file, is the limit.
//   2. THE LOOKUP IS READ-ONLY (register row 1, the narrow exception to ADR 0001 rule 5). One statement, in a READ
//      ONLY transaction, finds the organizations that hold the person's subject rows.
//   3. EVERY DELETE NAMES ONE ORGANIZATION AND THE PERSON: `organization_id = $1 AND subject_user_id = $2`, one
//      organization per transaction, with `SET LOCAL lock_timeout`. An organization done is committed; a failure later
//      leaves it done, and the next run finishes the rest (the command is idempotent: a second run finds nothing).
//   4. COUNTS ONLY. The result is the number of organizations and of rows, per organization in the lookup's order,
//      never an id, an email, a name or a driver message.
//   5. LOCKS. A transaction here locks `audit.audit_subjects` and nothing else (the role cannot even name
//      `audit_logs`): the lookup takes ACCESS SHARE, a delete ROW EXCLUSIVE and the row locks of the person's existing
//      rows. A writer recording a new event inserts new rows (ROW EXCLUSIVE on both tables, no conflict), so neither
//      waits for the other; the maintenance command, which locks `audit_logs` then `audit_subjects` in ACCESS
//      EXCLUSIVE mode, waits for an open erasure transaction or makes it wait, but the erasure never asks for
//      `audit_logs`, so the two can never deadlock (test/audit-erasure.test.ts shows each order).
//
// THE SECOND LOOKUP, BY ADDRESS (ADR 0014 D8, orgs-and-invites stop 4b; register rows 1 and 30). An invitee who never had an account
// has snapshots with NO user id: the address copied from the invitation row by the writer. `eraseInviteeSnapshots` finds the
// organizations that hold `lower(email) = lower($1) AND subject_user_id IS NULL` (read-only, rule 2) and deletes those rows one
// organization at a time (rule 3, with the address in place of the user id); a row that names a user is never touched by it (that
// person is erased by user id). The address comes from the caller, which reads it from standard input, never from the command line.
//
// What erasure is NOT (the ADR 0010 amendments): every `audit_logs` row stays unchanged, with the person's user id
// (pseudonymous, not anonymous); the `users` row, the sessions and the memberships stay (account deletion is out of
// scope); and while the account exists, a later event records a NEW snapshot.

export interface AuditErasureOptions {
  /** A connection string for the erasure role. The caller reads it. */
  connectionString: string;
  /** The person: a user id (uuid). */
  userId: string;
  /** How long one statement may wait for a lock: 5 s by default. */
  lockTimeoutMs?: number;
  /** Sees every SQL text the module sends, before it is sent (the tests capture it). */
  onStatement?: (text: string) => void;
}

export interface AuditErasureReport {
  /** How many organizations held subject rows of the person when the lookup ran. */
  organizations: number;
  /** The rows deleted in each of them, in the lookup's order (no organization id is reported). */
  deletedPerOrganization: number[];
  /** Their sum. */
  deletedRows: number;
}

/** A refusal of the module itself, or a failed statement: its message holds no value from a row. */
export class AuditErasureError extends Error {
  override name = "AuditErasureError";
  /** The SQLSTATE of a failed statement, or undefined for a refusal before any. */
  readonly code: string | undefined;
  /** What was already erased (committed) when it failed. */
  readonly partial: AuditErasureReport | undefined;

  constructor(message: string, code?: string, partial?: AuditErasureReport) {
    super(message);
    this.code = code;
    this.partial = partial;
  }
}

const LOOKUP =
  "SELECT DISTINCT organization_id::text AS organization_id FROM audit.audit_subjects WHERE subject_user_id = $1::uuid ORDER BY 1";
const ERASE =
  "DELETE FROM audit.audit_subjects WHERE organization_id = $1::uuid AND subject_user_id = $2::uuid";
const LOOKUP_INVITEE =
  "SELECT DISTINCT organization_id::text AS organization_id FROM audit.audit_subjects WHERE subject_user_id IS NULL AND lower(email) = lower($1) ORDER BY 1";
const ERASE_INVITEE =
  "DELETE FROM audit.audit_subjects WHERE organization_id = $1::uuid AND subject_user_id IS NULL AND lower(email) = lower($2)";

/** The users CHECK on an address: 3 to 254 characters, no white space or control character. */
const ADDRESS = /^[^\s\p{Cc}]{3,254}$/u;

export interface InviteeErasureOptions extends Omit<AuditErasureOptions, "userId"> {
  /** The invitee's address, as typed on standard input (trimmed here; compared in any case). Never logged, never in a result. */
  email: string;
}

/** `ops erasure --user <uuid>`: deletes the person's subject rows, one organization at a time. */
export async function eraseAuditSubjects(
  options: AuditErasureOptions,
): Promise<AuditErasureReport> {
  if (!isUuid(options.userId)) {
    throw new AuditErasureError("the user id is not a uuid; nothing was changed");
  }
  return runErasure(options, LOOKUP, ERASE, options.userId);
}

/** `ops erasure --email-stdin`: deletes an invitee's snapshots that carry no user id (ADR 0014 D8), one organization at a time. */
export async function eraseInviteeSnapshots(
  options: InviteeErasureOptions,
): Promise<AuditErasureReport> {
  const email = typeof options.email === "string" ? options.email.trim() : "";
  if (!ADDRESS.test(email)) {
    throw new AuditErasureError("the address is not a valid address; nothing was changed");
  }
  return runErasure(options, LOOKUP_INVITEE, ERASE_INVITEE, email);
}

/** The shared body: the role check, the read-only lookup, then one DELETE per organization (rules 1 to 5 above). */
async function runErasure(
  options: Omit<AuditErasureOptions, "userId">,
  lookup: string,
  erase: string,
  subject: string,
): Promise<AuditErasureReport> {
  const lockTimeoutMs = options.lockTimeoutMs ?? 5000;
  if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs < 1) {
    throw new AuditErasureError("lockTimeoutMs must be a positive integer; nothing was changed");
  }
  const client = new pg.Client({ connectionString: options.connectionString });
  // An idle client error (the server going away) must not crash the process with a message that could name the host.
  client.on("error", () => undefined);
  const send = (text: string, values?: unknown[]) => {
    options.onStatement?.(text);
    return client.query<Record<string, unknown>>(text, values);
  };
  const report: AuditErasureReport = {
    organizations: 0,
    deletedPerOrganization: [],
    deletedRows: 0,
  };
  await client.connect();
  try {
    const who = await send("SELECT current_user::text AS name");
    if (who.rows[0]?.name !== ROLE_NAMES.erasure) {
      throw new AuditErasureError(
        `the connection must use the user ${ROLE_NAMES.erasure}; nothing was changed`,
      );
    }

    // The lookup (register row 1): read-only, its own transaction.
    await send("BEGIN READ ONLY");
    await send(`SET LOCAL lock_timeout = ${lockTimeoutMs}`);
    const found = await send(lookup, [subject]);
    await send("COMMIT");
    const organizations = found.rows.map((row) => String(row.organization_id));
    report.organizations = organizations.length;

    for (const organizationId of organizations) {
      await send("BEGIN");
      await send(`SET LOCAL lock_timeout = ${lockTimeoutMs}`);
      const deleted = await send(erase, [organizationId, subject]);
      await send("COMMIT");
      report.deletedPerOrganization.push(deleted.rowCount ?? 0);
      report.deletedRows += deleted.rowCount ?? 0;
    }
    return report;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (error instanceof AuditErasureError) throw error;
    const code = (error as { code?: unknown }).code;
    throw new AuditErasureError(
      "a statement failed; the organizations already done stay erased, run the command again to finish",
      typeof code === "string" ? code : "UNKNOWN",
      { ...report, deletedPerOrganization: [...report.deletedPerOrganization] },
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}
