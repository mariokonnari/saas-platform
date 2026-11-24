import type { InvitationRole, Role } from "@saas/shared";

// The rows the scoped layer hands out, written out by hand. They are not inferred from the Drizzle tables on
// purpose: an inferred type is declared in drizzle-orm, and the public-surface test refuses to let anything of
// drizzle-orm reach an app through the entry (note N71). Dates are Date objects.

export type { Role };

/** A project name: not blank and at most 200 characters, which the database CHECK enforces, and unique per organization. */
export type ProjectName = string;

export interface Organization {
  id: string;
  name: string;
  createdAt: Date;
  updatedAt: Date;
}

/** A person. Global: they can belong to any number of organizations. */
export interface User {
  id: string;
  email: string;
  name: string;
  /** When the person used the emailed link, or null while the address is unproven (ADR 0013 D1). */
  emailVerifiedAt: Date | null;
  createdAt: Date;
}

/**
 * Who a live session belongs to (ADR 0003 rule 1: identity only, no organization and no role). The cookie value and its hash
 * are not in it. `csrfToken` is returned because the client must send it back (ADR 0013 D3).
 */
export interface SessionIdentity {
  userId: string;
  csrfToken: string;
  /** The idle expiry after any slide this read did. Never later than `absoluteExpiresAt`. */
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}

/** One person's membership of the organization of the context, with the three user fields a member list may show and no others. */
export interface Membership {
  id: string;
  userId: string;
  role: Role;
  createdAt: Date;
  user: { id: string; name: string; email: string };
}

/** One of the authenticated person's own organizations, with the role they hold in it (register row 10). */
export interface MyOrganization {
  id: string;
  name: string;
  role: Role;
  /** When the person joined: their membership's created_at. */
  joinedAt: Date;
}

/**
 * One invitation of the organization of the context (ADR 0014, orgs-and-invites stop 4a). The token's hash is never here: `sent`
 * says only whether the job stored one ("Not sent" when false, D15), and `expired` is read on the database's clock.
 */
export interface Invitation {
  id: string;
  email: string;
  role: InvitationRole;
  invitedByUserId: string;
  createdAt: Date;
  expiresAt: Date;
  sent: boolean;
  expired: boolean;
}

export interface Project {
  id: string;
  organizationId: string;
  name: ProjectName;
  /** Set once from the verified context and never changed (the runtime role cannot update the column). */
  createdByUserId: string;
  createdAt: Date;
  updatedAt: Date;
}
