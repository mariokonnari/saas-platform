import type { Permission } from "@saas/shared";
import { useOutletContext } from "react-router";
import type { Membership, MyOrganization } from "../api/client.js";

// What a screen inside an organization knows (orgs-and-invites stop 6a). The organization layout (src/shell/organization-layout.tsx) gives
// it to the screens below it only AFTER the server confirmed the membership, so a screen never renders for an organization the person
// is not a member of, whatever the address bar or the remembered organization says.
//
// `can` is the ONE question a screen asks before it shows a control (design principles R23, ADR 0004 rule 5): is this permission in the
// list the membership route returned? That list is what the shared `authorize` granted on the server (membershipView, D10). The web never
// computes a permission from a role and never reads one (the guard of tools/src/policy/authorization-reach.ts). Hiding is display only:
// every route still refuses a role without the permission (a 403), tested in packages/db/test/api-organization-routes.test.ts.

export interface OrganizationContext {
  organizationId: string;
  /** The organization as the person's own list shows it, or null when the list does not hold it yet. */
  organization: Pick<MyOrganization, "id" | "name"> | null;
  membership: Membership;
}

/** True when the membership the server returned holds the permission. */
export function can(membership: Pick<Membership, "permissions">, permission: Permission): boolean {
  return membership.permissions.includes(permission);
}

export function useOrganization(): OrganizationContext {
  return useOutletContext<OrganizationContext>();
}
