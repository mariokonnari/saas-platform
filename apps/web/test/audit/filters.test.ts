import { auditEventsQuerySchema } from "@saas/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditFilterQuery,
  localMidnight,
  readAuditFilters,
  withAuditFilter,
  withoutAuditFilters,
} from "../../src/audit/filters.js";

// The audit filters in the address (projects stop 5). The days are the BROWSER'S local days, sent as the UTC instants of their midnights.
// Node reads `process.env.TZ` again when it is assigned, so these tests set real time zones (one east of UTC with summer time, one west)
// and compare with instants written out by hand, not with the same computation.

const original = process.env["TZ"];
afterEach(() => {
  if (original === undefined) delete process.env["TZ"];
  else process.env["TZ"] = original;
});

const USER = "11111111-1111-4111-8111-111111111111";
/** A user id with letters, so its upper-case form differs (the route accepts only the lower-case one). */
const LETTERED = "abcdef12-3456-4abc-8def-abcdefabcdef";

describe("reading the address", () => {
  it("takes a registered action, a canonical user id and real days", () => {
    const params = new URLSearchParams(
      `action=project.renamed&actor=${USER}&from=2026-11-01&before=2026-12-01&other=kept`,
    );
    expect(readAuditFilters(params)).toEqual({
      filters: { action: "project.renamed", actor: USER, from: "2026-11-01", before: "2026-12-01" },
      ignored: [],
    });
  });

  it("ignores, and NAMES, what it does not understand: an unknown action, a user id in capitals, a day that does not exist", () => {
    const params = new URLSearchParams(
      `action=project.exploded&actor=${LETTERED.toUpperCase()}&from=2026-02-30&before=tomorrow`,
    );
    expect(readAuditFilters(params)).toEqual({
      filters: {},
      ignored: ["action", "actor", "from", "before"],
    });
  });

  it("CONTROL: an empty address has no filter and nothing ignored", () => {
    expect(readAuditFilters(new URLSearchParams())).toEqual({ filters: {}, ignored: [] });
  });

  it("setting and clearing a filter keeps every other parameter", () => {
    const params = new URLSearchParams("action=project.created&page=x");
    expect(withAuditFilter(params, "from", "2026-11-03").toString()).toBe(
      "action=project.created&page=x&from=2026-11-03",
    );
    expect(withAuditFilter(params, "action", "").toString()).toBe("page=x");
    expect(
      withoutAuditFilters(
        new URLSearchParams(`action=a&actor=b&from=c&before=d&page=x`),
      ).toString(),
    ).toBe("page=x");
  });
});

describe("a local day becomes a UTC instant", () => {
  it("Athens in winter (UTC+2): from=2026-11-30 starts at 2026-11-29T22:00Z", () => {
    process.env["TZ"] = "Europe/Athens";
    expect(auditFilterQuery({ from: "2026-11-30" })).toEqual({
      occurredFrom: "2026-11-29T22:00:00.000Z",
    });
  });

  it("Athens in summer (UTC+3): the same rule gives another offset, before=2026-07-01 is 2026-06-30T21:00Z", () => {
    process.env["TZ"] = "Europe/Athens";
    expect(auditFilterQuery({ before: "2026-07-01" })).toEqual({
      occurredBefore: "2026-06-30T21:00:00.000Z",
    });
  });

  it("New York (UTC-5): from=2026-11-30 starts at 2026-11-30T05:00Z", () => {
    process.env["TZ"] = "America/New_York";
    expect(auditFilterQuery({ from: "2026-11-30" })).toEqual({
      occurredFrom: "2026-11-30T05:00:00.000Z",
    });
  });

  it("CONTROL: in UTC the day and the instant agree", () => {
    process.env["TZ"] = "UTC";
    expect(auditFilterQuery({ from: "2026-11-30" })).toEqual({
      occurredFrom: "2026-11-30T00:00:00.000Z",
    });
  });

  it("every value sent is one the route's own schema accepts", () => {
    process.env["TZ"] = "Europe/Athens";
    const query = auditFilterQuery({
      action: "project.deleted",
      actor: USER,
      from: "2026-03-29",
      before: "2026-10-25",
    });
    expect(query).toEqual({
      action: "project.deleted",
      actorUserId: USER,
      occurredFrom: "2026-03-28T22:00:00.000Z",
      occurredBefore: "2026-10-24T21:00:00.000Z",
    });
    expect(auditEventsQuerySchema.safeParse(query).success).toBe(true);
  });

  it("localMidnight refuses what is not a real day", () => {
    for (const text of ["2026-02-29", "2026-13-01", "2026-11-31", "26-11-01", "2026-11-1", ""])
      expect(localMidnight(text)).toBeNull();
    expect(localMidnight("2028-02-29")).not.toBeNull();
  });
});
