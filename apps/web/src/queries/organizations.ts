import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import type { ApiClient } from "../api/client.js";
import { queryKeys } from "./keys.js";
import { markLeft } from "./query-client.js";

// The organization queries and mutations (orgs-and-invites stop 6a). Each query's key comes from keys.ts and carries the user and, for an
// organization's data, the organization; each mutation names its organization in `meta`, so a 404 it gets follows the rule of
// query-client.ts.

export const myOrganizationsQuery = (client: ApiClient, userId: string) =>
  queryOptions({
    queryKey: queryKeys.myOrganizations(userId),
    queryFn: () => client.myOrganizations(),
  });

export const membershipQuery = (client: ApiClient, userId: string, organizationId: string) =>
  queryOptions({
    queryKey: queryKeys.membership(userId, organizationId),
    queryFn: () => client.membership(organizationId),
  });

export const settingsQuery = (client: ApiClient, userId: string, organizationId: string) =>
  queryOptions({
    queryKey: queryKeys.settings(userId, organizationId),
    queryFn: () => client.settings(organizationId),
  });

/** Create an organization; afterwards the person's list is asked again. */
export function useCreateOrganization(client: ApiClient, userId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { name: string }) => client.createOrganization(input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.myOrganizations(userId) }),
  });
}

/** Rename an organization; afterwards its settings and the person's list (which shows the name) are asked again. */
export function useRenameOrganization(client: ApiClient, userId: string, organizationId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { organizationId },
    mutationFn: (input: { name: string }) => client.renameOrganization(organizationId, input),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.settings(userId, organizationId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.myOrganizations(userId) }),
      ]),
  });
}

// ---- Stop 6b: members and invitations. Each change invalidates EXACTLY the queries it affects, by keys that hold the organization id:
//   a role change      the member list; and, when it is the caller's own role, the caller's membership (its permissions changed)
//   a removal          the member list
//   leaving            the caller's list of organizations, and everything of that organization is REMOVED from the cache (not refetched:
//                      the membership is gone, so a refetch would only be the 404)
//   an invitation      the invitation list (create and revoke)
//   accepting          the caller's list of organizations
// A 404 from any of them follows the rule of query-client.ts (stop 6a), through `meta.organizationId`.

export const membersQuery = (client: ApiClient, userId: string, organizationId: string) =>
  queryOptions({
    queryKey: queryKeys.members(userId, organizationId),
    queryFn: () => client.members(organizationId),
  });

export const invitationsQuery = (client: ApiClient, userId: string, organizationId: string) =>
  queryOptions({
    queryKey: queryKeys.invitations(userId, organizationId),
    queryFn: () => client.invitations(organizationId),
  });

export function useChangeRole(client: ApiClient, userId: string, organizationId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { organizationId },
    mutationFn: (input: { memberId: string; body: { role: string } }) =>
      client.changeRole(organizationId, input.memberId, input.body),
    onSuccess: (_answer, input) =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.members(userId, organizationId) }),
        ...(input.memberId === userId
          ? [
              queryClient.invalidateQueries({
                queryKey: queryKeys.membership(userId, organizationId),
              }),
            ]
          : []),
      ]),
  });
}

export function useRemoveMember(client: ApiClient, userId: string, organizationId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { organizationId },
    mutationFn: (memberId: string) => client.removeMember(organizationId, memberId),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.members(userId, organizationId) }),
  });
}

export function useLeave(client: ApiClient, userId: string, organizationId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { organizationId },
    mutationFn: () => client.leave(organizationId),
    onSuccess: async () => {
      // Marked BEFORE the removal: a query of this organization re-created while its layout is still mounted gets the 404, which is
      // then the expected answer and not a lost membership (note N393).
      markLeft(queryClient, userId, organizationId);
      queryClient.removeQueries({ queryKey: queryKeys.organization(userId, organizationId) });
      await queryClient.invalidateQueries({ queryKey: queryKeys.myOrganizations(userId) });
    },
  });
}

export function useCreateInvitation(client: ApiClient, userId: string, organizationId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { organizationId },
    mutationFn: (body: { email: string; role: string }) =>
      client.createInvitation(organizationId, body),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.invitations(userId, organizationId) }),
  });
}

export function useRevokeInvitation(client: ApiClient, userId: string, organizationId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { organizationId },
    mutationFn: (invitationId: string) => client.revokeInvitation(organizationId, invitationId),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.invitations(userId, organizationId) }),
  });
}
