import { RouterProvider, type createBrowserRouter } from "react-router";
import type { ApiClient } from "./api/client.js";
import { PageFocusProvider } from "./navigation/page-focus.js";
import { SessionProvider } from "./session/session.js";

// The app (auth stop 7a): the session around the router. main.tsx builds both; a test builds them with a fake API and a memory router.
// Stop 8a: the record of the first page shown, so focus moves to the heading after a page change and not on the first load.

export function App({
  client,
  router,
}: {
  client: ApiClient;
  router: ReturnType<typeof createBrowserRouter>;
}) {
  return (
    <SessionProvider client={client}>
      <PageFocusProvider>
        <RouterProvider router={router} />
      </PageFocusProvider>
    </SessionProvider>
  );
}
