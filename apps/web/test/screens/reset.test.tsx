// @vitest-environment jsdom
import { PASSWORD_MAX_CODE_POINTS, PASSWORD_MIN_CODE_POINTS } from "@saas/shared";
import { screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PASSWORD_MESSAGES } from "../../src/api/errors.js";
import { captureFragmentToken, forgetFragmentToken } from "../../src/verify/fragment-token.js";
import { findPage, pathOf, renderApp } from "../support/app.js";
import {
  createFakeApi,
  errorBody,
  json,
  randomPassword,
  type FakeApi,
} from "../support/fake-api.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";

// The reset page (auth stop 7b): the new password with the bounds of packages/shared and the server's codes as the answer that counts; the
// one invalid-token message with the way to a new email; success goes to login with no session. The scrub of the fragment itself is tested
// through the real start in test/verify/fragment-token.test.tsx; here the token is captured the same way, then the page runs on a memory
// router.

afterEach(() => {
  forgetFragmentToken();
  window.history.replaceState(null, "", "/");
});

function openLink(api: FakeApi = createFakeApi()) {
  window.history.replaceState(null, "", `/reset#token=${api.account.resetToken}`);
  captureFragmentToken();
  return renderApp("/reset", api);
}

async function setPassword(view: ReturnType<typeof renderApp>, password: string) {
  const field = screen.getByLabelText(/New password/);
  await view.user.clear(field);
  if (password !== "") await view.user.type(field, password);
  await view.user.click(screen.getByRole("button", { name: "Set new password" }));
}

describe("reset", () => {
  it("is accessible, and the hint gives the shared bounds; the field is a new password", async () => {
    openLink();
    await findPage("Choose a new password");
    await expectAccessibleScreen();
    const field = screen.getByLabelText(/New password/);
    const hint = document.getElementById(field.getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toContain(
      `${PASSWORD_MIN_CODE_POINTS} to ${PASSWORD_MAX_CODE_POINTS} characters`,
    );
    expect([field.getAttribute("type"), field.getAttribute("autocomplete")]).toEqual([
      "password",
      "new-password",
    ]);
  });

  it("without a token it asks for the link, accessibly, and offers a new reset email", async () => {
    renderApp("/reset");
    await findPage("Open the link from your email");
    await expectAccessibleScreen();
    expect(screen.getByRole("link", { name: "Ask for a new link" }).getAttribute("href")).toBe(
      "/forgot-password",
    );
  });

  it("control: a VERIFICATION token captured on /verify is not handed to the reset page", async () => {
    const api = createFakeApi();
    window.history.replaceState(null, "", `/verify#token=${api.account.verifyToken}`);
    captureFragmentToken();
    renderApp("/reset", api);
    await findPage("Open the link from your email");
  });

  it("a password shorter than the bound is refused on the page, focused, before any request", async () => {
    const view = openLink();
    await findPage("Choose a new password");
    await setPassword(view, "x".repeat(PASSWORD_MIN_CODE_POINTS - 1));
    const field = screen.getByLabelText(/New password/);
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(screen.getByText(PASSWORD_MESSAGES.password_too_short)).toBeTruthy();
    expect(view.api.to("POST /api/auth/reset-password")).toEqual([]);
  });

  it("the server's password code is shown on the field, and the same token is sent again on the next try", async () => {
    const api = createFakeApi();
    let first = true;
    api.override("POST /auth/reset-password", () => {
      if (!first) return json(200, { status: "password_reset" });
      first = false;
      return json(400, errorBody("password_rejected"));
    });
    const view = openLink(api);
    await findPage("Choose a new password");
    await setPassword(view, randomPassword());
    expect(await screen.findByText(PASSWORD_MESSAGES.password_rejected)).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText(/New password/)));
    await setPassword(view, randomPassword());
    await findPage("Log in");
    const sent = api
      .to("POST /api/auth/reset-password")
      .map((r) => (r.body as { token: string }).token);
    expect(sent).toEqual([api.account.resetToken, api.account.resetToken]);
  });

  it("an invalid token is ONE focused alert, with a link to ask for a new reset email", async () => {
    const api = createFakeApi();
    api.override("POST /auth/reset-password", () =>
      json(400, errorBody("invalid_or_expired_token")),
    );
    const view = openLink(api);
    await findPage("Choose a new password");
    await setPassword(view, randomPassword());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "This link is not valid or has expired. Ask for a new reset email. A reset link works for 1 hour.",
    );
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expect(screen.getByRole("link", { name: "Ask for a new link" }).getAttribute("href")).toBe(
      "/forgot-password",
    );
    expect(pathOf(view.router)).toBe("/reset");
    await expectAccessibleScreen();
  });

  it("success goes to login with a notice, and no session is created (no auto-login)", async () => {
    const view = openLink();
    await findPage("Choose a new password");
    await setPassword(view, randomPassword());
    await findPage("Log in");
    expect(screen.getByRole("status").textContent).toContain("Your password is changed");
    expect(screen.getByRole("status").textContent).toContain("every device");
    expect(view.api.signedIn).toBe(false);
    expect(pathOf(view.router)).toBe("/login");
    await expectAccessibleScreen();
  });

  it("signed in on this browser: the session is asked again, and the ended session is not shown", async () => {
    const api = createFakeApi();
    api.signedIn = true; // reset ends every session of the account, this browser's included
    const view = openLink(api);
    await findPage("Choose a new password");
    expect(api.to("GET /api/auth/me").length).toBe(1);
    await setPassword(view, randomPassword());
    await findPage("Log in");
    expect(api.to("GET /api/auth/me").length).toBe(2);
    expect(pathOf(view.router)).toBe("/login");
    expect(screen.getByRole("status").textContent).toContain("Your password is changed");
  });

  it("a 429 and a 503 each show their wait, from the one mapping", async () => {
    for (const [status, code, after, sentence] of [
      [429, "rate_limited", "90", "Too many attempts. Try again in 2 minutes."],
      [
        503,
        "temporarily_unavailable",
        "5",
        "The service is busy right now. Try again in 5 seconds.",
      ],
    ] as const) {
      const api = createFakeApi();
      api.override("POST /auth/reset-password", () =>
        json(status, errorBody(code), { "retry-after": after }),
      );
      const view = openLink(api);
      await findPage("Choose a new password");
      await setPassword(view, randomPassword());
      expect((await screen.findByRole("alert")).textContent).toContain(sentence);
      view.unmount();
      forgetFragmentToken();
    }
  });
});
