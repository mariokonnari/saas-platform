// @vitest-environment jsdom
import { PASSWORD_RESET_TTL_SECONDS } from "@saas/shared";
import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { FORGOT_RESULT } from "../../src/screens/forgot-password.js";
import { findPage, pathOf, renderApp } from "../support/app.js";
import { createFakeApi, errorBody, json } from "../support/fake-api.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";

// Forgot password (auth stop 7b). One field; the API answers the same 202 for a verified, an unverified and an unknown address, so the page
// shows ONE result, worded to be true in each case, and focus moves to it. 429 and 503 come from the one error mapping.

async function ask(view: ReturnType<typeof renderApp>, email: string) {
  const field = screen.getByLabelText(/^Email/);
  await view.user.clear(field);
  if (email !== "") await view.user.type(field, email);
  await view.user.click(screen.getByRole("button", { name: "Send reset link" }));
}

describe("forgot password", () => {
  it("is accessible (axe, classified pairs, with its control), and links back to login", async () => {
    renderApp("/forgot-password");
    await findPage("Reset your password");
    await expectAccessibleScreen();
    expect(screen.getByRole("link", { name: "Back to log in" }).getAttribute("href")).toBe(
      "/login",
    );
  });

  it("the login page links to it, and it is shown to a signed-in person too (not gated)", async () => {
    renderApp("/login");
    await findPage("Log in");
    expect(screen.getByRole("link", { name: "Forgot your password?" }).getAttribute("href")).toBe(
      "/forgot-password",
    );
    const api = createFakeApi();
    api.signedIn = true;
    const view = renderApp("/forgot-password", api);
    await findPage("Reset your password");
    expect(pathOf(view.router)).toBe("/forgot-password");
  });

  it("sends the trimmed address and nothing else; the one result is shown, focused, and accessible", async () => {
    const view = renderApp("/forgot-password");
    await findPage("Reset your password");
    await ask(view, "  ada@example.test  ");
    const result = await screen.findByRole("status");
    expect(result.textContent).toContain(FORGOT_RESULT);
    await waitFor(() => expect(document.activeElement).toBe(result));
    expect(view.api.to("POST /api/auth/forgot-password").map((r) => r.body)).toEqual([
      { email: "ada@example.test" },
    ]);
    await expectAccessibleScreen();
  });

  it("the result is the same sentence for any address, and states the reset link's lifetime from packages/shared", async () => {
    const view = renderApp("/forgot-password");
    await findPage("Reset your password");
    await ask(view, "known@example.test");
    const first = (await screen.findByRole("status")).textContent;
    await ask(view, "nobody-here@example.test");
    await waitFor(() => expect(view.api.to("POST /api/auth/forgot-password").length).toBe(2));
    const second = (await screen.findByRole("status")).textContent;
    expect(second).toBe(first);
    expect(FORGOT_RESULT).toContain(`works for ${PASSWORD_RESET_TTL_SECONDS / 3600} hour`);
    // True in all three cases of the flow table: a reset link, a confirmation link, or nothing.
    expect(FORGOT_RESULT).toMatch(/^If an account uses this address/);
    expect(FORGOT_RESULT).toContain("confirmation link instead");
  });

  it("an empty field and an address without @ are refused on the page, focused, and nothing is sent", async () => {
    const view = renderApp("/forgot-password");
    await findPage("Reset your password");
    await ask(view, "");
    const field = screen.getByLabelText(/^Email/);
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("Enter your email address.")).toBeTruthy();
    await ask(view, "not-an-address");
    expect(await screen.findByText(/Enter an email address, such as/)).toBeTruthy();
    expect(view.api.to("POST /api/auth/forgot-password")).toEqual([]);
  });

  it("a 429 says when to try again (Retry-After), as one focused alert, and shows no result", async () => {
    const api = createFakeApi();
    api.override("POST /auth/forgot-password", () =>
      json(429, errorBody("rate_limited"), { "retry-after": "1800" }),
    );
    const view = renderApp("/forgot-password", api);
    await findPage("Reset your password");
    await ask(view, "ada@example.test");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Too many attempts. Try again in 30 minutes.");
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expect(screen.queryByRole("status")).toBeNull();
    await expectAccessibleScreen();
  });

  it("a 503 says the service is busy, with its wait", async () => {
    const api = createFakeApi();
    api.override("POST /auth/forgot-password", () =>
      json(503, errorBody("temporarily_unavailable"), { "retry-after": "30" }),
    );
    const view = renderApp("/forgot-password", api);
    await findPage("Reset your password");
    await ask(view, "ada@example.test");
    expect((await screen.findByRole("alert")).textContent).toContain(
      "The service is busy right now. Try again in 30 seconds.",
    );
  });
});
