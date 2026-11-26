import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import type { ApiClient } from "../api/client.js";
import { queryKeys } from "./keys.js";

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
