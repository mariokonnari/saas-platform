import { infiniteQueryOptions } from "@tanstack/react-query";
import type { ApiClient } from "../api/client.js";
import { queryKeys, type AuditFilterQuery } from "./keys.js";

// The audit log's query (projects stop 5; the route of N309; ADR 0015). An INFINITE query: one cache entry per organization and set of
// filters, holding every page loaded so far.
//
//   the first page     asked with the filters and no cursor (`initialPageParam: null`).
//   Load more          `fetchNextPage`: the next page is asked with the last page's `nextCursor` AND THE SAME FILTERS (the cursor is a
//                      position only; it does not remember the filters), and is appended: the earlier pages stay.
//   the last page      `nextCursor: null` becomes "no next page", so the screen stops offering Load more.
//   a filter change    another key (the filters are in it), so another entry that starts from its first page; the old entry is not
//                      shown meanwhile, because no placeholder data is used (query-client.ts).
//   coming back to the tab   NOT asked again (`refetchOnWindowFocus: false`, unlike the app's default). Asking again would refetch every
//                      loaded page and move the rows under a reader's eyes; an audit log is read, and the screen says "Newer events appear
//                      when you refresh". Opening the page again (or a reload) asks the server, as every screen does.

export const auditEventsQuery = (
  client: ApiClient,
  userId: string,
  organizationId: string,
  filters: AuditFilterQuery,
) =>
  infiniteQueryOptions({
    queryKey: queryKeys.auditEvents(userId, organizationId, filters),
    queryFn: ({ pageParam }) =>
      client.auditEvents(organizationId, {
        ...filters,
        ...(pageParam === null ? {} : { cursor: pageParam }),
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchOnWindowFocus: false,
  });
