import { z } from "zod";
import { AUDIT_EVENTS, AUDIT_TARGETS, type AuditAction } from "./audit.js";
import { roleSchema } from "./roles.js";

// The wire contract of the organization's audit log read (authorization foundation stop 3; landing row "The audit query
// route"; ADR 0010 "Reading the log"): `GET /organizations/:organizationId/audit-events`, behind `audit:read`. Pure Zod and
// constants, like auth-api.ts: the API validates against these and the audit screen (the projects and audit UI step) will
// read the same types.
//
// THE QUERY STRING IS MAPPED ONE TO ONE onto the options of `scope.audit.list` (packages/db): the same six names, nothing
// else. Every value arrives as text, so each is checked here for its SHAPE (a single value, the right characters, the right
// form) and the data layer stays the authority on MEANING (a real instant, a cursor it could have made): either refusal is
// the same 400 at the route. An unknown parameter is refused, not ignored, so `?organizationId=` cannot even be spelled; a
// repeated one arrives as a list and is refused too.

/** The most events one page may hold. The data layer has the same bound (a test in packages/db compares the two). */
export const AUDIT_EVENTS_PAGE_MAX = 100;

const AUDIT_ACTIONS = Object.keys(AUDIT_EVENTS) as [AuditAction, ...AuditAction[]];

/** The canonical text of a uuid, as the database writes it: lower case. */
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A filter's time: `YYYY-MM-DDTHH:MM:SS[.f to ffffff]Z`. Whether it names a real instant is the data layer's check. */
const FILTER_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
/** The cursor is opaque: base64url text of a bounded length. Whether this file's reader could have made it is the data layer's check. */
const CURSOR_TEXT = /^[A-Za-z0-9_-]{1,200}$/;
/** 1 to 100 written plainly: no sign, no leading zero, no exponent, no fraction, no space. */
const LIMIT_TEXT = /^(?:100|[1-9]\d?)$/;

/** `GET .../audit-events`: the query string. Every key is optional; every value is one string. */
export const auditEventsQuerySchema = z.strictObject({
  limit: z.string().regex(LIMIT_TEXT).transform(Number).optional(),
  cursor: z.string().regex(CURSOR_TEXT).optional(),
  action: z.enum(AUDIT_ACTIONS).optional(),
  actorUserId: z.string().regex(UUID_TEXT).optional(),
  occurredFrom: z.string().regex(FILTER_TIME).optional(),
  occurredBefore: z.string().regex(FILTER_TIME).optional(),
});

export type AuditEventsQuery = z.infer<typeof auditEventsQuerySchema>;

const uuidText = z.string().regex(UUID_TEXT);

/** A person's details as the event's snapshot holds them, "expired" when it is gone, null when none is expected (ADR 0010 rule 10). */
const subjectDetailsSchema = z.union([
  z.strictObject({ email: z.string().nullable(), displayName: z.string().nullable() }),
  z.literal("expired"),
  z.null(),
]);

export const auditEventSchema = z.strictObject({
  id: uuidText,
  /** Always the organization of the path: it is on every event so that a client, and the leak tests, can check it. */
  organizationId: uuidText,
  /** The database's time as text, UTC with microseconds. */
  occurredAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
  action: z.enum(AUDIT_ACTIONS),
  actor: z.strictObject({
    type: z.enum(["user", "system"]),
    userId: uuidText.nullable(),
    label: z.string().nullable(),
    role: roleSchema.nullable(),
    details: subjectDetailsSchema,
  }),
  target: z.strictObject({
    type: z.enum(AUDIT_TARGETS),
    id: uuidText.nullable(),
    details: subjectDetailsSchema,
  }),
  metadata: z.record(z.string(), z.unknown()),
  correlationId: uuidText.nullable(),
});

/** What `GET .../audit-events` answers: one page, newest first, and the cursor of the next page (null on the last). */
export const auditEventsResponseSchema = z.strictObject({
  events: z.array(auditEventSchema).max(AUDIT_EVENTS_PAGE_MAX),
  nextCursor: z.string().regex(CURSOR_TEXT).nullable(),
});

export type AuditEventsResponse = z.infer<typeof auditEventsResponseSchema>;
