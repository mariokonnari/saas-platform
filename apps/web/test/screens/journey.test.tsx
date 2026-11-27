// @vitest-environment jsdom
import { act, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LAST_ORGANIZATION_KEY } from "../../src/organizations/last-used.js";
import { startApp } from "../../src/start.js";
import { forgetFragmentToken } from "../../src/verify/fragment-token.js";
import { createFakeApi, randomPassword } from "../support/fake-api.js";
import { FORM_FLOW_TIMEOUT_MS } from "../support/timeouts.js";

// The whole journey of stop 7a through the real start of the app (start.tsx) and jsdom's real address bar, as the hand check walks it in a
// browser: sign up, open the link, set a password, log in, see the account, log out. Afterwards nothing of the session or the link is
// left in storage, in a cookie the page can read, or in the URL.
//
// Orgs-and-invites stop 6a: after login the landing of ADR 0011 (no organization: Create an organization). Journey 1 creates one, sees the
// shell, finds the ONE allowed storage key written (the last-used organization, after the server confirmed the membership), and logs out
// from the person menu: the key is removed, so storage is empty again (the owner's decision N373).

let app: { stop(): void } | undefined;
afterEach(() => {
  act(() => app?.stop());
  app = undefined;
  forgetFragmentToken();
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

const page = (title: string) => screen.findByRole("heading", { level: 1, name: title });

describe("the journey", () => {
  it(
    "sign up, the link, a password, log in, the account, log out; nothing stored, nothing left in the URL",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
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
      await page("Create an organization");
      expect(window.location.pathname).toBe("/organizations/new");
      const csrf = api.csrfToken;

      await user.type(screen.getByLabelText(/^Organization name/), "Ada's team");
      await user.click(screen.getByRole("button", { name: "Create organization" }));
      await page("Ada's team");
      const created = api.organizations[0]!;
      expect(window.location.pathname).toBe(`/organizations/${created.id}`);
      expect(screen.getByRole("banner")).toBeTruthy();
      expect(JSON.parse(localStorage.getItem(LAST_ORGANIZATION_KEY) ?? "null")).toEqual({
        userId: api.account.id,
        organizationId: created.id,
      });
      expect(localStorage.length + sessionStorage.length).toBe(1);

      await user.click(screen.getByRole("button", { name: api.account.name }));
      await user.click(await screen.findByRole("menuitem", { name: "Log out" }));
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
    },
  );

  it(
    "stop 7b: forgot, the reset link, log in, change password, log out everywhere; nothing in the console, storage or URL",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const calls: unknown[][] = [];
      for (const method of ["log", "info", "warn", "error", "debug", "trace"] as const) {
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void calls.push(args));
      }
      const api = createFakeApi();
      const user = userEvent.setup();
      const container = document.createElement("div");
      document.body.append(container);

      window.history.replaceState(null, "", "/login");
      await act(async () => {
        app = startApp(container, api.fetch);
      });
      await page("Log in");
      await user.click(screen.getByRole("link", { name: "Forgot your password?" }));
      await page("Reset your password");
      await user.type(screen.getByLabelText(/^Email/), api.account.email);
      await user.click(screen.getByRole("button", { name: "Send reset link" }));
      await screen.findByRole("status");

      // The person opens the reset link from the email: a new page load.
      act(() => app?.stop());
      container.replaceChildren();
      window.history.pushState(null, "", `/reset#token=${api.account.resetToken}`);
      await act(async () => {
        app = startApp(container, api.fetch);
      });
      await page("Choose a new password");
      expect(window.location.href).not.toContain(api.account.resetToken);
      const first = randomPassword();
      await user.type(screen.getByLabelText(/New password/), first);
      await user.click(screen.getByRole("button", { name: "Set new password" }));
      await page("Log in");

      await user.type(screen.getByLabelText(/^Email/), api.account.email);
      await user.type(screen.getByLabelText(/^Password/), first);
      await user.click(screen.getByRole("button", { name: "Log in" }));
      await page("Create an organization");
      await user.click(screen.getByRole("link", { name: "Your account" }));
      await page("Your account");
      const loginCsrf = api.csrfToken;

      const second = randomPassword();
      const card = screen.getByRole("group", { name: "Password" });
      await user.type(within(card).getByLabelText(/^Current password/), first);
      await user.type(within(card).getByLabelText(/^New password/), second);
      await user.click(within(card).getByRole("button", { name: "Change password" }));
      await within(card).findByRole("status");
      const rotatedCsrf = api.csrfToken;
      expect(rotatedCsrf).not.toBe(loginCsrf);

      await user.click(screen.getByRole("button", { name: "Log out everywhere" }));
      const dialog = await screen.findByRole("alertdialog");
      await user.click(within(dialog).getByRole("button", { name: "Log out everywhere" }));
      await page("Log in");
      expect(api.to("POST /api/auth/logout-all")[0]?.headers["x-csrf-token"]).toBe(rotatedCsrf);
      expect(api.signedIn).toBe(false);

      const written = JSON.stringify(calls.map((args) => args.map(String)));
      expect(localStorage.length + sessionStorage.length).toBe(0);
      for (const secret of [api.account.resetToken, loginCsrf, rotatedCsrf, first, second]) {
        expect(written).not.toContain(secret);
        expect(document.cookie).not.toContain(secret);
        expect(window.location.href).not.toContain(secret);
        expect(String(JSON.stringify(window.history.state))).not.toContain(secret);
        expect(document.body.innerHTML).not.toContain(secret);
      }
    },
  );
});
