import { z } from "zod";
import { roleSchema } from "./roles.js";

// The audit event registry (ADR 0010 rules 13 to 16; audit foundation stop 4): the ONE list of what may be written to
// the audit log. Each event has its `entity.action` name, the kind of thing it is about (its target), the actor types
// that may cause it, and a STRICT Zod schema of its metadata: ids, roles and setting keys only, never content, a name,
// an address, a secret or a token (rule 15). `audit-policy.ts` walks every schema as data and refuses a field named
// like personal data or a secret, any string that is not a uuid or an enum, a non-strict object and nesting deeper
// than 2. The writer (`scope.audit.record` in packages/db) parses every event with `parseAuditEvent` before it runs a
// statement, so an undeclared key, a free-text value or an unknown action never reaches the database.

/** What an event is about: the `target_type` column. The target's id is `target_id` (null for none). */
export const AUDIT_TARGETS = ["user", "invitation", "organization", "project"] as const;
export type AuditTarget = (typeof AUDIT_TARGETS)[number];

/** Who may cause an event: a member (`user`) or the system (a job, the Stripe webhook; ADR 0010 rule 16). */
export type AuditActorType = "user" | "system";

/**
 * The organization settings a settings event may name (ADR 0010 rule 14: WHICH settings changed, never their values).
 * The organization has one setting today, its name; the orgs-and-invites step adds the others (a landing row).
 */
export const ORGANIZATION_SETTING_KEYS = ["name"] as const;

export interface AuditEventDefinition {
  target: AuditTarget;
  actors: readonly AuditActorType[];
  metadata: z.ZodObject;
}

/** Keeps the literal event names and types of a registry. The tests make bad registries the same way. */
export function defineAuditEvents<const R extends Readonly<Record<string, AuditEventDefinition>>>(
  registry: R,
): Readonly<R> {
  return Object.freeze(registry);
}

const none = () => z.strictObject({});

// THE SYSTEM ACTOR ON THREE EVENTS (going-public stop 6, C6 A, N449): a new demo organization is seeded by the system actor
// `demo-seed`, so its first events say who really made those rows. Only `membership.added`, `invite.created` and
// `project.created` may be the system's, and only through the demo seed's writer in packages/db, which takes no label from input.
export const AUDIT_EVENTS = defineAuditEvents({
  "membership.added": {
    target: "user",
    actors: ["user", "system"],
    metadata: z.strictObject({ role: roleSchema }),
  },
  "membership.removed": {
    target: "user",
    actors: ["user"],
    metadata: z.strictObject({ role: roleSchema }),
  },
  "role.changed": {
    target: "user",
    actors: ["user"],
    metadata: z.strictObject({ from: roleSchema, to: roleSchema }),
  },
  "invite.created": {
    target: "invitation",
    actors: ["user", "system"],
    metadata: z.strictObject({ role: roleSchema }),
  },
  "invite.revoked": { target: "invitation", actors: ["user"], metadata: none() },
  "invite.accepted": {
    target: "invitation",
    actors: ["user"],
    metadata: z.strictObject({ role: roleSchema }),
  },
  "organization.settings_changed": {
    target: "organization",
    actors: ["user"],
    metadata: z.strictObject({
      changed: z
        .array(z.enum(ORGANIZATION_SETTING_KEYS))
        .min(1)
        .max(ORGANIZATION_SETTING_KEYS.length),
    }),
  },
  // The plan keys arrive with the Stripe step, which defines this event's metadata (a landing row); until then it
  // carries none, and only the system writer may cause it (ADR 0006: a webhook, not a person).
  "plan.changed": { target: "organization", actors: ["system"], metadata: none() },
  // Project events carry ids only: the project is the target, and a rename records no name (rule 14).
  "project.created": { target: "project", actors: ["user", "system"], metadata: none() },
  "project.renamed": { target: "project", actors: ["user"], metadata: none() },
  "project.deleted": { target: "project", actors: ["user"], metadata: none() },
  // "View as" in a demo (going-public stop 6, C4 A, N449 Q2): every switch of a demo session to another person of the same demo.
  // The actor is who the visitor was, the target who they become. Ids only: the target's role is read from the log's own
  // membership, never stored here.
  "demo.identity_switched": { target: "user", actors: ["user"], metadata: none() },
});

export type AuditEvents = typeof AUDIT_EVENTS;
export type AuditAction = keyof AuditEvents & string;
/** The events a member's action may cause: the ones `scope.audit.record` accepts. */
export type UserAuditAction = {
  [A in AuditAction]: "user" extends AuditEvents[A]["actors"][number] ? A : never;
}[AuditAction];
export type AuditMetadata<A extends AuditAction> = z.infer<AuditEvents[A]["metadata"]>;

/** A parsed event: its definition's target kind, and metadata that its strict schema accepted. */
export interface ParsedAuditEvent {
  action: AuditAction;
  target: AuditTarget;
  metadata: Record<string, unknown>;
}

/**
 * Checks one event against the registry: a registered action that `actor` may cause, and metadata its strict schema
 * accepts. Returns the event, or null with nothing about the values (the caller reports a fixed refusal).
 */
export function parseAuditEvent(
  action: unknown,
  metadata: unknown,
  actor: AuditActorType,
): ParsedAuditEvent | null {
  if (typeof action !== "string" || !Object.hasOwn(AUDIT_EVENTS, action)) return null;
  const definition = (AUDIT_EVENTS as Readonly<Record<string, AuditEventDefinition>>)[action]!;
  if (!definition.actors.includes(actor)) return null;
  const parsed = definition.metadata.safeParse(metadata);
  if (!parsed.success) return null;
  return {
    action: action as AuditAction,
    target: definition.target,
    metadata: parsed.data as Record<string, unknown>,
  };
}
