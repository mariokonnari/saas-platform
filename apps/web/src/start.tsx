import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter } from "react-router";
import { createApiClient } from "./api/client.js";
import { App } from "./App.js";
import { appRoutes } from "./routes.js";
import { captureFragmentToken, watchFragmentToken } from "./verify/fragment-token.js";

// How the app starts (auth stop 7a). main.tsx calls this; a test calls it too, with a fake API, so the ORDER below is the one tested.
//
// FIRST, before the router exists and before anything renders: take an email link's token out of the URL (ADR 0013 D1 rule 1). The
// router then starts from `/verify` with no fragment, so no render, no router state and no later history entry ever holds the token.

export function startApp(container: Element, fetchImpl?: typeof fetch): { stop(): void } {
  captureFragmentToken();
  const stopWatching = watchFragmentToken();

  const client = createApiClient(fetchImpl);
  const router = createBrowserRouter(appRoutes());
  const root = createRoot(container);
  root.render(
    <StrictMode>
      <App client={client} router={router} />
    </StrictMode>,
  );
  return {
    stop() {
      root.unmount();
      router.dispose();
      stopWatching();
    },
  };
}
