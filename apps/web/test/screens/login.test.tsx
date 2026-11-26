// @vitest-environment jsdom
import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { findPage, pathOf, renderApp } from "../support/app.js";
import { createFakeApi, errorBody, json, randomPassword } from "../support/fake-api.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";

// The login page (auth stop 7a): one error for every failed login, the returnTo rule at the place it is used, and the pending state.

function withAccount() {
  const api = createFakeApi();
  api.account.password = randomPassword();
  return api;
}

async function logIn(view: ReturnType<typeof renderApp>, email: string, password: string) {
  if (email !== "") await view.user.type(screen.getByLabelText(/^Email/), email);
  if (password !== "") await view.user.type(screen.getByLabelText(/^Password/), password);
  await view.user.click(screen.getByRole("button", { name: "Log in" }));
}

describe("login", () => {
  it("is accessible (axe, classified pairs, with its control)", async () => {
    renderApp("/login");
    await findPage("Log in");
    await expectAccessibleScreen();
  });

  it("a right password logs in and goes to the landing of ADR 0011 (no organization yet: Create an organization); the account page then shows the name and email from /auth/me", async () => {
    const api = withAccount();
    const view = renderApp("/login", api);
    await findPage("Log in");
    await logIn(view, api.account.email, api.account.password ?? "");
    await findPage("Create an organization");
    expect(pathOf(view.router)).toBe("/organizations/new");
    await view.user.click(screen.getByRole("link", { name: "Your account" }));
    await findPage("Your account");
    expect(screen.getByText(api.account.name)).toBeTruthy();
    expect(screen.getByText(api.account.email)).toBeTruthy();
  });

  it("a wrong password is one alert, focused, and the person stays on the page", async () => {
    const api = withAccount();
    const view = renderApp("/login", api);
    await findPage("Log in");
    await logIn(view, api.account.email, randomPassword());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The email or password is not correct.");
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expect(pathOf(view.router)).toBe("/login");
    await expectAccessibleScreen();
  });

  it("empty fields are refused on the page and nothing is sent", async () => {
    const view = renderApp("/login");
    await findPage("Log in");
    await logIn(view, "", "");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText(/^Email/)));
    expect(screen.getByLabelText(/^Password/).getAttribute("aria-invalid")).toBe("true");
    expect(view.api.to("POST /api/auth/login")).toEqual([]);
  });

  it("a same-site returnTo is followed after login", async () => {
    const api = withAccount();
    const view = renderApp(`/login?returnTo=${encodeURIComponent("/account?tab=profile")}`, api);
    await findPage("Log in");
    await logIn(view, api.account.email, api.account.password ?? "");
    await findPage("Your account");
    expect(pathOf(view.router)).toBe("/account?tab=profile");
  });

  it.each([
    ["an absolute URL", "https://evil.example/account"],
    ["a protocol-relative URL", "//evil.example"],
    ["a backslash", "/\\evil.example"],
    ["an encoded //", "/%2F%2Fevil.example"],
    ["javascript:", "javascript:alert(1)"],
  ])("returnTo with %s is NOT followed: the landing instead", async (_case, target) => {
    const api = withAccount();
    const view = renderApp(`/login?returnTo=${encodeURIComponent(target)}`, api);
    await findPage("Log in");
    await logIn(view, api.account.email, api.account.password ?? "");
    await findPage("Create an organization");
    expect(pathOf(view.router)).toBe("/organizations/new");
  });

  it("503 and 429 each show their retry sentence", async () => {
    const api = withAccount();
    api.override("POST /auth/login", () =>
      json(503, errorBody("temporarily_unavailable"), { "retry-after": "5" }),
    );
    const view = renderApp("/login", api);
    await findPage("Log in");
    await logIn(view, api.account.email, randomPassword());
    expect((await screen.findByRole("alert")).textContent).toContain(
      "The service is busy right now. Try again in 5 seconds.",
    );

    api.override("POST /auth/login", () =>
      json(429, errorBody("rate_limited"), { "retry-after": "900" }),
    );
    await view.user.click(screen.getByRole("button", { name: "Log in" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(
        "Too many attempts. Try again in 15 minutes.",
      ),
    );
  });
});
