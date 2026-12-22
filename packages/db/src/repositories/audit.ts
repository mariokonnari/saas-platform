import {
  AUDIT_EVENTS,
  parseAuditEvent,
  type AuditAction,
  type AuditActorType,
  type AuditMetadata,
  type AuditTarget,
  type Role,
  type UserAuditAction,
} from "@saas/shared";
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
//      `users` inside the same statement, so a caller cannot write a forged snapshot. An INVITATION target's snapshot is the
//      invitee's address, copied from the invitation row of the event's organization in the same statement, with no user id and
//      no name (ADR 0014 D8, orgs-and-invites stop 4a): an invitee may have no account, and erasure finds it by the address.
//   4. ONE STATEMENT. The event and its subjects are written by one INSERT ... WITH, whose subjects take the event's
//      `id` and `occurred_at` from its RETURNING: the time never leaves the database, so a JavaScript Date (milliseconds)
//      can never round it and break the composite key (the finding of stop 2, note N262). Within it the relations are
//      locked in the order they appear: audit_logs, then audit_subjects, the order the maintenance command also takes
//      (ADR 0010 amendment of stop 3), so a writer and a maintenance run never deadlock.
//   5. THE TARGET BELONGS TO THE CONTEXT'S ORGANIZATION (ADR 0014 D7, orgs-and-invites stop 2; the landing row of note N271).
//      Checked once, here, in the same statement: a user target must have a membership in the organization, an invitation
//      or a project target must be a row of it, and an organization target is the context's own organization. If it is
//      not, the event INSERT selects no row, nothing at all is written, and the call fails with TARGET_NOT_FOUND. So a
//      caller that writes and records keeps one order: an INSERT or UPDATE first, then record; record first, then a
//      DELETE (projects.remove locks its row, records, then deletes). The check reads no column of the target and takes no
//      lock: it returns only whether the row is there.
//
// The READ of the log (`scope.audit.list`, audit foundation stop 5; ADR 0010 rules 10 and 18, "Reading the log") is at
// the end of this file, with its own rules.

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
  /** One page of the context's organization's events, newest first (stop 5). Who may call it is the route's question. */
  list(options?: AuditListOptions): Promise<AuditPage>;
}

const INPUT_KEYS = ["action", "targetId", "metadata"] as const;

/** Who an event is by: an organization, a person and the role they hold in it. */
interface EventAuthor {
  readonly organizationId: string;
  readonly userId: string;
  readonly role: Role;
}

/** Who writes the row: a member (`EventAuthor`), or the system actor of the demo seed, with its one fixed label (C6 A). */
type Author =
  | { readonly type: "user"; readonly member: EventAuthor }
  | { readonly type: "system"; readonly organizationId: string; readonly label: "demo-seed" };

/**
 * The membership row that the SAME transaction has just inserted, read back from its INSERT ... RETURNING (ADR 0014 D6). It
 * is the author of the event of a write that has no verified context yet: creating an organization (register row 11), and
 * accepting an invitation (row 12, stop 4).
 */
export interface InsertedMembership {
  readonly organizationId: string;
  readonly userId: string;
  readonly role: Role;
}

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
  return writeEvent(tx, { type: "user", member: authorOf(context) }, input, request);
}

/** The three facts of an author, copied out, so nothing else of a context or a row reaches the statement. */
const authorOf = (author: EventAuthor): EventAuthor => ({
  organizationId: author.organizationId,
  userId: author.userId,
  role: author.role,
});

/**
 * THE PACKAGE-PRIVATE WRITER (ADR 0014 D6, orgs-and-invites stop 3). For the writes that have no VerifiedContext, the author is
 * the membership row the transaction has just inserted: never values a caller types. Not exported from the package entry, and a
 * scan (test/audit-callers.test.ts) holds its callers to the named user-scoped functions. Every rule of the writer applies
 * unchanged: the registry, the strict metadata, the target check (rule 5), one statement.
 */
export async function recordForNewMembership(
  tx: Tx,
  membership: InsertedMembership,
  input: unknown,
  request: unknown,
): Promise<{ id: string }> {
  return writeEvent(tx, { type: "user", member: authorOf(membership) }, input, request);
}

/**
 * THE DEMO SEED'S WRITER (going-public stop 6, C6 A; register row 35). The events of a new demo organization are by the system actor
 * `demo-seed`: no person made those rows. The label is fixed here, never taken from a caller, and the registry lets the system cause
 * only `membership.added`, `invite.created` and `project.created`. Package-private like the writer above: not exported from the entry,
 * and test/private-writer-callers.test.ts holds its one caller to repositories/demo.ts. Every other rule of the writer applies.
 */
export async function recordForDemoSeed(
  tx: Tx,
  organizationId: string,
  input: unknown,
  request: unknown,
): Promise<{ id: string }> {
  if (!isUuid(organizationId)) throw new DataError("audit.record", "INVALID_INPUT");
  return writeEvent(tx, { type: "system", organizationId, label: "demo-seed" }, input, request);
}

/**
 * THE DEMO SWITCH'S WRITER (going-public stop 6, C4 A, N449 Q2; register rows 36 and 37). A switch has no VerifiedContext (its route
 * has no organization in the path), so its author is the caller's membership as the SAME transaction has just read it, under the
 * organization's lock: never values a caller types. Package-private, its one caller repositories/demo.ts (the same scan).
 */
export async function recordForDemoMember(
  tx: Tx,
  member: EventAuthor,
  input: unknown,
  request: unknown,
): Promise<{ id: string }> {
  return writeEvent(tx, { type: "user", member: authorOf(member) }, input, request);
}

async function writeEvent(
  tx: Tx,
  author: Author,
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
  const event = parseAuditEvent(action, metadata, author.type);
  if (event === null) throw new DataError(operation, "INVALID_INPUT");
  if (correlationId !== null && !isUuid(correlationId))
    throw new DataError(operation, "INVALID_INPUT");
  const organizationId =
    author.type === "user" ? author.member.organizationId : author.organizationId;
  // A system actor has no user and no role, and its label goes to actor_label (the CHECK of migration 0005 holds the shape).
  const actorUserId = author.type === "user" ? author.member.userId : null;
  const actorRole = author.type === "user" ? author.member.role : null;
  const actorLabel = author.type === "system" ? author.label : null;
  // The target: an organization event is about the context's organization and takes no id from the input; every other
  // kind needs a uuid. A user target also gets a snapshot (rule 8).
  let target: string;
  if (event.target === "organization") {
    if (targetId !== null) throw new DataError(operation, "INVALID_INPUT");
    target = organizationId;
  } else {
    if (!isUuid(targetId)) throw new DataError(operation, "INVALID_INPUT");
    target = targetId;
  }
  const targetUser = event.target === "user" ? target : null;
  const targetInvitation = event.target === "invitation" ? target : null;
  const targetIsHere = targetInOrganization(event.target, organizationId, target);

  return dataGuarded(operation, async () => {
    const result = await tx.execute<{ id: string; subjects: number }>(sql`
      WITH event AS (
        INSERT INTO audit.audit_logs
          (organization_id, action, actor_type, actor_user_id, actor_role, actor_label, target_type, target_id, metadata,
           correlation_id)
        SELECT ${organizationId}::uuid, ${event.action}, ${author.type}, ${actorUserId}::uuid, ${actorRole}, ${actorLabel},
               ${event.target}, ${target}::uuid, ${JSON.stringify(event.metadata)}::jsonb, ${correlationId}::uuid
         WHERE ${targetIsHere}
        RETURNING id, occurred_at, organization_id
      ),
      -- A system actor's user id is NULL, so the join below finds no actor subject for it (the log reads "the system").
      people (subject_kind, user_id) AS (
        VALUES ('actor', ${actorUserId}::uuid), ('target', ${targetUser}::uuid)
      ),
      subjects AS (
        INSERT INTO audit.audit_subjects
          (audit_log_id, occurred_at, organization_id, subject_kind, subject_user_id, email, display_name)
        SELECT event.id, event.occurred_at, event.organization_id, people.subject_kind, u.id, u.email, u.name
          FROM event CROSS JOIN people JOIN public.users u ON u.id = people.user_id
        UNION ALL
        SELECT event.id, event.occurred_at, event.organization_id, 'target', NULL, i.email, NULL
          FROM event JOIN public.invitations i
            ON i.organization_id = event.organization_id AND i.id = ${targetInvitation}::uuid
        RETURNING subject_kind
      )
      SELECT event.id::text AS id, (SELECT count(*) FROM subjects)::int AS subjects FROM event`);
    const row = result.rows[0];
    // No event row: the target is not in the context's organization (rule 5). Nothing was written.
    if (row === undefined) throw new DataError(operation, "TARGET_NOT_FOUND");
    return { id: row.id };
  });
}

/**
 * Rule 5: whether the target is in the organization, as an SQL condition. Each branch is scoped by the organization first,
 * so an id of another organization is the same as an id that does not exist. The values are bound parameters.
 */
function targetInOrganization(kind: AuditTarget, organizationId: string, target: string) {
  switch (kind) {
    case "organization":
      // The target IS the context's organization (set above, never from the input).
      return sql`${target}::uuid = ${organizationId}::uuid`;
    case "user":
      return sql`EXISTS (SELECT 1 FROM public.memberships m
                         WHERE m.organization_id = ${organizationId}::uuid AND m.user_id = ${target}::uuid)`;
    case "invitation":
      return sql`EXISTS (SELECT 1 FROM public.invitations i
                         WHERE i.organization_id = ${organizationId}::uuid AND i.id = ${target}::uuid)`;
    case "project":
      return sql`EXISTS (SELECT 1 FROM public.projects p
                         WHERE p.organization_id = ${organizationId}::uuid AND p.id = ${target}::uuid)`;
    default: {
      // A target kind added to AUDIT_TARGETS without a branch here is a compile error.
      const unknown: never = kind;
      return unknown;
    }
  }
}

export function auditRepository(tx: Tx, context: VerifiedContext): AuditScope {
  return {
    record: (input, request) => recordEvent(tx, context, input, request),
    list: (options) => listEvents(tx, context, options),
  };
}

// ---- THE READ (audit foundation stop 5) --------------------------------------------------------------------------
//
// Read it for five rules:
//
//   1. THIS ORGANIZATION ONLY. The one statement is restricted by the context's organization; nothing in the options
//      can name another (an `organizationId` key is refused like any unknown key). The subjects are joined on the
//      event's organization, id and time: the columns of the composite key.
//   2. KEYSET, NEWEST FIRST. Ordered by (occurred_at DESC, id DESC), the index of migration 0005. A page asks for one
//      row more than its limit to know whether another page exists; the next page starts strictly AFTER the last row
//      of this one, (occurred_at, id) < (the cursor's), so no row is repeated, and events that share an occurred_at
//      (every event of one transaction does, D3) are told apart by id.
//   3. THE CURSOR KEEPS THE DATABASE'S TIME. occurred_at has microseconds and a JavaScript Date milliseconds (note
//      N262), so the time is formatted as text IN SQL (UTC, six fractional digits) and goes back to SQL as that text;
//      it is never a Date in between. The cursor is opaque to the caller (base64url of "time|id") and NOT signed: it
//      is a position, not a permission. Rule 1 decides what a page may hold, so a hand-made position can only move
//      inside the asker's own organization. Anything that is not a cursor this file could have made is refused.
//   4. EVERY INPUT IS CHECKED BEFORE THE STATEMENT. Unknown keys, a limit outside 1 to 100, an unknown action, an id
//      that is not a uuid, a time that is not a real UTC instant: one neutral refusal, `audit.list failed
//      (INVALID_INPUT)`, never a database error (a month 13 sent to PostgreSQL would come back as 22008).
//   5. "DETAILS EXPIRED" (ADR 0010 rule 10). A subject row can be gone: dropped with its partition by retention (12
//      months, before the event's 24) or deleted by erasure. Where a subject is expected (a user actor, a user target, an
//      invitation target since stop 4a) and its row is missing, the event says "expired"; where none is expected (a system
//      actor, a project or organization target) it says null.
//
// LOCKS. A read takes ACCESS SHARE on the tables it reads, held until the caller's transaction ends. It never blocks
// the writer (ROW EXCLUSIVE does not conflict with it), and a maintenance run with nothing to do takes no table lock;
// but a run that has work asks for ACCESS EXCLUSIVE and so WAITS for an open read, up to its lock_timeout (then
// 55P03, nothing changed). Keep reads in short transactions. Not hidden either: the late-commit gap of ADR 0010
// ("Known gaps"), which test/audit-read.test.ts shows.

/** The most events one page may hold, and the size of a page when the caller names none. */
export const AUDIT_PAGE_MAX = 100;
export const AUDIT_PAGE_DEFAULT = 50;

export interface AuditListOptions {
  /** 1 to 100; 50 when left out. */
  limit?: number;
  /** The `nextCursor` of the previous page, unchanged. Left out for the first page. */
  cursor?: string;
  action?: AuditAction;
  /** The member who caused the events (user actors only). */
  actorUserId?: string;
  /** From this instant, inclusive: `YYYY-MM-DDTHH:MM:SS[.ffffff]Z`. */
  occurredFrom?: string;
  /** Before this instant, exclusive, in the same form. */
  occurredBefore?: string;
}

/** A person's details as the event's snapshot holds them, "expired" when the snapshot is gone, null when none is expected. */
export type AuditSubjectView =
  { email: string | null; displayName: string | null } | "expired" | null;

export interface AuditEventView {
  id: string;
  organizationId: string;
  /** The database's time as text, UTC with microseconds: `2026-11-16T09:30:00.123456Z`. */
  occurredAt: string;
  action: AuditAction;
  actor: {
    type: AuditActorType;
    userId: string | null;
    label: string | null;
    role: Role | null;
    details: AuditSubjectView;
  };
  target: { type: AuditTarget; id: string | null; details: AuditSubjectView };
  metadata: Record<string, unknown>;
  correlationId: string | null;
}

export interface AuditPage {
  events: AuditEventView[];
  /** Null on the last page. */
  nextCursor: string | null;
}

const LIST_KEYS = [
  "limit",
  "cursor",
  "action",
  "actorUserId",
  "occurredFrom",
  "occurredBefore",
] as const;
/** The cursor's time: exactly what the statement formats, six fractional digits. */
const CURSOR_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{6}Z$/;
/** A filter's time: the same form, with 0 to 6 fractional digits. */
const FILTER_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?Z$/;
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CURSOR_TEXT = /^[A-Za-z0-9_-]{1,200}$/;

/** True when the text names a real instant of the years 1 to 9999: no month 13, no 30 February, no 24:00. No Date. */
function isRealUtcTime(text: string, form: RegExp): boolean {
  const match = form.exec(text);
  if (match === null) return false;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return (
    year >= 1 &&
    days !== undefined &&
    day >= 1 &&
    day <= days &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59
  );
}

/** The cursor of an event's position: base64url of "time|id", the time exactly as the statement formatted it. */
export function encodeAuditCursor(occurredAt: string, id: string): string {
  return Buffer.from(`${occurredAt}|${id}`, "utf8").toString("base64url");
}

/** The position in a cursor, or null for anything `encodeAuditCursor` could not have made. */
function decodeAuditCursor(cursor: unknown): { occurredAt: string; id: string } | null {
  if (typeof cursor !== "string" || !CURSOR_TEXT.test(cursor)) return null;
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  // Canonical only: base64url decoding forgives stray bits and odd lengths, so the text must encode back to the input.
  if (Buffer.from(text, "utf8").toString("base64url") !== cursor) return null;
  const parts = text.split("|");
  if (parts.length !== 2) return null;
  const [occurredAt, id] = parts as [string, string];
  if (!isRealUtcTime(occurredAt, CURSOR_TIME) || !CANONICAL_UUID.test(id)) return null;
  return { occurredAt, id };
}

interface ListRow {
  id: string;
  organization_id: string;
  occurred_at: string;
  action: AuditAction;
  actor_type: AuditActorType;
  actor_user_id: string | null;
  actor_label: string | null;
  actor_role: Role | null;
  target_type: AuditTarget;
  target_id: string | null;
  metadata: Record<string, unknown>;
  correlation_id: string | null;
  actor_present: boolean;
  actor_email: string | null;
  actor_name: string | null;
  target_present: boolean;
  target_email: string | null;
  target_name: string | null;
  [column: string]: unknown;
}

function subjectView(
  present: boolean,
  expected: boolean,
  email: string | null,
  displayName: string | null,
): AuditSubjectView {
  if (present) return { email, displayName };
  return expected ? "expired" : null;
}

async function listEvents(tx: Tx, context: VerifiedContext, options: unknown): Promise<AuditPage> {
  const operation = "audit.list";
  const refuse = () => new DataError(operation, "INVALID_INPUT");
  const given = options === undefined ? {} : options;
  if (typeof given !== "object" || given === null || Array.isArray(given)) throw refuse();
  if (Object.keys(given).some((key) => !(LIST_KEYS as readonly string[]).includes(key))) {
    throw refuse();
  }
  const input = given as Record<string, unknown>;
  const has = (key: (typeof LIST_KEYS)[number]) => input[key] !== undefined;

  const limit = has("limit") ? input.limit : AUDIT_PAGE_DEFAULT;
  if (
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > AUDIT_PAGE_MAX
  ) {
    throw refuse();
  }
  const after = has("cursor") ? decodeAuditCursor(input.cursor) : undefined;
  if (after === null) throw refuse();
  const action = input.action;
  if (has("action") && (typeof action !== "string" || !Object.hasOwn(AUDIT_EVENTS, action))) {
    throw refuse();
  }
  if (has("actorUserId") && !isUuid(input.actorUserId)) throw refuse();
  for (const key of ["occurredFrom", "occurredBefore"] as const) {
    const value = input[key];
    if (has(key) && (typeof value !== "string" || !isRealUtcTime(value, FILTER_TIME))) {
      throw refuse();
    }
  }

  const where = [sql`l.organization_id = ${context.organizationId}::uuid`];
  if (has("action")) where.push(sql`l.action = ${action as string}`);
  if (has("actorUserId")) where.push(sql`l.actor_user_id = ${input.actorUserId as string}::uuid`);
  if (has("occurredFrom")) {
    where.push(sql`l.occurred_at >= ${input.occurredFrom as string}::timestamptz`);
  }
  if (has("occurredBefore")) {
    where.push(sql`l.occurred_at < ${input.occurredBefore as string}::timestamptz`);
  }
  if (after !== undefined) {
    where.push(sql`(l.occurred_at, l.id) < (${after.occurredAt}::timestamptz, ${after.id}::uuid)`);
  }

  return dataGuarded(operation, async () => {
    const result = await tx.execute<ListRow>(sql`
      SELECT l.id::text AS id, l.organization_id::text AS organization_id,
             to_char(l.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at,
             l.action, l.actor_type, l.actor_user_id::text AS actor_user_id, l.actor_label, l.actor_role,
             l.target_type, l.target_id::text AS target_id, l.metadata, l.correlation_id::text AS correlation_id,
             a.audit_log_id IS NOT NULL AS actor_present, a.email AS actor_email, a.display_name AS actor_name,
             t.audit_log_id IS NOT NULL AS target_present, t.email AS target_email, t.display_name AS target_name
        FROM audit.audit_logs l
        LEFT JOIN audit.audit_subjects a
          ON a.organization_id = l.organization_id AND a.audit_log_id = l.id AND a.occurred_at = l.occurred_at
         AND a.subject_kind = 'actor'
        LEFT JOIN audit.audit_subjects t
          ON t.organization_id = l.organization_id AND t.audit_log_id = l.id AND t.occurred_at = l.occurred_at
         AND t.subject_kind = 'target'
       WHERE ${sql.join(where, sql` AND `)}
       ORDER BY l.occurred_at DESC, l.id DESC
       LIMIT ${limit + 1}`);
    const rows = result.rows.slice(0, limit);
    const events = rows.map((row): AuditEventView => ({
      id: row.id,
      organizationId: row.organization_id,
      occurredAt: row.occurred_at,
      action: row.action,
      actor: {
        type: row.actor_type,
        userId: row.actor_user_id,
        label: row.actor_label,
        role: row.actor_role,
        details: subjectView(
          row.actor_present,
          row.actor_type === "user",
          row.actor_email,
          row.actor_name,
        ),
      },
      target: {
        type: row.target_type,
        id: row.target_id,
        details: subjectView(
          row.target_present,
          row.target_type === "user" || row.target_type === "invitation",
          row.target_email,
          row.target_name,
        ),
      },
      metadata: row.metadata,
      correlationId: row.correlation_id,
    }));
    const last = rows[rows.length - 1];
    const nextCursor =
      result.rows.length > limit && last !== undefined
        ? encodeAuditCursor(last.occurred_at, last.id)
        : null;
    return { events, nextCursor };
  });
}
