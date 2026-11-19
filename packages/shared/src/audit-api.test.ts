import { describe, expect, it } from "vitest";
import { AUDIT_EVENTS } from "./audit.js";
import {
  AUDIT_EVENTS_PAGE_MAX,
  auditEventsQuerySchema,
  auditEventsResponseSchema,
} from "./audit-api.js";

// The wire contract of the audit log read (authorization foundation stop 3). The query string is the options of
// `scope.audit.list`, one to one, checked for shape; the HTTP suite (packages/db/test/api-audit-events.test.ts) shows the
// route and the data layer agree, and that a value only the data layer refuses gets the same 400.

const UUID = "0b9f6a0e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const ok = (query: Record<string, unknown>) => auditEventsQuerySchema.safeParse(query).success;

describe("the query: the six options and nothing else, one string each", () => {
  it("accepts no parameter at all, and each of the six alone", () => {
    expect(ok({})).toBe(true);
    for (const query of [
      { limit: "1" },
      { limit: "50" },
      { limit: String(AUDIT_EVENTS_PAGE_MAX) },
      { cursor: "MjAyNi0xMS0xOVQwMDowMDowMC4wMDAwMDBafA" },
      { action: "project.created" },
      { actorUserId: UUID },
      { occurredFrom: "2026-11-19T10:00:00Z" },
      { occurredBefore: "2026-11-19T10:00:00.123456Z" },
    ]) {
      expect(ok(query), JSON.stringify(query)).toBe(true);
    }
  });

  it("turns the limit into the number the option takes", () => {
    expect(auditEventsQuerySchema.parse({ limit: "7" })).toEqual({ limit: 7 });
  });

  it("accepts every registered action, and those only", () => {
    for (const action of Object.keys(AUDIT_EVENTS)) expect(ok({ action }), action).toBe(true);
    for (const action of ["", "project", "project.created ", "PROJECT.CREATED", "__proto__"]) {
      expect(ok({ action }), action).toBe(false);
    }
  });

  it("refuses an unknown parameter, the organization among them", () => {
    for (const key of [
      "organizationId",
      "organization",
      "orgId",
      "actor",
      "from",
      "before",
      "page",
    ]) {
      expect(ok({ [key]: UUID }), key).toBe(false);
    }
  });

  it("refuses a repeated parameter (it arrives as a list) and any value that is not one string", () => {
    for (const value of [["1", "2"], 5, null, true, {}, []]) {
      expect(ok({ limit: value }), JSON.stringify(value)).toBe(false);
      expect(ok({ action: value }), JSON.stringify(value)).toBe(false);
    }
  });

  it("refuses a limit not written plainly from 1 to 100", () => {
    for (const limit of [
      "0",
      "101",
      "01",
      "-1",
      "+1",
      "1.0",
      "1e1",
      " 5",
      "5 ",
      "0x5",
      "",
      "1000",
    ]) {
      expect(ok({ limit }), limit).toBe(false);
    }
  });

  it("refuses an actor that is not a lower-case canonical uuid, and a time not in the form", () => {
    for (const actorUserId of ["", UUID.toUpperCase(), UUID.slice(1), `${UUID}x`, `{${UUID}}`]) {
      expect(ok({ actorUserId }), actorUserId).toBe(false);
    }
    for (const time of [
      "",
      "2026-11-19",
      "2026-11-19T10:00:00",
      "2026-11-19T10:00:00+00:00",
      "2026-11-19 10:00:00Z",
      "2026-11-19T10:00:00.1234567Z",
    ]) {
      expect(ok({ occurredFrom: time }), time).toBe(false);
      expect(ok({ occurredBefore: time }), time).toBe(false);
    }
  });

  it("leaves MEANING to the data layer: a well-formed 30 February passes the shape (the HTTP suite shows its 400)", () => {
    expect(ok({ occurredFrom: "2026-02-30T00:00:00Z" })).toBe(true);
  });

  it("refuses a cursor with characters outside base64url, or too long", () => {
    for (const cursor of ["", "a+b", "a/b", "a=", "a b", "x".repeat(201)]) {
      expect(ok({ cursor }), cursor).toBe(false);
    }
  });
});

describe("the response: exactly the published shape", () => {
  const event = {
    id: UUID,
    organizationId: UUID,
    occurredAt: "2026-11-19T10:00:00.123456Z",
    action: "role.changed",
    actor: {
      type: "user",
      userId: UUID,
      label: null,
      role: "owner",
      details: { email: "a@example.test", displayName: "A" },
    },
    target: { type: "user", id: UUID, details: "expired" },
    metadata: { from: "member", to: "admin" },
    correlationId: null,
  };

  it("accepts a page of events and a cursor or null", () => {
    expect(auditEventsResponseSchema.safeParse({ events: [event], nextCursor: null }).success).toBe(
      true,
    );
    expect(auditEventsResponseSchema.safeParse({ events: [], nextCursor: "abc_-" }).success).toBe(
      true,
    );
  });

  it("refuses a field it does not publish, at every level", () => {
    const extra = [
      { events: [event], nextCursor: null, total: 1 },
      { events: [{ ...event, secret: 1 }], nextCursor: null },
      { events: [{ ...event, actor: { ...event.actor, internalNote: 1 } }], nextCursor: null },
      { events: [{ ...event, target: { ...event.target, extra: 1 } }], nextCursor: null },
      {
        events: [
          {
            ...event,
            actor: { ...event.actor, details: { email: null, displayName: null, x: 1 } },
          },
        ],
        nextCursor: null,
      },
    ];
    for (const page of extra) expect(auditEventsResponseSchema.safeParse(page).success).toBe(false);
  });

  it("refuses more than a page of events", () => {
    const events = Array.from({ length: AUDIT_EVENTS_PAGE_MAX + 1 }, () => event);
    expect(auditEventsResponseSchema.safeParse({ events, nextCursor: null }).success).toBe(false);
  });
});
