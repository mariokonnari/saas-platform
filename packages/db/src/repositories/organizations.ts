import { eq } from "drizzle-orm";
import type { VerifiedContext } from "../context.js";
import type { Tx } from "../handle.js";
import type { Organization } from "../models.js";
import { organizations } from "../schema/tables.js";

// The organization of the context, and only that one. `organizations` is the tenant root, scoped by its own id
// (ADR 0002), so the predicate is the id of the context: there is no way to name another organization here.
// Reading is all there is: creating an organization has no organization context yet (register row 11).

export interface OrganizationReader {
  get(): Promise<Organization | null>;
}

const columns = {
  id: organizations.id,
  name: organizations.name,
  createdAt: organizations.createdAt,
  updatedAt: organizations.updatedAt,
};

export function organizationRepository(tx: Tx, context: VerifiedContext): OrganizationReader {
  return {
    async get() {
      const [row] = await tx
        .select(columns)
        .from(organizations)
        .where(eq(organizations.id, context.organizationId));
      return row ?? null;
    },
  };
}
