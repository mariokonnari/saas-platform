// @vitest-environment jsdom
import { PASSWORD_MIN_CODE_POINTS } from "@saas/shared";
import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PASSWORD_MESSAGES } from "../../src/api/errors.js";
import { findPage, pathOf, renderApp } from "../support/app.js";
import { createFakeApi, errorBody, json, randomPassword } from "../support/fake-api.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";

// Change password on the account page (auth stop 7b; the stop 5b amendment). The claims: success REPLACES the client's CSRF token with the
// one of the answer (the session was rotated), so the next write works, where the old token would be refused; a wrong current password
// (400 invalid_current_password) is one message on the field and the person stays logged in; the page says what happened to other devices.

function signedIn() {
  const api = createFakeApi();
  api.signedIn = true;
  api.account.password = randomPassword();
  return api;
}

const card = () => screen.getByRole("group", { name: "Password" });

async function change(view: ReturnType<typeof renderApp>, current: string, next: string) {
  const currentField = within(card()).getByLabelText(/^Current password/);
  const nextField = within(card()).getByLabelText(/^New password/);
  await view.user.clear(currentField);
  if (current !== "") await view.user.type(currentField, current);
  await view.user.clear(nextField);
  if (next !== "") await view.user.type(nextField, next);
  await view.user.click(within(card()).getByRole("button", { name: "Change password" }));
}

describe("change password", () => {
  it("is accessible on the account page; the fields are a current and a new password", async () => {
    renderApp("/account", signedIn());
    await findPage("Your account");
    await expectAccessibleScreen();
    const current = within(card()).getByLabelText(/^Current password/);
    const next = within(card()).getByLabelText(/^New password/);
    expect([current.getAttribute("autocomplete"), next.getAttribute("autocomplete")]).toEqual([
      "current-password",
      "new-password",
    ]);
  });

  it("success: the CSRF token of the answer replaces the old one, and the next write (log out) carries it and succeeds", async () => {
    const api = signedIn();
    const view = renderApp("/account", api);
    await findPage("Your account");
    const before = api.csrfToken;
    await change(view, api.account.password ?? "", randomPassword());
    const result = await within(card()).findByRole("status");
    const after = api.csrfToken;
    expect(after).not.toBe(before);
    expect(api.to("POST /api/auth/change-password")[0]?.headers["x-csrf-token"]).toBe(before);

    await view.user.click(screen.getByRole("button", { name: "Log out" }));
    await findPage("Log in");
    const [logout] = api.to("POST /api/auth/logout");
    expect(logout?.headers["x-csrf-token"]).toBe(after);
    expect(api.signedIn).toBe(false);
    expect(result).toBeTruthy();
  });

  it("control: after the change, the same write with the OLD token is refused (403), so the test above can fail", async () => {
    const api = signedIn();
    const view = renderApp("/account", api);
    await findPage("Your account");
    const before = api.csrfToken;
    await change(view, api.account.password ?? "", randomPassword());
    await within(card()).findByRole("status");
    // The old token belongs to a session that no longer exists: the fake refuses it, as the real API does.
    const response = await api.fetch("/api/auth/logout", {
      method: "POST",
      headers: { "x-csrf-token": before },
    });
    expect(response.status).toBe(403);
    expect(api.signedIn).toBe(true);
    expect(pathOf(view.router)).toBe("/account");
  });

  it("success says what happened to other devices, is focused, and clears both fields", async () => {
    const api = signedIn();
    const view = renderApp("/account", api);
    await findPage("Your account");
    await change(view, api.account.password ?? "", randomPassword());
    const result = await within(card()).findByRole("status");
    expect(result.textContent).toContain(
      "Every other device that was logged in to your account is logged out",
    );
    expect(result.textContent).toContain("this one stays logged in");
    await waitFor(() => expect(document.activeElement).toBe(result));
    expect((within(card()).getByLabelText(/^Current password/) as HTMLInputElement).value).toBe("");
    expect((within(card()).getByLabelText(/^New password/) as HTMLInputElement).value).toBe("");
    await expectAccessibleScreen();
  });

  it("a wrong current password: one message on the field, focused, and the person STAYS logged in", async () => {
    const api = signedIn();
    const view = renderApp("/account", api);
    await findPage("Your account");
    const token = api.csrfToken;
    await change(view, randomPassword(), randomPassword());
    const current = within(card()).getByLabelText(/^Current password/);
    await waitFor(() => expect(current.getAttribute("aria-invalid")).toBe("true"));
    await waitFor(() => expect(document.activeElement).toBe(current));
    expect(
      screen.getAllByText("This is not your current password. Check it and try again."),
    ).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(pathOf(view.router)).toBe("/account");
    expect(api.signedIn).toBe(true);
    await expectAccessibleScreen();
    // Still logged in, with the same token: a write still works.
    await view.user.click(screen.getByRole("button", { name: "Log out" }));
    await findPage("Log in");
    expect(api.to("POST /api/auth/logout")[0]?.headers["x-csrf-token"]).toBe(token);
  });

  it("control: a 401 on change password (the session was ended elsewhere) DOES sign the page out", async () => {
    const api = signedIn();
    api.override("POST /auth/change-password", () => json(401, errorBody("unauthorized")));
    const view = renderApp("/account", api);
    await findPage("Your account");
    await change(view, api.account.password ?? "", randomPassword());
    await findPage("Log in");
    // A 401 is not a Log out: the page the person was on is kept as returnTo (orgs-and-invites stop 6a, session/gate.tsx).
    expect(pathOf(view.router)).toBe(`/login?returnTo=${encodeURIComponent("/account")}`);
  });

  it("the page checks only the empty current field and the bounds of the new one; nothing is sent", async () => {
    const view = renderApp("/account", signedIn());
    await findPage("Your account");
    await change(view, "", "x".repeat(PASSWORD_MIN_CODE_POINTS - 1));
    const current = within(card()).getByLabelText(/^Current password/);
    await waitFor(() => expect(document.activeElement).toBe(current));
    expect(screen.getByText("Enter your current password.")).toBeTruthy();
    expect(screen.getByText(PASSWORD_MESSAGES.password_too_short)).toBeTruthy();
    expect(view.api.to("POST /api/auth/change-password")).toEqual([]);
  });

  it("the server's code for the new password is shown on the new field", async () => {
    const api = signedIn();
    api.override("POST /auth/change-password", () => json(400, errorBody("password_rejected")));
    const view = renderApp("/account", api);
    await findPage("Your account");
    await change(view, api.account.password ?? "", randomPassword());
    const next = within(card()).getByLabelText(/^New password/);
    await waitFor(() => expect(next.getAttribute("aria-invalid")).toBe("true"));
    expect(screen.getByText(PASSWORD_MESSAGES.password_rejected)).toBeTruthy();
    expect(api.signedIn).toBe(true);
  });

  it("a 429 (5 attempts an hour) says when to try again, as one focused alert", async () => {
    const api = signedIn();
    api.override("POST /auth/change-password", () =>
      json(429, errorBody("rate_limited"), { "retry-after": "3600" }),
    );
    const view = renderApp("/account", api);
    await findPage("Your account");
    await change(view, api.account.password ?? "", randomPassword());
    const alert = await within(card()).findByRole("alert");
    expect(alert.textContent).toContain("Too many attempts. Try again in 60 minutes.");
    await waitFor(() => expect(document.activeElement).toBe(alert));
  });
});
