import { parseAuditEvent, type AuditMetadata, type UserAuditAction } from "@saas/shared";
import { sql } from "drizzle-orm";
import type { VerifiedContext } from "../context.js";
import { DataError, dataGuarded } from "../data-error.js";
import { isUuid } from "../guards.js";
import type { Tx } from "../handle.js";

// The audit writer of a member's action (ADR 0010 rules 3 to 8, 13 to 16; ADR 0002 rule 8; the owner's decisions D4 and
// D5; audit foundation stop 4; register row 31 for its one SQL statement). Read it for four rules:
//
//   1. IN THE CALLER'S TRANSACTION. `tx` is the caller's: the event commits with the change it records, and a failure of
//      the event fails the change (rule 3). Nothing here opens, commits or rolls back.
//   2. NOTHING ABOUT WHO OR WHERE COMES FROM THE INPUT. The organization, the actor and the actor's role come from the
//      VerifiedContext; the event's id and time from the database (the runtime role cannot even insert them, migration
//      0005). The input is the action, a target id, the metadata and a correlation id, each checked first: the action
//      against the registry, the metadata against its strict schema, the ids as uuids. A wrong input is refused before
//      any statement with a fixed message.
//   3. THE SNAPSHOTS ARE READ HERE, NOT GIVEN (D5). The actor's, and a target user's, address and name are read from
//      `users` inside the same statement, so a caller cannot write a forged snapshot.
//   4. ONE STATEMENT. The event and its subjects are written by one INSERT ... WITH, whose subjects take the event's
//      `id` and `occurred_at` from its RETURNING: the time never leaves the database, so a JavaScript Date (milliseconds)
//      can never round it and break the composite key (the finding of stop 2, note N262). Within it the relations are
//      locked in the order they appear: audit_logs, then audit_subjects, the order the maintenance command also takes
//      (ADR 0010 amendment of stop 3), so a writer and a maintenance run never deadlock.

/** What every audited write of a member is given by its caller: the request's correlation id, or null. */
export interface AuditRequest {
  readonly correlationId: string | null;
}

export interface AuditRecordInput<A extends UserAuditAction = UserAuditAction> {
  action: A;
  /** The id of what the event is about. Null for none; for an organization event it is the context's organization. */
  targetId: string | null;
  metadata: AuditMetadata<A>;
}

export interface AuditScope {
  /** Writes one event of the context's organization, by the context's member, in this transaction. Returns its id. */
  record<A extends UserAuditAction>(
    input: AuditRecordInput<A>,
    request: AuditRequest,
  ): Promise<{ id: string }>;
}

const INPUT_KEYS = ["action", "targetId", "metadata"] as const;

/**
 * Checks and writes one event. Exported inside the package for the repositories that audit their own writes (the
 * projects of D4); everything else reaches it as `scope.audit.record`.
 */
export async function recordEvent(
  tx: Tx,
  context: VerifiedContext,
  input: unknown,
  request: unknown,
): Promise<{ id: string }> {
  const operation = "audit.record";
  // The shape first: exactly the three keys, and a request with exactly a correlation id. An `organizationId`, an
  // `actorUserId`, an `occurredAt` or anything else a caller adds is refused, not ignored (rule 2).
  if (
    typeof input !== "object" ||
    input === null ||
    Object.keys(input).some((key) => !(INPUT_KEYS as readonly string[]).includes(key)) ||
    typeof request !== "object" ||
    request === null ||
    Object.keys(request).join() !== "correlationId"
  ) {
    throw new DataError(operation, "INVALID_INPUT");
  }
  const { action, targetId = null, metadata } = input as Record<string, unknown>;
  const { correlationId } = request as Record<string, unknown>;
  const event = parseAuditEvent(action, metadata, "user");
  if (event === null) throw new DataError(operation, "INVALID_INPUT");
  if (correlationId !== null && !isUuid(correlationId))
    throw new DataError(operation, "INVALID_INPUT");
  // The target: an organization event is about the context's organization and takes no id from the input; every other
  // kind needs a uuid. A user target also gets a snapshot (rule 8).
  let target: string;
  if (event.target === "organization") {
    if (targetId !== null) throw new DataError(operation, "INVALID_INPUT");
    target = context.organizationId;
  } else {
    if (!isUuid(targetId)) throw new DataError(operation, "INVALID_INPUT");
    target = targetId;
  }
  const targetUser = event.target === "user" ? target : null;

  return dataGuarded(operation, async () => {
    const result = await tx.execute<{ id: string; subjects: number }>(sql`
      WITH event AS (
        INSERT INTO audit.audit_logs
          (organization_id, action, actor_type, actor_user_id, actor_role, target_type, target_id, metadata, correlation_id)
        VALUES
          (${context.organizationId}::uuid, ${event.action}, 'user', ${context.userId}::uuid, ${context.role},
           ${event.target}, ${target}::uuid, ${JSON.stringify(event.metadata)}::jsonb, ${correlationId}::uuid)
        RETURNING id, occurred_at, organization_id
      ),
      people (subject_kind, user_id) AS (
        VALUES ('actor', ${context.userId}::uuid), ('target', ${targetUser}::uuid)
      ),
      subjects AS (
        INSERT INTO audit.audit_subjects
          (audit_log_id, occurred_at, organization_id, subject_kind, subject_user_id, email, display_name)
        SELECT event.id, event.occurred_at, event.organization_id, people.subject_kind, u.id, u.email, u.name
          FROM event CROSS JOIN people JOIN public.users u ON u.id = people.user_id
        RETURNING subject_kind
      )
      SELECT event.id::text AS id, (SELECT count(*) FROM subjects)::int AS subjects FROM event`);
    const row = result.rows[0];
    if (row === undefined) throw new DataError(operation, "UNKNOWN");
    return { id: row.id };
  });
}

export function auditRepository(tx: Tx, context: VerifiedContext): AuditScope {
  return {
    record: (input, request) => recordEvent(tx, context, input, request),
  };
}
