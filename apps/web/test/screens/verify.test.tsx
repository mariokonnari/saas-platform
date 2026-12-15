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

// The verify page (auth stop 7a): choose the password with the bounds of packages/shared, and the server's codes as the answer that
// counts. The fragment scrub itself is tested through the real start in test/verify/fragment-token.test.tsx; here the token is captured
// the same way, then the page runs on a memory router.

afterEach(() => {
  forgetFragmentToken();
  window.history.replaceState(null, "", "/");
});

function openLink(api: FakeApi = createFakeApi()) {
  window.history.replaceState(null, "", `/verify#token=${api.account.verifyToken}`);
  captureFragmentToken();
  return renderApp("/verify", api);
}

async function setPassword(view: ReturnType<typeof renderApp>, password: string) {
  const field = screen.getByLabelText(/New password/);
  await view.user.clear(field);
  if (password !== "") await view.user.type(field, password);
  await view.user.click(screen.getByRole("button", { name: "Set password" }));
}

describe("verify", () => {
  it("is accessible (axe, classified pairs, with its control), and the hint gives the shared bounds", async () => {
    openLink();
    await findPage("Choose your password");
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

  it("without a token it asks for the link, accessibly, and offers sign-up", async () => {
    renderApp("/verify");
    await findPage("Open the link from your email");
    await expectAccessibleScreen();
    // Shown once the server has said sign-up is open (going-public stop 2: hidden until then, fail closed).
    expect((await screen.findByRole("link", { name: "Sign up again" })).getAttribute("href")).toBe(
      "/sign-up",
    );
  });

  it("a password shorter than the bound is refused on the page, before any request", async () => {
    const view = openLink();
    await findPage("Choose your password");
    await setPassword(view, "x".repeat(PASSWORD_MIN_CODE_POINTS - 1));
    const field = screen.getByLabelText(/New password/);
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText(PASSWORD_MESSAGES.password_too_short)).toBeTruthy();
    expect(view.api.to("POST /api/auth/verify")).toEqual([]);
  });

  it("the bounds count code points after NFKC, as the server does: 12 emoji pass, 11 do not", async () => {
    const view = openLink();
    await findPage("Choose your password");
    const emoji = "\u{1F511}"; // one code point, two UTF-16 units
    await setPassword(view, emoji.repeat(PASSWORD_MIN_CODE_POINTS - 1));
    expect(view.api.to("POST /api/auth/verify")).toEqual([]);
    await setPassword(view, emoji.repeat(PASSWORD_MIN_CODE_POINTS));
    await waitFor(() => expect(view.api.to("POST /api/auth/verify").length).toBe(1));
  });

  it("the server's password code is shown on the field, and the token is kept for another try", async () => {
    const api = createFakeApi();
    let first = true;
    api.override("POST /auth/verify", () => {
      if (!first) return json(200, { status: "verified" });
      first = false;
      return json(400, errorBody("password_too_common"));
    });
    const view = openLink(api);
    await findPage("Choose your password");
    await setPassword(view, randomPassword());
    await waitFor(() =>
      expect(screen.getByText(PASSWORD_MESSAGES.password_too_common)).toBeTruthy(),
    );
    const field = screen.getByLabelText(/New password/);
    await waitFor(() => expect(document.activeElement).toBe(field));
    await setPassword(view, randomPassword());
    await findPage("Log in");
    const sent = api.to("POST /api/auth/verify").map((r) => (r.body as { token: string }).token);
    expect(sent).toEqual([api.account.verifyToken, api.account.verifyToken]);
  });

  it("a dead link is one alert, focused, with the way to a new link", async () => {
    const api = createFakeApi();
    api.override("POST /auth/verify", () => json(400, errorBody("invalid_or_expired_token")));
    const view = openLink(api);
    await findPage("Choose your password");
    await setPassword(view, randomPassword());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("This link is not valid or has expired.");
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expect(screen.getByRole("link", { name: "Sign up again" })).toBeTruthy();
    expect(pathOf(view.router)).toBe("/verify");
    await expectAccessibleScreen();
  });

  it("success goes to login, which says the address is confirmed (no session is created)", async () => {
    const view = openLink();
    await findPage("Choose your password");
    await setPassword(view, randomPassword());
    await findPage("Log in");
    expect(screen.getByRole("status").textContent).toContain("Your email address is confirmed.");
    expect(view.api.signedIn).toBe(false);
    await expectAccessibleScreen();
  });
});
