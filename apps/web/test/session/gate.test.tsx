// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { findPage, pathOf, renderApp } from "../support/app.js";
import { createFakeApi, errorBody, json } from "../support/fake-api.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";

// The session context and the route gate (auth stop 7a). The session comes from GET /auth/me only; the gate is display, the API is the
// guard. Each redirect has its control (the other session state does not redirect).

const signedIn = () => {
  const api = createFakeApi();
  api.signedIn = true;
  return api;
};

describe("signed out", () => {
  it("the account page sends a signed-out person to /login, with the page as returnTo (orgs-and-invites stop 6a: it is no longer the default)", async () => {
    const view = renderApp("/account");
    await findPage("Log in");
    expect(pathOf(view.router)).toBe(`/login?returnTo=${encodeURIComponent("/account")}`);
  });

  it("any other gated page goes to /login with the page as returnTo", async () => {
    const view = renderApp("/account?tab=profile");
    await findPage("Log in");
    expect(pathOf(view.router)).toBe(
      `/login?returnTo=${encodeURIComponent("/account?tab=profile")}`,
    );
  });

  it("/ (the landing, the default page after login) sends a signed-out person to /login with no returnTo", async () => {
    const view = renderApp("/");
    await findPage("Log in");
    expect(pathOf(view.router)).toBe("/login");
  });

  it("control: /login and /sign-up are shown to a signed-out person", async () => {
    renderApp("/sign-up");
    await findPage("Create your account");
  });
});

describe("signed in", () => {
  it("/login sends a signed-in person away, to the landing (no organization: Create an organization)", async () => {
    const view = renderApp("/login", signedIn());
    await findPage("Create an organization");
    expect(pathOf(view.router)).toBe("/organizations/new");
  });

  it("/login with a safe returnTo sends a signed-in person there; with an unsafe one, to the landing", async () => {
    const safe = renderApp(`/login?returnTo=${encodeURIComponent("/account?tab=x")}`, signedIn());
    await findPage("Your account");
    expect(pathOf(safe.router)).toBe("/account?tab=x");
    safe.unmount();
    const unsafe = renderApp(`/login?returnTo=${encodeURIComponent("//evil.example")}`, signedIn());
    await findPage("Create an organization");
    expect(pathOf(unsafe.router)).toBe("/organizations/new");
  });

  it("control: the account page is shown to a signed-in person", async () => {
    const view = renderApp("/account", signedIn());
    await findPage("Your account");
    expect(pathOf(view.router)).toBe("/account");
  });
});

describe("the session's source and its states", () => {
  it("is read from GET /auth/me once when the app starts (twice under StrictMode is not used here)", async () => {
    const view = renderApp("/account", signedIn());
    await findPage("Your account");
    expect(view.api.to("GET /api/auth/me").length).toBe(1);
  });

  it("while /auth/me has not answered, a gated page shows Loading and nothing else", async () => {
    const api = signedIn();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    api.override("GET /auth/me", async () => {
      await gate;
      return json(200, {
        user: {
          id: api.account.id,
          name: api.account.name,
          email: api.account.email,
          emailVerifiedAt: null,
        },
        csrfToken: api.csrfToken,
        demo: null,
      });
    });
    renderApp("/account", api);
    expect((await screen.findByRole("status")).textContent).toBe("Loading…");
    expect(screen.queryByText(api.account.email)).toBeNull();
    release();
    await findPage("Your account");
  });

  it("when /auth/me fails (not a 401), the page says so and Try again asks again", async () => {
    const api = createFakeApi();
    let calls = 0;
    api.override("GET /auth/me", () => {
      calls += 1;
      return calls === 1
        ? json(503, errorBody("temporarily_unavailable"), { "retry-after": "5" })
        : json(401, errorBody("unauthorized"));
    });
    const view = renderApp("/account", api);
    await findPage("Cannot check your session");
    await expectAccessibleScreen();
    await view.user.click(screen.getByRole("button", { name: "Try again" }));
    await findPage("Log in");
    expect(calls).toBe(2);
  });

  it("a 401 on a session request signs the page out", async () => {
    const api = signedIn();
    api.override("POST /auth/logout", () => json(401, errorBody("unauthorized")));
    const view = renderApp("/account", api);
    await findPage("Your account");
    await view.user.click(screen.getByRole("button", { name: "Log out" }));
    await findPage("Log in");
    // Going back to the account page now redirects again: the context says signed out.
    await view.router.navigate("/account");
    await findPage("Log in");
  });

  it("an unknown path is the not-found page, accessibly", async () => {
    renderApp("/no-such-page");
    await findPage("Page not found");
    await expectAccessibleScreen();
  });
});
