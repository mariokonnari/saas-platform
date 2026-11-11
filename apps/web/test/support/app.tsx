import { screen, type RenderResult } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { createMemoryRouter } from "react-router";
import { createApiClient, type ApiClient } from "../../src/api/client.js";
import { App } from "../../src/App.js";
import { appRoutes } from "../../src/routes.js";
import { setup } from "./dom.js";
import { createFakeApi, type FakeApi } from "./fake-api.js";

// Renders the real app (the real routes, gate, session and client) on a memory router with the fake API. The tests that need the real
// address bar (the fragment scrub) use startApp instead.

export interface RenderedApp extends RenderResult {
  user: UserEvent;
  api: FakeApi;
  router: ReturnType<typeof createMemoryRouter>;
  client: ApiClient;
}

export function renderApp(path: string, api: FakeApi = createFakeApi()): RenderedApp {
  const client = createApiClient(api.fetch);
  const router = createMemoryRouter(appRoutes(), { initialEntries: [path] });
  const view = setup(<App client={client} router={router} />);
  return { ...view, api, router, client };
}

/** The current path of a memory router, with its query. */
export const pathOf = (router: ReturnType<typeof createMemoryRouter>): string =>
  `${router.state.location.pathname}${router.state.location.search}`;

/** Waits for a page by its heading (every page has exactly one h1). */
export const findPage = (title: string) => screen.findByRole("heading", { level: 1, name: title });
