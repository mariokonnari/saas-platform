// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { findPage, pathOf, renderApp } from "../support/app.js";
import { createFakeApi, errorBody, json } from "../support/fake-api.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";

// Log out everywhere on the account page (auth stop 7b). A destructive action (design principles R25): a danger button opens an alert
// dialog, focus starts on Cancel, and only the confirm button sends the request. Then a 204 (or the 401 of a session already gone, note
// N221) and the client treats the person as logged out; anything else keeps the person here and says so.

function signedIn() {
  const api = createFakeApi();
  api.signedIn = true;
  return api;
}

const trigger = () => screen.getByRole("button", { name: "Log out everywhere" });

async function openDialog(view: ReturnType<typeof renderApp>) {
  await view.user.click(trigger());
  return screen.findByRole("alertdialog", { name: "Log out on every device?" });
}

describe("log out everywhere", () => {
  it("the trigger sends NOTHING: it opens an alert dialog whose focus starts on Cancel", async () => {
    const view = renderApp("/account", signedIn());
    await findPage("Your account");
    const dialog = await openDialog(view);
    expect(view.api.to("POST /api/auth/logout-all")).toEqual([]);
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    await waitFor(() => expect(document.activeElement).toBe(cancel));
    expect(dialog.textContent).toContain("Every session of your account ends, this one included.");
  });

  it("the trigger and the confirm button are danger buttons (R5, R25)", async () => {
    const view = renderApp("/account", signedIn());
    await findPage("Your account");
    expect(trigger().className).toContain("bg-danger");
    const dialog = await openDialog(view);
    expect(within(dialog).getByRole("button", { name: "Log out everywhere" }).className).toContain(
      "bg-danger",
    );
  });

  it("is accessible with the dialog open (axe, classified pairs; the control inside the dialog), and the page behind is hidden", async () => {
    const view = renderApp("/account", signedIn());
    await findPage("Your account");
    const dialog = await openDialog(view);
    await expectAccessibleScreen(document.body, dialog);
    expect(document.querySelector("main")?.closest('[aria-hidden="true"]')).not.toBeNull();
  });

  it("Cancel and Escape close it, send nothing, and keep the person logged in", async () => {
    const view = renderApp("/account", signedIn());
    await findPage("Your account");
    const dialog = await openDialog(view);
    await view.user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await openDialog(view);
    await view.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(view.api.to("POST /api/auth/logout-all")).toEqual([]);
    expect(view.api.signedIn).toBe(true);
    expect(pathOf(view.router)).toBe("/account");
  });

  it("Enter on the first focus is Cancel, not the destructive action", async () => {
    const view = renderApp("/account", signedIn());
    await findPage("Your account");
    const dialog = await openDialog(view);
    await waitFor(() =>
      expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" })),
    );
    await view.user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(view.api.to("POST /api/auth/logout-all")).toEqual([]);
  });

  it("confirming sends ONE request with the CSRF token, then the login page says every device is logged out", async () => {
    const api = signedIn();
    const view = renderApp("/account", api);
    await findPage("Your account");
    const token = api.csrfToken;
    const dialog = await openDialog(view);
    await view.user.click(within(dialog).getByRole("button", { name: "Log out everywhere" }));
    await findPage("Log in");
    const calls = api.to("POST /api/auth/logout-all");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers["x-csrf-token"]).toBe(token);
    expect(pathOf(view.router)).toBe("/login");
    expect(screen.getByRole("status").textContent).toBe(
      "You are logged out on every device, this one included.",
    );
    expect(api.signedIn).toBe(false);
  });

  it("a 401 (the session was already gone) is done too: the login page, no error", async () => {
    const api = signedIn();
    api.override("POST /auth/logout-all", () => json(401, errorBody("unauthorized")));
    const view = renderApp("/account", api);
    await findPage("Your account");
    const dialog = await openDialog(view);
    await view.user.click(within(dialog).getByRole("button", { name: "Log out everywhere" }));
    await findPage("Log in");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("control: a 503 is NOT done: the person stays, signed in, with a focused alert", async () => {
    const api = signedIn();
    api.override("POST /auth/logout-all", () =>
      json(503, errorBody("temporarily_unavailable"), { "retry-after": "5" }),
    );
    const view = renderApp("/account", api);
    await findPage("Your account");
    const dialog = await openDialog(view);
    await view.user.click(within(dialog).getByRole("button", { name: "Log out everywhere" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("You are still logged in");
    expect(alert.textContent).toContain("Try again in 5 seconds.");
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expect(pathOf(view.router)).toBe("/account");
  });

  it("confirming twice while the first request runs still sends ONE request", async () => {
    const api = signedIn();
    let release: () => void = () => undefined;
    api.override(
      "POST /auth/logout-all",
      () =>
        new Promise((resolve) => (release = () => resolve(new Response(null, { status: 204 })))),
    );
    const view = renderApp("/account", api);
    await findPage("Your account");
    let dialog = await openDialog(view);
    await view.user.click(within(dialog).getByRole("button", { name: "Log out everywhere" }));
    dialog = await openDialog(view);
    await view.user.click(within(dialog).getByRole("button", { name: "Log out everywhere" }));
    release();
    await findPage("Log in");
    expect(api.to("POST /api/auth/logout-all")).toHaveLength(1);
  });
});
