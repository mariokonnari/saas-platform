import type { Role } from "@saas/shared";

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
  createdAt: Date;
}

/** One person's membership of the organization of the context, with the three user fields a member list may show and no others. */
export interface Membership {
  id: string;
  userId: string;
  role: Role;
  createdAt: Date;
  user: { id: string; name: string; email: string };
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
