import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import type { ApiClient, ProjectView } from "../api/client.js";
import { queryKeys } from "./keys.js";

// The project queries and mutations (projects stop 4; the routes of stop 3, ADR 0015). Every key comes from keys.ts and holds the user and
// the organization; every mutation names its organization in `meta`, so a 404 it gets follows the rule of query-client.ts (stop 6a: ask the
// membership once; gone means the chooser, still there means only the project was missing).
//
// Each change invalidates EXACTLY the queries it affects:
//   create    the list (a new row). No project's own query: none exists for a project that did not exist.
//   rename    the list (the row's name and updated date) and that project's own query, each by its EXACT key: the list's key is not a prefix
//             of a project's (keys.ts), and no other project changed.
//   delete    the list; that project's own query is REMOVED, not refetched (the project is gone, so a refetch would only be the 404).
// Nothing else of the organization is touched: the members, invitations, settings and membership did not change.

export const projectsQuery = (client: ApiClient, userId: string, organizationId: string) =>
  queryOptions({
    queryKey: queryKeys.projects(userId, organizationId),
    queryFn: () => client.projects(organizationId),
  });

export const projectQuery = (
  client: ApiClient,
  userId: string,
  organizationId: string,
  projectId: string,
) =>
  queryOptions({
    queryKey: queryKeys.project(userId, organizationId, projectId),
    queryFn: () => client.project(organizationId, projectId),
  });

export function useCreateProject(client: ApiClient, userId: string, organizationId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { organizationId },
    mutationFn: (input: { name: string }) => client.createProject(organizationId, input),
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: queryKeys.projects(userId, organizationId),
        exact: true,
      }),
  });
}

export function useRenameProject(
  client: ApiClient,
  userId: string,
  organizationId: string,
  projectId: string,
) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { organizationId },
    mutationFn: (input: { name: string }) => client.renameProject(organizationId, projectId, input),
    onSuccess: (renamed: ProjectView) => {
      // The answer IS the renamed project, as the server built it for this caller: shown at once, then both queries are asked again.
      queryClient.setQueryData(queryKeys.project(userId, organizationId, projectId), renamed);
      return Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.projects(userId, organizationId),
          exact: true,
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.project(userId, organizationId, projectId),
          exact: true,
        }),
      ]);
    },
  });
}

export function useDeleteProject(
  client: ApiClient,
  userId: string,
  organizationId: string,
  projectId: string,
) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { organizationId },
    mutationFn: () => client.deleteProject(organizationId, projectId),
    onSuccess: () => {
      queryClient.removeQueries({
        queryKey: queryKeys.project(userId, organizationId, projectId),
        exact: true,
      });
      return queryClient.invalidateQueries({
        queryKey: queryKeys.projects(userId, organizationId),
        exact: true,
      });
    },
  });
}
