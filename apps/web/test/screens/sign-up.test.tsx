// @vitest-environment jsdom
import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { findPage, pathOf, renderApp } from "../support/app.js";
import { createFakeApi, errorBody, json } from "../support/fake-api.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";

// Sign-up and check-your-email (auth stop 7a). The API answers one 202 for every account, so the page has one result for every case.

async function fill(view: ReturnType<typeof renderApp>, name: string, email: string) {
  if (name !== "") await view.user.type(screen.getByLabelText(/^Name/), name);
  if (email !== "") await view.user.type(screen.getByLabelText(/^Email/), email);
  await view.user.click(screen.getByRole("button", { name: "Create account" }));
}

describe("sign-up", () => {
  it("is accessible (axe, classified pairs, with its control)", async () => {
    renderApp("/sign-up");
    await findPage("Create your account");
    await expectAccessibleScreen();
  });

  it("sends the trimmed name and email and nothing else, then shows check-your-email", async () => {
    const view = renderApp("/sign-up");
    await findPage("Create your account");
    await fill(view, "  Ada Example ", " ada@example.test ");
    await findPage("Check your email");
    expect(view.api.to("POST /api/auth/sign-up").map((r) => r.body)).toEqual([
      { name: "Ada Example", email: "ada@example.test" },
    ]);
    expect(pathOf(view.router)).toBe("/check-email");
  });

  it("the address is not carried to the next page: not in the URL, not in the history state", async () => {
    const view = renderApp("/sign-up");
    await findPage("Create your account");
    await fill(view, "Ada", "ada@example.test");
    await findPage("Check your email");
    expect(JSON.stringify(view.router.state.location)).not.toContain("ada@example.test");
    expect(document.body.textContent).not.toContain("ada@example.test");
  });

  it("check-your-email is accessible, and says the same thing whatever the account", async () => {
    renderApp("/check-email");
    await findPage("Check your email");
    await expectAccessibleScreen();
    expect(document.body.textContent).toContain("The link works for 24 hours.");
  });

  it("empty fields are refused on the page, each field says why, focus goes to the first, nothing is sent", async () => {
    const view = renderApp("/sign-up");
    await findPage("Create your account");
    await fill(view, "", "");
    const name = screen.getByLabelText(/^Name/);
    await waitFor(() => expect(document.activeElement).toBe(name));
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByLabelText(/^Email/).getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("Enter your name.")).toBeTruthy();
    expect(view.api.to("POST /api/auth/sign-up")).toEqual([]);
    await expectAccessibleScreen();
  });

  it("a server refusal is an alert, and focus moves to it", async () => {
    const api = createFakeApi();
    api.override("POST /auth/sign-up", () =>
      json(429, errorBody("rate_limited"), { "retry-after": "3600" }),
    );
    const view = renderApp("/sign-up", api);
    await findPage("Create your account");
    await fill(view, "Ada", "ada@example.test");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Too many attempts. Try again in 60 minutes.");
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expect(pathOf(view.router)).toBe("/sign-up");
  });

  it("control: a signed-in person is sent away from sign-up", async () => {
    const api = createFakeApi();
    api.signedIn = true;
    const view = renderApp("/sign-up", api);
    await findPage("Create an organization");
    expect(pathOf(view.router)).toBe("/organizations/new");
  });
});
