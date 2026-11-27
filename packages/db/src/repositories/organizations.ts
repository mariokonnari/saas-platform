import { authorize } from "@saas/shared";
import { eq } from "drizzle-orm";
import type { VerifiedContext } from "../context.js";
import { DataError, dataGuarded } from "../data-error.js";
import type { Tx } from "../handle.js";
import type { Organization } from "../models.js";
import { organizations } from "../schema/tables.js";
import { recordEvent, type AuditRequest } from "./audit.js";
import { freshRole, lockOrganization } from "./organization-lock.js";

// The organization of the context, and only that one. `organizations` is the tenant root, scoped by its own id
// (ADR 0002), so the predicate is the id of the context: there is no way to name another organization here.
// Creating an organization has no organization context yet: it is a named user-scoped function (register row 11).
//
// Renaming (orgs-and-invites stop 3; settings:update) follows the order of every write of the step (organization-lock.ts):
// the organization row first, the actor's role read again under it, then the UPDATE, then
// `organization.settings_changed {changed: ["name"]}` (ADR 0010 rule 14: which settings changed, never their values).

/** Why a rename was refused: the actor is gone, or their role, read now, may not change the settings. */
export type OrganizationWrite = { ok: true } | { ok: false; reason: "not_member" | "forbidden" };

export interface OrganizationRepository {
  get(): Promise<Organization | null>;
  rename(input: { name: string }, audit: AuditRequest): Promise<OrganizationWrite>;
}

const columns = {
  id: organizations.id,
  name: organizations.name,
  createdAt: organizations.createdAt,
  updatedAt: organizations.updatedAt,
};

/** The organization name rule of the database CHECK (non-blank, at most 200), checked first so a bad name is no SQL error. */
export function isOrganizationName(value: unknown): value is string {
  return typeof value === "string" && /\S/.test(value) && value.length <= 200;
}

export function organizationRepository(tx: Tx, context: VerifiedContext): OrganizationRepository {
  return {
    get() {
      return dataGuarded("organization.get", async () => {
        const [row] = await tx
          .select(columns)
          .from(organizations)
          .where(eq(organizations.id, context.organizationId));
        return row ?? null;
      });
    },

    rename(input, audit) {
      return dataGuarded("organization.rename", async () => {
        const name = (input as { name?: unknown } | null)?.name;
        if (!isOrganizationName(name)) throw new DataError("organization.rename", "INVALID_INPUT");
        if (!(await lockOrganization(tx, context.organizationId)))
          return { ok: false, reason: "not_member" };
        const actorRole = await freshRole(tx, context.organizationId, context.userId);
        if (actorRole === null) return { ok: false, reason: "not_member" };
        if (!authorize({ userId: context.userId, role: actorRole }, "settings:update"))
          return { ok: false, reason: "forbidden" };
        const updated = await tx
          .update(organizations)
          .set({ name, updatedAt: new Date() })
          .where(eq(organizations.id, context.organizationId))
          .returning({ id: organizations.id });
        if (updated.length !== 1) throw new DataError("organization.rename", "UNKNOWN");
        await recordEvent(
          tx,
          context,
          {
            action: "organization.settings_changed",
            targetId: null,
            metadata: { changed: ["name"] },
          },
          audit,
        );
        return { ok: true };
      });
    },
  };
}
