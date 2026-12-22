import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AUDIT_EVENTS,
  ORGANIZATION_SETTING_KEYS,
  defineAuditEvents,
  parseAuditEvent,
  type AuditAction,
} from "./audit.js";
import { auditRegistryProblems, forbiddenKey, metadataProblems, wordsOf } from "./audit-policy.js";
import { roleSchema } from "./roles.js";

// The audit event registry (ADR 0010 rules 13 to 16, audit foundation stop 4). Each rule of audit-policy.ts has a
// control: a hand-made registry that breaks it and is reported. Test values that must never be stored are made at run
// time (CLAUDE.md rule 15).

// This package has no Node types on purpose, so the randomness comes from the Web Crypto global (as in jobs.test.ts).
const webCrypto = (
  globalThis as unknown as {
    crypto: { randomUUID(): string; getRandomValues(bytes: Uint8Array): Uint8Array };
  }
).crypto;
const randomUUID = () => webCrypto.randomUUID();
const sentinel = () =>
  Array.from(webCrypto.getRandomValues(new Uint8Array(9)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
/** Metadata holds uuids and enum values only, all ASCII, so a character is a byte. */
const byteLength = (text: string) => text.length;

/** One valid metadata per event (the largest one where a field is an array). */
const VALID: Record<AuditAction, Record<string, unknown>> = {
  "membership.added": { role: "member" },
  "membership.removed": { role: "viewer" },
  "role.changed": { from: "member", to: "admin" },
  "invite.created": { role: "member" },
  "invite.revoked": {},
  "invite.accepted": { role: "member" },
  "organization.settings_changed": { changed: [...ORGANIZATION_SETTING_KEYS] },
  "plan.changed": {},
  "project.created": {},
  "project.renamed": {},
  "project.deleted": {},
  "demo.identity_switched": {},
};

describe("the real registry", () => {
  it("holds exactly ADR 0010's event names (rule 13), with the project events", () => {
    expect(Object.keys(AUDIT_EVENTS).sort()).toEqual(
      [
        "membership.added",
        "membership.removed",
        "role.changed",
        "invite.created",
        "invite.revoked",
        "invite.accepted",
        "organization.settings_changed",
        "plan.changed",
        "project.created",
        "project.renamed",
        "project.deleted",
        "demo.identity_switched",
      ].sort(),
    );
  });

  it("has no problem: every event is named, targeted, caused by a known actor type, with strict clean metadata", () => {
    expect(auditRegistryProblems(AUDIT_EVENTS)).toEqual([]);
  });

  it("project events carry no metadata at all: a rename records the project's id, never its name (rule 14)", () => {
    for (const action of ["project.created", "project.renamed", "project.deleted"] as const) {
      expect(AUDIT_EVENTS[action].target).toBe("project");
      expect(parseAuditEvent(action, {}, "user")?.metadata).toEqual({});
      expect(parseAuditEvent(action, { name: `Project ${sentinel()}` }, "user"), action).toBeNull();
    }
  });

  it("plan.changed is the system's: a member's action may not cause it (ADR 0006, ADR 0010 rule 16)", () => {
    expect(parseAuditEvent("plan.changed", {}, "user")).toBeNull();
    expect(parseAuditEvent("plan.changed", {}, "system")).not.toBeNull();
  });

  it("the demo seed's system actor may cause exactly membership.added, invite.created and project.created (C6 A)", () => {
    const systemEvents = (Object.keys(AUDIT_EVENTS) as AuditAction[])
      .filter((action) => (AUDIT_EVENTS[action].actors as readonly string[]).includes("system"))
      .sort();
    expect(systemEvents).toEqual(
      ["invite.created", "membership.added", "plan.changed", "project.created"].sort(),
    );
    expect(parseAuditEvent("membership.added", { role: "viewer" }, "system")).not.toBeNull();
    expect(parseAuditEvent("project.renamed", {}, "system")).toBeNull();
    expect(parseAuditEvent("demo.identity_switched", {}, "system")).toBeNull();
    expect(parseAuditEvent("demo.identity_switched", {}, "user")?.target).toBe("user");
  });

  it("the largest valid metadata of every event is far below the database's 2048-byte CHECK", () => {
    for (const [action, metadata] of Object.entries(VALID)) {
      expect(
        parseAuditEvent(action, metadata, AUDIT_EVENTS[action as AuditAction].actors[0]!),
        action,
      ).not.toBeNull();
      expect(byteLength(JSON.stringify(metadata)), action).toBeLessThan(256);
    }
  });
});

describe("every schema refuses a token, a password, an address and free text (the fixtures)", () => {
  const fixtures = (): Array<
    [string, (valid: Record<string, unknown>) => Record<string, unknown>]
  > => [
    ["a token", (valid) => ({ ...valid, token: sentinel() })],
    ["a password", (valid) => ({ ...valid, password: sentinel() })],
    ["an address", (valid) => ({ ...valid, email: `${sentinel()}@example.test` })],
    ["a name", (valid) => ({ ...valid, name: `Person ${sentinel()}` })],
    [
      "free text under a known key",
      (valid) =>
        Object.fromEntries(Object.keys(valid).map((key) => [key, `free text ${sentinel()}`])),
    ],
  ];

  it.each(Object.keys(VALID) as AuditAction[])("%s", (action) => {
    const actor = AUDIT_EVENTS[action].actors[0]!;
    const valid = VALID[action];
    expect(parseAuditEvent(action, valid, actor)).not.toBeNull(); // the control: the valid one passes
    for (const [label, make] of fixtures()) {
      const bad = make(valid);
      if (Object.keys(valid).length === 0 && label === "free text under a known key") continue; // no key to fill
      expect(parseAuditEvent(action, bad, actor), `${action}: ${label}`).toBeNull();
    }
  });

  it("an unknown action, a non-object, and an action named like an inherited property are refused", () => {
    expect(parseAuditEvent("project.stolen", {}, "user")).toBeNull();
    expect(parseAuditEvent("project.created", "free text", "user")).toBeNull();
    expect(parseAuditEvent("constructor", {}, "user")).toBeNull();
    expect(parseAuditEvent(42, {}, "user")).toBeNull();
  });
});

describe("the walker (audit-policy.ts), each rule with a control", () => {
  const bad = (metadata: z.ZodObject) =>
    auditRegistryProblems(
      defineAuditEvents({ "thing.done": { target: "project", actors: ["user"], metadata } }),
    );

  it.each([
    ["pass", "password"],
    ["pass", "passphrase"],
    ["token", "resetToken"],
    ["secret", "client_secret"],
    ["hash", "passwordHash"],
    ["email", "email"],
    ["email", "mail"],
    ["name", "userName"],
    ["name", "username"],
    ["ip", "ipAddress"],
    ["ip", "ip"],
    ["agent", "userAgent"],
    ["card", "cardNumber"],
  ])("a key with the word %s is refused (%s)", (_word, key) => {
    expect(forbiddenKey(key), key).toBe(true);
    expect(bad(z.strictObject({ [key]: z.uuid() }))).toEqual([
      `thing.done: ${key}: the key names personal data or a secret`,
    ]);
  });

  it("CONTROL: words are matched whole, so membershipId, recipient, organizationId, role and shipped pass", () => {
    for (const key of [
      "membershipId",
      "recipient",
      "organizationId",
      "role",
      "shipped",
      "from",
      "to",
      "changed",
    ]) {
      expect(forbiddenKey(key), `${key}: ${wordsOf(key).join(" ")}`).toBe(false);
    }
    expect(wordsOf("membershipId")).toEqual(["membership", "id"]);
    expect(wordsOf("ip_address")).toEqual(["ip", "address"]);
  });

  it("a plain string is refused; a uuid, an enum, a literal, a boolean and an array of uuids pass (the control)", () => {
    expect(bad(z.strictObject({ note: z.string() }))).toEqual([
      "thing.done: note: a string that is not a uuid or an enum (format: none)",
    ]);
    expect(
      bad(
        z.strictObject({
          id: z.uuid(),
          role: roleSchema,
          kind: z.literal("a"),
          done: z.boolean(),
          ids: z.array(z.uuid()),
        }),
      ),
    ).toEqual([]);
  });

  it("nesting deeper than 2 is refused; one nested object passes (the control)", () => {
    expect(bad(z.strictObject({ a: z.strictObject({ id: z.uuid() }) }))).toEqual([]);
    expect(
      bad(z.strictObject({ a: z.strictObject({ b: z.strictObject({ id: z.uuid() }) }) })),
    ).toEqual(["thing.done: a.b: nested deeper than 2"]);
  });

  it("a non-strict object is refused, at the top and nested", () => {
    expect(bad(z.object({ id: z.uuid() }))).toEqual([
      "thing.done: metadata: the object is not strict, so an undeclared field is not refused",
    ]);
    expect(bad(z.strictObject({ a: z.object({ id: z.uuid() }) }))).toEqual([
      "thing.done: a: the object is not strict, so an undeclared field is not refused",
    ]);
  });

  it("a bad name, an unknown target, no actor and an unknown actor are refused", () => {
    const registry = {
      Thing: { target: "project", actors: ["user"], metadata: z.strictObject({}) },
      "thing.moved": { target: "planet", actors: [], metadata: z.strictObject({}) },
      "thing.seen": { target: "user", actors: ["robot"], metadata: z.strictObject({}) },
    } as unknown as Parameters<typeof auditRegistryProblems>[0];
    expect(auditRegistryProblems(registry)).toEqual([
      "Thing: the name is not entity.action in lower case",
      "thing.moved: the target is not a known kind",
      "thing.moved: no actor type may cause it",
      'thing.seen: "robot" is not an actor type',
    ]);
    expect(metadataProblems(z.string())).toEqual(["the metadata is not an object schema"]);
  });

  it("a uuid in a uuid field is accepted and a random id from the runtime passes", () => {
    const schema = z.strictObject({ id: z.uuid() });
    expect(schema.safeParse({ id: randomUUID() }).success).toBe(true);
  });
});
