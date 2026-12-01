import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { RouterProvider, type createBrowserRouter } from "react-router";
import type { ApiClient } from "./api/client.js";
import { PageFocusProvider } from "./navigation/page-focus.js";
import { ToastProvider } from "./notifications/toasts.js";
import { forgetOrganization } from "./organizations/last-used.js";
import { SessionProvider, type LoggedOutFrom } from "./session/session.js";

// The app (auth stop 7a): the session around the router. main.tsx builds both; a test builds them with a fake API and a memory router.
// Stop 8a: the record of the first page shown, so focus moves to the heading after a page change and not on the first load.
// Orgs-and-invites stop 6a: the query cache (TanStack Query, D12), built with the client and the router (src/start.tsx) so a lost
// membership can send the page to the chooser. When the page becomes signed out, for ANY reason, the whole cache is cleared before the
// next render (D12: "the cache cleared on logout"). At Log out and Log out everywhere the remembered organization is removed too (the
// owner's decision N373), so a shared computer keeps no organization id; after a 401 it stays, and it is ignored for any other person.
// Projects stop 4: the toasts' one queue and region (notifications/toasts.tsx), beside the router so a toast outlives the page that added it.

export function App({
  client,
  router,
  queryClient,
}: {
  client: ApiClient;
  router: ReturnType<typeof createBrowserRouter>;
  queryClient: QueryClient;
}) {
  const onSignedOut = useCallback(
    (from?: LoggedOutFrom) => {
      queryClient.clear();
      if (from !== undefined) forgetOrganization();
    },
    [queryClient],
  );
  return (
    <QueryClientProvider client={queryClient}>
      <SessionProvider client={client} onSignedOut={onSignedOut}>
        <PageFocusProvider>
          <ToastProvider>
            <RouterProvider router={router} />
          </ToastProvider>
        </PageFocusProvider>
      </SessionProvider>
    </QueryClientProvider>
  );
}
