// @vitest-environment jsdom
import { act, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { startApp } from "../../src/start.js";
import { forgetFragmentToken } from "../../src/verify/fragment-token.js";
import { createFakeApi, randomPassword } from "../support/fake-api.js";

// The whole journey of stop 7a through the real start of the app (start.tsx) and jsdom's real address bar, as the hand check walks it in a
// browser: sign up, open the link, set a password, log in, see the account, log out. Afterwards nothing of the session or the link is
// left in storage, in a cookie the page can read, or in the URL.

let app: { stop(): void } | undefined;
afterEach(() => {
  act(() => app?.stop());
  app = undefined;
  forgetFragmentToken();
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  localStorage.clear();
  sessionStorage.clear();
});

const page = (title: string) => screen.findByRole("heading", { level: 1, name: title });

describe("the journey", () => {
  it("sign up, the link, a password, log in, the account, log out; nothing stored, nothing left in the URL", async () => {
    const api = createFakeApi();
    const user = userEvent.setup();
    const container = document.createElement("div");
    document.body.append(container);

    window.history.replaceState(null, "", "/sign-up");
    await act(async () => {
      app = startApp(container, api.fetch);
    });
    await page("Create your account");
    await user.type(screen.getByLabelText(/^Name/), api.account.name);
    await user.type(screen.getByLabelText(/^Email/), api.account.email);
    await user.click(screen.getByRole("button", { name: "Create account" }));
    await page("Check your email");

    // The person opens the link from the email: a new page load.
    act(() => app?.stop());
    container.replaceChildren();
    window.history.pushState(null, "", `/verify#token=${api.account.verifyToken}`);
    await act(async () => {
      app = startApp(container, api.fetch);
    });
    await page("Choose your password");
    const password = randomPassword();
    await user.type(screen.getByLabelText(/New password/), password);
    await user.click(screen.getByRole("button", { name: "Set password" }));
    await page("Log in");

    await user.type(screen.getByLabelText(/^Email/), api.account.email);
    await user.type(screen.getByLabelText(/^Password/), password);
    await user.click(screen.getByRole("button", { name: "Log in" }));
    await page("Your account");
    expect(window.location.pathname).toBe("/account");
    expect(screen.getByText(api.account.email)).toBeTruthy();
    const csrf = api.csrfToken;

    await user.click(screen.getByRole("button", { name: "Log out" }));
    await page("Log in");
    expect(screen.getByRole("status").textContent).toBe("You are logged out.");
    expect(api.signedIn).toBe(false);

    expect(localStorage.length + sessionStorage.length).toBe(0);
    for (const secret of [api.account.verifyToken, csrf, password]) {
      expect(document.cookie).not.toContain(secret);
      expect(window.location.href).not.toContain(secret);
      expect(String(JSON.stringify(window.history.state))).not.toContain(secret);
      expect(document.body.innerHTML).not.toContain(secret);
    }
  });
});
