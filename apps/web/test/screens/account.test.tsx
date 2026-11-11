// @vitest-environment jsdom
import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { findPage, pathOf, renderApp } from "../support/app.js";
import { createFakeApi, errorBody, json } from "../support/fake-api.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";

// The account page and logout (auth stop 7a). Logout sends the CSRF token, a 204 and a 401 are both "done" (note N221), and anything
// else keeps the person signed in and says so.

function signedIn() {
  const api = createFakeApi();
  api.signedIn = true;
  return api;
}

describe("the account page", () => {
  it("is accessible (axe, classified pairs, with its control), and shows the name and email of /auth/me", async () => {
    const api = signedIn();
    renderApp("/account", api);
    await findPage("Your account");
    await expectAccessibleScreen();
    expect(screen.getByText(api.account.name)).toBeTruthy();
    expect(screen.getByText(api.account.email)).toBeTruthy();
  });

  it("logout sends the CSRF token, and a 204 goes to login with a notice", async () => {
    const api = signedIn();
    const view = renderApp("/account", api);
    await findPage("Your account");
    const token = api.csrfToken;
    await view.user.click(screen.getByRole("button", { name: "Log out" }));
    await findPage("Log in");
    expect(api.to("POST /api/auth/logout")[0]?.headers["x-csrf-token"]).toBe(token);
    expect(pathOf(view.router)).toBe("/login");
    expect(screen.getByRole("status").textContent).toContain("You are logged out.");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a 401 on logout is treated as done: no error, the login page (the landing row of note N221)", async () => {
    const api = signedIn();
    api.override("POST /auth/logout", () => json(401, errorBody("unauthorized")));
    const view = renderApp("/account", api);
    await findPage("Your account");
    await view.user.click(screen.getByRole("button", { name: "Log out" }));
    await findPage("Log in");
    expect(pathOf(view.router)).toBe("/login");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("control: a 503 on logout is NOT done: the person stays, signed in, with an alert", async () => {
    const api = signedIn();
    api.override("POST /auth/logout", () =>
      json(503, errorBody("temporarily_unavailable"), { "retry-after": "5" }),
    );
    const view = renderApp("/account", api);
    await findPage("Your account");
    await view.user.click(screen.getByRole("button", { name: "Log out" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("You are still logged in");
    expect(pathOf(view.router)).toBe("/account");
  });

  it("the logout button cannot send two requests", async () => {
    const api = signedIn();
    let release: () => void = () => undefined;
    api.override(
      "POST /auth/logout",
      () =>
        new Promise((resolve) => (release = () => resolve(new Response(null, { status: 204 })))),
    );
    const view = renderApp("/account", api);
    await findPage("Your account");
    const button = screen.getByRole("button", { name: "Log out" });
    await view.user.click(button);
    await waitFor(() => expect(button.getAttribute("aria-busy")).toBe("true"));
    await view.user.click(button);
    await view.user.click(button);
    release();
    await findPage("Log in");
    expect(api.to("POST /api/auth/logout").length).toBe(1);
  });
});
