import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import type { ApiClient } from "../api/client.js";
import { ApiError } from "../api/errors.js";
import { isMembershipKey, organizationOfKey, queryKeys } from "./keys.js";

// The app's query client (orgs-and-invites stop 6a; D12, note N323), and the one rule for a 404 (the owner's decision, note N373).
//
// Under /organizations/:organizationId the API answers ONE 404 for an unknown organization, a non-member and a missing item (ADR 0011),
// so a 404 alone does not say whether the person lost the organization or only one thing in it (a member someone else already removed).
// The rule:
//   a 404 from any organization route   ask GET …/membership ONCE (one request at a time per organization, however many queries failed);
//     the membership answers 404         the membership is gone: clear the WHOLE cache, as D12 recorded, and tell the app (it forgets the
//                                        remembered organization and goes back to the chooser);
//     it answers 200                     only the item was missing: the cache is kept;
//     anything else                      nothing is decided: the cache is kept, the screen shows its own error.
//   a 404 of the membership query itself  that IS the answer: no second request, the same as a probe that answered 404.
//
// The defaults, and why:
//   retry: false             a 4xx will not change by asking again, and a 5xx or a network failure is shown with a "Try again" button the
//                            person controls; three silent retries would hide a down API for seconds.
//   no placeholderData       `keepPreviousData` would show organization A's data while B's loads: exactly what D12 forbids.
//   refetchOnWindowFocus     kept (the library default): coming back to the tab asks the server again, the server being the authority.

export interface AppQueryClientOptions {
  client: ApiClient;
  /** The membership of this organization is gone: the cache is already cleared when this is called. */
  onMembershipLost: (organizationId: string) => void;
}

/**
 * The organizations each query client's person has LEFT on purpose in this page (orgs-and-invites stop 7, note N393). Leaving removes the
 * organization's queries while its layout may still be mounted for a moment; a query re-created there would get the 404 (the membership
 * is gone, by the person's own choice), and the rule below would clear the cache and send them to the chooser saying the organization
 * "is not available", racing the landing the leave navigates to. Two defences: the organization's queries get the default
 * `enabled: false`, so a query re-created there does not fetch at all (no request, no 404); and a 404 for an organization in this set is
 * the expected answer, ignored. The first was added when the stricter test still saw the two requests under load (note N393).
 */
const left = new WeakMap<QueryClient, Set<string>>();

/** Records that the person left this organization (the leave mutation calls it before it removes the organization's queries). */
export function markLeft(queryClient: QueryClient, userId: string, organizationId: string): void {
  const set = left.get(queryClient) ?? new Set<string>();
  set.add(organizationId);
  left.set(queryClient, set);
  queryClient.setQueryDefaults(queryKeys.organization(userId, organizationId), { enabled: false });
}

/** The person joined this organization again (accepting an invitation): its queries fetch, and its 404s follow the rule, again. */
export function markJoined(queryClient: QueryClient, userId: string, organizationId: string): void {
  left.get(queryClient)?.delete(organizationId);
  queryClient.setQueryDefaults(queryKeys.organization(userId, organizationId), { enabled: true });
}

export function createAppQueryClient({
  client,
  onMembershipLost,
}: AppQueryClientOptions): QueryClient {
  const asking = new Map<string, Promise<void>>();

  const lost = (organizationId: string) => {
    queryClient.clear();
    onMembershipLost(organizationId);
  };

  /** One membership request per organization at a time; the 404s that arrive meanwhile wait for the same answer. */
  const askMembership = (organizationId: string): Promise<void> => {
    const pending = asking.get(organizationId);
    if (pending !== undefined) return pending;
    const answer = client.membership(organizationId).then(
      () => undefined,
      (error: unknown) => {
        if (error instanceof ApiError && error.kind === "not_found") lost(organizationId);
      },
    );
    const settled = answer.finally(() => asking.delete(organizationId));
    asking.set(organizationId, settled);
    return settled;
  };

  const onNotFound = (error: unknown, organizationId: string | undefined, membership: boolean) => {
    if (!(error instanceof ApiError && error.kind === "not_found")) return;
    if (organizationId === undefined) return;
    if (left.get(queryClient)?.has(organizationId) === true) return;
    if (membership) lost(organizationId);
    else void askMembership(organizationId);
  };

  const queryClient: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) =>
        onNotFound(error, organizationOfKey(query.queryKey), isMembershipKey(query.queryKey)),
    }),
    mutationCache: new MutationCache({
      // A mutation names its organization in `meta.organizationId` (src/queries/organizations.ts).
      onError: (error, _variables, _context, mutation) => {
        const id = mutation.options.meta?.["organizationId"];
        onNotFound(error, typeof id === "string" ? id : undefined, false);
      },
    }),
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return queryClient;
}
