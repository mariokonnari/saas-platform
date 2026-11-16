import { describe, expect, expectTypeOf, it } from "vitest";
import type { OrganizationScope } from "../src/index.js";
import type { AuditRequest } from "../src/repositories/audit.js";

// The compile-time guard of ADR 0010 ("data-layer mutation functions for audited resources require an audit-event
// argument, so omitting one is a type error"; the owner's decision D4; audit foundation stop 4). Every line marked
// `@ts-expect-error` must be a type error: if one compiles, `tsc -b` fails ("Unused '@ts-expect-error' directive"),
// so the build itself is the test. The bodies never run.

const id = "00000000-0000-4000-8000-000000000000";
const request: AuditRequest = { correlationId: null };

/** Never called: it only has to compile, with every marked line refused. */
function attempts(scope: OrganizationScope): void {
  // @ts-expect-error projects.create without its audit argument
  void scope.projects.create({ name: "A project" });
  // @ts-expect-error projects.rename without its audit argument
  void scope.projects.rename(id, "Another name");
  // @ts-expect-error projects.remove without its audit argument
  void scope.projects.remove(id);
  void scope.audit.record(
    // @ts-expect-error the input of record has no organizationId
    { action: "project.created", targetId: id, metadata: {}, organizationId: id },
    request,
  );
  // @ts-expect-error a member's action cannot cause plan.changed (the system's event)
  void scope.audit.record({ action: "plan.changed", targetId: null, metadata: {} }, request);
  void scope.audit.record(
    // @ts-expect-error a role that is not one of ROLES
    { action: "membership.added", targetId: id, metadata: { role: "god" } },
    request,
  );
  // @ts-expect-error the request is required
  void scope.audit.record({ action: "project.created", targetId: id, metadata: {} });
  // The controls: these compile.
  void scope.projects.create({ name: "A project" }, request);
  void scope.audit.record(
    { action: "membership.added", targetId: id, metadata: { role: "member" } },
    request,
  );
}

describe("the audit argument is required by the types (D4)", () => {
  it("the three project writes take the AuditRequest as a required last parameter", () => {
    expectTypeOf<Parameters<OrganizationScope["projects"]["create"]>>().toEqualTypeOf<
      [input: { name: string }, audit: AuditRequest]
    >();
    expectTypeOf<Parameters<OrganizationScope["projects"]["remove"]>>().toEqualTypeOf<
      [id: string, audit: AuditRequest]
    >();
    expect(typeof attempts).toBe("function");
  });
});
