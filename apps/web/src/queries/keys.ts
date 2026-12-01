import type { AuditAction } from "@saas/shared";

// The query keys of the app (orgs-and-invites stop 6a; decision D12, note N323). Every key is built HERE and nowhere else, so the rule
// holds in one place: a key names whose data it is.
//
// Everyday analogy: a cloakroom. Each coat hangs under a ticket, and the ticket names the person AND the room. A ticket that only said
// "the blue coat" would hand one guest's coat to the next guest who asked for a blue coat.
//
//   - Everything belongs to a signed-in person, so every key starts with ["user", userId].
//   - Everything of an organization then has ["organization", organizationId]. A screen of organization B can only read B's entries: the
//     data of A, even fresh in the cache, sits under another key. A key without the organization id would show A's settings on B's screen
//     until B's answer arrived (the test "switches quickly and never shows A's data in B's screen", test/queries/organization-switch.test.tsx).
//   - The user id is more than D12 asked for (the owner's decision D12 names the organization id): a second person signed in on the same
//     tab could not read the first person's entries even if the cache were not cleared at logout. The cache IS cleared at logout too
//     (src/App.tsx); the two are separate defences.
//
// The shapes are positional, and `organizationOfKey` reads them back for the 404 rule (src/queries/query-client.ts).

/** The filters as the route receives them (no cursor): what decides which events an audit query holds. */
export type AuditFilterQuery = Readonly<{
  action?: AuditAction;
  actorUserId?: string;
  occurredFrom?: string;
  occurredBefore?: string;
}>;

export const queryKeys = {
  /** The person's own organizations (`GET /organizations`). */
  myOrganizations: (userId: string) => ["user", userId, "organizations"] as const,
  /** The caller's membership and permissions in one organization (`GET …/membership`). */
  membership: (userId: string, organizationId: string) =>
    ["user", userId, "organization", organizationId, "membership"] as const,
  /** The organization's members, with the caller's actions on each (`GET …/members`, stop 6b). */
  members: (userId: string, organizationId: string) =>
    ["user", userId, "organization", organizationId, "members"] as const,
  /** The organization's pending invitations (`GET …/invitations`, stop 6b). */
  invitations: (userId: string, organizationId: string) =>
    ["user", userId, "organization", organizationId, "invitations"] as const,
  /** Everything of one organization: what a lost membership or a leave removes (a prefix, stop 6b). */
  organization: (userId: string, organizationId: string) =>
    ["user", userId, "organization", organizationId] as const,
  /** The organization's projects (`GET …/projects`, projects stop 4). */
  projects: (userId: string, organizationId: string) =>
    ["user", userId, "organization", organizationId, "projects"] as const,
  /**
   * One project of the organization (`GET …/projects/:projectId`). Its own segment, "project", and NOT below the list's key: TanStack
   * matches keys by prefix, so a key below the list's would be invalidated by every change of the list, and "each change invalidates
   * exactly the queries it affects" would not hold.
   */
  project: (userId: string, organizationId: string, projectId: string) =>
    ["user", userId, "organization", organizationId, "project", projectId] as const,
  /**
   * The organization's audit log under one set of filters (`GET …/audit-events`, projects stop 5). An infinite query: one entry holds every
   * page loaded so far. The FILTERS are part of the key, so another set of filters is another entry that starts from its first page, and
   * the cursor is NOT (it is the page parameter inside the entry: "Load more" adds a page to the same entry and keeps the earlier ones).
   */
  auditEvents: (userId: string, organizationId: string, filters: AuditFilterQuery) =>
    ["user", userId, "organization", organizationId, "audit-events", filters] as const,
  /** The organization's settings (`GET …/settings`). */
  settings: (userId: string, organizationId: string) =>
    ["user", userId, "organization", organizationId, "settings"] as const,
};

/** The organization a key belongs to, or undefined for a key of no organization. */
export function organizationOfKey(key: readonly unknown[]): string | undefined {
  if (key[0] === "user" && key[2] === "organization" && typeof key[3] === "string") return key[3];
  return undefined;
}

/** True when a key is the membership query of that organization (its own 404 is already the answer, so it is not asked twice). */
export function isMembershipKey(key: readonly unknown[]): boolean {
  return organizationOfKey(key) !== undefined && key[4] === "membership" && key.length === 5;
}
