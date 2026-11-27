import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { QueryClient } from "@tanstack/react-query";
import { createBrowserRouter, type createMemoryRouter } from "react-router";
import { createApiClient, type ApiClient } from "./api/client.js";
import { App } from "./App.js";
import { forgetOrganizationIf } from "./organizations/last-used.js";
import { createAppQueryClient } from "./queries/query-client.js";
import { MEMBERSHIP_LOST_NOTICE, PATHS } from "./navigation/paths.js";
import { appRoutes } from "./routes.js";
import { captureFragmentToken, watchFragmentToken } from "./verify/fragment-token.js";

// How the app starts (auth stop 7a). main.tsx calls this; a test calls it too, with a fake API, so the ORDER below is the one tested.
//
// FIRST, before the router exists and before anything renders: take an email link's token out of the URL (ADR 0013 D1 rule 1). The
// router then starts from `/verify` with no fragment, so no render, no router state and no later history entry ever holds the token.

/**
 * The query client of one app, wired to its router (orgs-and-invites stop 6a): when the query layer finds a membership gone (the 404 rule of
 * src/queries/query-client.ts, which has already cleared the cache), the remembered organization is forgotten if it was that one, and the
 * page goes to the chooser with a notice. Shared with the tests, so they run the same wiring.
 */
export function queryClientFor(
  client: ApiClient,
  router: ReturnType<typeof createBrowserRouter> | ReturnType<typeof createMemoryRouter>,
): QueryClient {
  return createAppQueryClient({
    client,
    onMembershipLost: (organizationId) => {
      forgetOrganizationIf(organizationId);
      void router.navigate(PATHS.organizations, {
        replace: true,
        state: { notice: MEMBERSHIP_LOST_NOTICE },
      });
    },
  });
}

export function startApp(container: Element, fetchImpl?: typeof fetch): { stop(): void } {
  captureFragmentToken();
  const stopWatching = watchFragmentToken();

  const client = createApiClient(fetchImpl);
  const router = createBrowserRouter(appRoutes());
  const queryClient = queryClientFor(client, router);
  const root = createRoot(container);
  root.render(
    <StrictMode>
      <App client={client} router={router} queryClient={queryClient} />
    </StrictMode>,
  );
  return {
    stop() {
      root.unmount();
      queryClient.clear();
      router.dispose();
      stopWatching();
    },
  };
}
