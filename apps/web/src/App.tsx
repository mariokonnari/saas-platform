import { RouterProvider, type createBrowserRouter } from "react-router";
import type { ApiClient } from "./api/client.js";
import { SessionProvider } from "./session/session.js";

// The app (auth stop 7a): the session around the router. main.tsx builds both; a test builds them with a fake API and a memory router.

export function App({
  client,
  router,
}: {
  client: ApiClient;
  router: ReturnType<typeof createBrowserRouter>;
}) {
  return (
    <SessionProvider client={client}>
      <RouterProvider router={router} />
    </SessionProvider>
  );
}
