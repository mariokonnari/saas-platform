// @vitest-environment jsdom
import { act, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { startApp } from "../../src/start.js";
import { findPage, renderApp } from "../support/app.js";
import { createFakeApi, randomPassword } from "../support/fake-api.js";

// Focus after a client-side page change (auth stop 8a; navigation/page-focus.tsx): the new page's heading takes focus, the first page of
// a document load does not. The same rule is proven in a real browser by apps/web/e2e/focus.spec.ts; jsdom shows the attribute and the
// element, the browser shows the keyboard and the focus ring.
// The login page's "Create an account" link appears only once GET /auth/options says sign-up is open (going-public stop 2, hidden by
// default), so every lookup of it waits (findByRole) instead of reading the first render.

const heading = (name: string) => screen.getByRole("heading", { level: 1, name });

describe("focus after a page change", () => {
  it("the first page of a load does not take focus, and its heading is focusable by script only", async () => {
    renderApp("/login");
    await findPage("Log in");
    expect(document.activeElement).toBe(document.body);
    expect(heading("Log in").getAttribute("tabindex")).toBe("-1");
  });

  it("a redirect before the first page is still a first load: '/' goes to /login and focus stays on the body", async () => {
    renderApp("/");
    await findPage("Log in");
    expect(document.activeElement).toBe(document.body);
  });

  it("following a link moves focus to the new page's heading", async () => {
    const view = renderApp("/login");
    await findPage("Log in");
    await view.user.click(await screen.findByRole("link", { name: "Create an account" }));
    await findPage("Create your account");
    await waitFor(() => expect(document.activeElement).toBe(heading("Create your account")));
  });

  it("a page change made by a submit (login, then the landing: Create an organization) moves focus to the new heading", async () => {
    const api = createFakeApi();
    api.account.password = randomPassword();
    const view = renderApp("/login", api);
    await findPage("Log in");
    await view.user.type(screen.getByLabelText(/^Email/), api.account.email);
    await view.user.type(screen.getByLabelText(/^Password/), api.account.password);
    await view.user.click(screen.getByRole("button", { name: "Log in" }));
    await findPage("Create an organization");
    await waitFor(() => expect(document.activeElement).toBe(heading("Create an organization")));
  });

  it("going back to the first page after a change moves focus too", async () => {
    const view = renderApp("/login");
    await findPage("Log in");
    await view.user.click(await screen.findByRole("link", { name: "Create an account" }));
    await findPage("Create your account");
    await act(async () => {
      await view.router.navigate(-1);
    });
    await findPage("Log in");
    await waitFor(() => expect(document.activeElement).toBe(heading("Log in")));
  });
});

describe("a change of the query string alone is not a page change (projects stop 5)", () => {
  it("a new history entry on the SAME path keeps focus where it is; CONTROL: a new path from there moves focus to the heading", async () => {
    const view = renderApp("/login");
    await findPage("Log in");
    await view.user.click(await screen.findByRole("link", { name: "Create an account" }));
    await findPage("Create your account");
    await waitFor(() => expect(document.activeElement).toBe(heading("Create your account")));
    const field = screen.getByLabelText(/^Email/);
    field.focus();
    await act(async () => {
      await view.router.navigate("/sign-up?from=somewhere");
    });
    expect(view.router.state.location.search).toBe("?from=somewhere");
    // Give the effect every chance to run.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(field);
    await act(async () => {
      await view.router.navigate("/login");
    });
    await findPage("Log in");
    await waitFor(() => expect(document.activeElement).toBe(heading("Log in")));
  });
});

describe("focus after a page change, through the real start (StrictMode runs each effect twice on mount)", () => {
  let app: { stop(): void } | undefined;
  let container: HTMLElement | undefined;

  afterEach(() => {
    act(() => app?.stop());
    app = undefined;
    container?.remove();
    window.history.replaceState(null, "", "/");
  });

  it("the first page does not take focus under StrictMode, and a link still moves it", async () => {
    const api = createFakeApi();
    container = document.createElement("div");
    document.body.append(container);
    window.history.replaceState(null, "", "/login");
    await act(async () => {
      app = startApp(container!, api.fetch);
    });
    await findPage("Log in");
    expect(document.activeElement).toBe(document.body);
    await userEvent.setup().click(await screen.findByRole("link", { name: "Create an account" }));
    await findPage("Create your account");
    await waitFor(() => expect(document.activeElement).toBe(heading("Create your account")));
  });
});
