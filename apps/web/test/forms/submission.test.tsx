// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { captureFragmentToken, forgetFragmentToken } from "../../src/verify/fragment-token.js";
import { findPage, renderApp } from "../support/app.js";
import { createFakeApi, json, randomPassword, type FakeApi } from "../support/fake-api.js";

// Double-submit prevention on every form of stop 7a (design principles R20 and the submission hook). Each form's request is held open by
// the fake API, the form is submitted again by every route a person has (a second click, Enter in a field, a burst of submit events), and
// the API must have received ONE request. The control releases the first request and shows a second submit is then accepted.

function holdOpen(api: FakeApi, route: string, answer: () => Response) {
  let release: () => void = () => undefined;
  api.override(
    route,
    () => new Promise<Response>((resolve) => (release = () => resolve(answer()))),
  );
  return () => release();
}

describe("a form sends one request while one is running", () => {
  it("login: click, click again, Enter in the password field, and three raw submit events give ONE request", async () => {
    const api = createFakeApi();
    api.account.password = randomPassword();
    const release = holdOpen(api, "POST /auth/login", () =>
      json(401, { error: { code: "invalid_credentials", message: "x" }, requestId: "r" }),
    );
    const view = renderApp("/login", api);
    await findPage("Log in");
    await view.user.type(screen.getByLabelText(/^Email/), api.account.email);
    await view.user.type(screen.getByLabelText(/^Password/), api.account.password);
    const button = screen.getByRole("button", { name: "Log in" });
    await view.user.click(button);
    await waitFor(() => expect(button.getAttribute("aria-busy")).toBe("true"));
    await view.user.click(button);
    await view.user.type(screen.getByLabelText(/^Password/), "{Enter}");
    const form = button.closest("form") as HTMLFormElement;
    fireEvent.submit(form);
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(api.to("POST /api/auth/login").length).toBe(1);
    expect(
      document.activeElement === button ||
        document.activeElement === screen.getByLabelText(/^Password/),
    ).toBe(true);

    release();
    await screen.findByRole("alert");
    await waitFor(() => expect(button.getAttribute("aria-busy")).toBeNull());
    // Control: once the first request is answered, the next submit is sent.
    fireEvent.submit(form);
    await waitFor(() => expect(api.to("POST /api/auth/login").length).toBe(2));
  });

  it("sign-up: a double click and a burst of submits give ONE request", async () => {
    const api = createFakeApi();
    const release = holdOpen(api, "POST /auth/sign-up", () => json(202, { status: "check_email" }));
    const view = renderApp("/sign-up", api);
    await findPage("Create your account");
    await view.user.type(screen.getByLabelText(/^Name/), "Ada");
    await view.user.type(screen.getByLabelText(/^Email/), "ada@example.test");
    const button = screen.getByRole("button", { name: "Create account" });
    await view.user.dblClick(button);
    const form = button.closest("form") as HTMLFormElement;
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(api.to("POST /api/auth/sign-up").length).toBe(1);
    release();
    await findPage("Check your email");
    expect(api.to("POST /api/auth/sign-up").length).toBe(1);
  });

  it("verify: a double click and Enter give ONE request, so one token is spent once", async () => {
    const api = createFakeApi();
    window.history.replaceState(null, "", `/verify#token=${api.account.verifyToken}`);
    captureFragmentToken();
    const release = holdOpen(api, "POST /auth/verify", () => json(200, { status: "verified" }));
    const view = renderApp("/verify", api);
    await findPage("Choose your password");
    const field = screen.getByLabelText(/New password/);
    await view.user.type(field, randomPassword());
    const button = screen.getByRole("button", { name: "Set password" });
    await view.user.dblClick(button);
    await view.user.type(field, "{Enter}");
    // The double click and Enter both reach the Button, whose own loading guard stops them (R20). Raw submit events bypass the Button,
    // so they test the form's own guard (mutation M6 showed that without them this test passed with the hook's guard removed).
    const form = button.closest("form") as HTMLFormElement;
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(api.to("POST /api/auth/verify").length).toBe(1);
    release();
    await findPage("Log in");
    expect(api.to("POST /api/auth/verify").length).toBe(1);
    forgetFragmentToken();
    window.history.replaceState(null, "", "/");
  });
});
