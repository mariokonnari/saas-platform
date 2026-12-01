import { describe, expect, it } from "vitest";
import type { AuditEvent } from "../../src/api/client.js";
import {
  actorOf,
  A_DELETED_PROJECT,
  DETAILS_EXPIRED,
  NO_DETAILS,
  targetOf,
  THE_SYSTEM,
  THIS_ORGANIZATION,
} from "../../src/audit/names.js";

// How an event's actor and target are named (projects stop 5; ADR 0010 rules 10 and 14; ADR 0015 D4 = B). Every case of the snapshot
// ("expired", null, a name, an address only), the system actor, and the project named from the list or "a deleted project".

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PROJECT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const USER = "11111111-1111-4111-8111-111111111111";

function event(overrides: Partial<AuditEvent>): AuditEvent {
  return {
    id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    organizationId: ORG,
    occurredAt: "2026-11-30T09:00:00.000000Z",
    action: "project.created",
    actor: { type: "user", userId: USER, label: null, role: "owner", details: null },
    target: { type: "project", id: PROJECT, details: null },
    metadata: {},
    correlationId: null,
    ...overrides,
  };
}
const userActor = (details: AuditEvent["actor"]["details"]): AuditEvent["actor"] => ({
  type: "user",
  userId: USER,
  label: null,
  role: "member",
  details,
});

describe("the actor", () => {
  it('"expired" is said in words, never blank', () => {
    const named = actorOf(event({ actor: userActor("expired") }));
    expect(named).toEqual({ primary: DETAILS_EXPIRED });
    expect(named.primary.trim()).not.toBe("");
  });

  it("a name with its address under it; an address alone; neither", () => {
    expect(
      actorOf(event({ actor: userActor({ displayName: "Ada", email: "ada@x.test" }) })),
    ).toEqual({
      primary: "Ada",
      secondary: "ada@x.test",
    });
    expect(
      actorOf(event({ actor: userActor({ displayName: null, email: "ada@x.test" }) })),
    ).toEqual({
      primary: "ada@x.test",
    });
    expect(actorOf(event({ actor: userActor({ displayName: null, email: null }) }))).toEqual({
      primary: NO_DETAILS,
    });
    expect(actorOf(event({ actor: userActor(null) }))).toEqual({ primary: NO_DETAILS });
  });

  it("a system actor by its label, marked as the system; without a label, The system", () => {
    const system = (label: string | null): AuditEvent["actor"] => ({
      type: "system",
      userId: null,
      label,
      role: null,
      details: null,
    });
    expect(actorOf(event({ action: "plan.changed", actor: system("Stripe webhook") }))).toEqual({
      primary: "Stripe webhook",
      system: true,
    });
    expect(actorOf(event({ action: "plan.changed", actor: system(null) }))).toEqual({
      primary: THE_SYSTEM,
      system: true,
    });
  });
});

describe("the target", () => {
  it("a project by its CURRENT name from the list; not in the list, A deleted project", () => {
    expect(targetOf(event({}), new Map([[PROJECT, "Harbour plan"]]))).toEqual({
      primary: "Harbour plan",
    });
    expect(targetOf(event({}), new Map())).toEqual({ primary: A_DELETED_PROJECT });
    expect(
      targetOf(event({ target: { type: "project", id: null, details: null } }), new Map()),
    ).toEqual({
      primary: A_DELETED_PROJECT,
    });
  });

  it("CONTROL: another project's name is never used for this id", () => {
    const other = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    expect(targetOf(event({}), new Map([[other, "Someone else's"]]))).toEqual({
      primary: A_DELETED_PROJECT,
    });
  });

  it("a person and an invitation from the snapshot, expired in words; the organization as This organization", () => {
    expect(
      targetOf(
        event({
          action: "membership.added",
          target: {
            type: "user",
            id: USER,
            details: { displayName: "Cora", email: "cora@x.test" },
          },
        }),
        new Map(),
      ),
    ).toEqual({ primary: "Cora", secondary: "cora@x.test" });
    expect(
      targetOf(
        event({
          action: "invite.created",
          target: {
            type: "invitation",
            id: USER,
            details: { displayName: null, email: "new@x.test" },
          },
        }),
        new Map(),
      ),
    ).toEqual({ primary: "new@x.test" });
    expect(
      targetOf(
        event({
          action: "invite.revoked",
          target: { type: "invitation", id: USER, details: "expired" },
        }),
        new Map(),
      ),
    ).toEqual({ primary: DETAILS_EXPIRED });
    expect(
      targetOf(
        event({
          action: "organization.settings_changed",
          target: { type: "organization", id: ORG, details: null },
        }),
        new Map(),
      ),
    ).toEqual({ primary: THIS_ORGANIZATION });
  });
});
