import { AUDIT_EVENTS, type AuditAction } from "@saas/shared";

// Every event of the audit log in words (projects stop 5; ADR 0015). ONE typed map: `Record<AuditAction, string>` makes a registered action
// without words a compile error (`tsc -b`), and test/audit/actions.test.ts checks the same thing at run time (every key of the registry has
// non-empty words, and the map has no word for an action that is not registered), because a test run does not type-check.
//
// The words name what happened, not who did it or to what: the screen shows the actor and the target in their own columns. "Invitation
// created" and not "sent": an invitation is unsent until its job runs (N388), and the log records the creation.

export const AUDIT_ACTION_WORDS: Readonly<Record<AuditAction, string>> = {
  "membership.added": "Member added",
  "membership.removed": "Member removed",
  "role.changed": "Role changed",
  "invite.created": "Invitation created",
  "invite.revoked": "Invitation revoked",
  "invite.accepted": "Invitation accepted",
  "organization.settings_changed": "Settings changed",
  "plan.changed": "Plan changed",
  "project.created": "Project created",
  "project.renamed": "Project renamed",
  "project.deleted": "Project deleted",
  "demo.identity_switched": "Switched person (demo)",
};

/** Every registered action, in the registry's order: the choices of the action filter. */
export const AUDIT_ACTIONS = Object.keys(AUDIT_EVENTS) as AuditAction[];

/** True when the text is a registered action (a value typed into the address is checked before it is sent). */
export function isAuditAction(value: string): value is AuditAction {
  return Object.hasOwn(AUDIT_EVENTS, value);
}
