// @vitest-environment jsdom
import { act, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startApp } from "../../src/start.js";
import { forgetFragmentToken } from "../../src/verify/fragment-token.js";
import { randomPassword, randomToken, type FakeApi } from "../support/fake-api.js";
import { signedInApi } from "../support/organizations.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";
import { FORM_FLOW_TIMEOUT_MS } from "../support/timeouts.js";

// The invitation link's page, /invitations/accept#token=... (orgs-and-invites stop 6b), through the REAL start of the app and jsdom's real
// address bar, so the scrub is the one start.tsx runs (verify/fragment-token.ts; test/verify/one-scrub.test.ts holds that no other file
// touches a fragment). The claims: the token leaves the URL before anything renders and is sent only in the POSTs; the preview shows the
// organization's name and the role's label and nothing else; the three sessions (the invited account, another account, none) each get
// their answer; another account is never shown the invited address; every bad link is the one message.
//
// The mutation proofs named in the brief: the scrub skipped for this page; the invited address shown to another account.

let container: HTMLDivElement;
let app: { stop(): void } | undefined;
let hrefAtFirstInsert: string | undefined;

beforeEach(() => {
  forgetFragmentToken();
  container = document.createElement("div");
  document.body.append(container);
  hrefAtFirstInsert = undefined;
  const append = container.appendChild.bind(container);
  container.appendChild = <T extends Node>(node: T): T => {
    hrefAtFirstInsert ??= window.location.href;
    return append(node);
  };
});

afterEach(() => {
  act(() => app?.stop());
  app = undefined;
  container.remove();
  forgetFragmentToken();
  window.history.replaceState(null, "", "/");
  localStorage.clear();
  sessionStorage.clear();
});

async function open(token: string, api: FakeApi) {
  window.history.replaceState(null, "", `/invitations/accept#token=${token}`);
  await act(async () => {
    app = startApp(container, api.fetch);
  });
}

const heading = (name: string | RegExp) => screen.findByRole("heading", { level: 1, name });

/** An organization the account is not in, with an invitation to `email`. */
function invitedTo(api: FakeApi, email: string, role: "admin" | "member" | "viewer" = "member") {
  const organization = api.addOrganization("Alpha Works", null);
  const invitation = api.addInvitation(organization, { email, role });
  return { organization, invitation };
}

describe("the token and the preview", () => {
  it("the token leaves the address bar BEFORE anything renders, is sent in the preview's body, and appears nowhere in the page", async () => {
    const api = signedInApi();
    api.signedIn = false;
    const { invitation } = invitedTo(api, "new.person@example.test", "viewer");
    await open(invitation.token, api);
    await heading("Join Alpha Works");
    expect(hrefAtFirstInsert).toBeDefined();
    expect(hrefAtFirstInsert).not.toContain(invitation.token);
    expect(window.location.href).not.toContain("#");
    // startApp renders under StrictMode, which runs a mount effect twice in development: one preview per run, each with exactly the
    // token. A preview reads and consumes nothing (ADR 0014), and the first run's answer is dropped by the effect's cleanup.
    const previews = api.to("POST /api/invitations/preview").map((r) => r.body);
    expect(previews.length).toBeGreaterThanOrEqual(1);
    expect(previews.length).toBeLessThanOrEqual(2);
    for (const body of previews) expect(body).toEqual({ token: invitation.token });
    expect(api.to("POST /api/invitations/accept")).toEqual([]);
    expect(api.to("POST /api/invitations/register")).toEqual([]);
    expect(document.body.innerHTML).not.toContain(invitation.token);
    // The preview: the organization's name and the role's label, and nothing about the invitee.
    expect(screen.getByText(/You are invited to join Alpha Works as Viewer\./)).toBeTruthy();
    expect(document.body.innerHTML).not.toContain("new.person@example.test");
    await expectAccessibleScreen();
  });

  it("every bad link (unknown, revoked, malformed) is the one message and nothing else: no organization, no role, no form", async () => {
    for (const token of [randomToken(), "short", "x".repeat(43)]) {
      const api = signedInApi();
      invitedTo(api, "someone@example.test");
      await open(token, api);
      await heading("This invitation cannot be used");
      expect(screen.getByRole("alert").textContent).toBe(
        "This invitation link is not valid or has expired.",
      );
      expect(document.body.innerHTML).not.toContain("Alpha Works");
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(screen.queryByRole("button", { name: /Accept|Create account/ })).toBeNull();
      act(() => app?.stop());
      app = undefined;
      container.replaceChildren();
      forgetFragmentToken();
    }
  });

  it("control: opened without a token (by hand, or reloaded after the scrub), it asks for the link again and sends nothing", async () => {
    const api = signedInApi();
    window.history.replaceState(null, "", "/invitations/accept");
    await act(async () => {
      app = startApp(container, api.fetch);
    });
    await heading("Open your invitation");
    expect(api.to("POST /api/invitations/preview")).toEqual([]);
  });
});

describe("signed in", () => {
  it("as the invited account: Accept sends the token with the CSRF token, and goes into the organization", async () => {
    const api = signedInApi();
    const { organization, invitation } = invitedTo(api, api.account.email, "admin");
    const user = userEvent.setup();
    await open(invitation.token, api);
    await heading("Join Alpha Works");
    await user.click(screen.getByRole("button", { name: "Accept invitation" }));
    await heading("Alpha Works");
    const sent = api.to("POST /api/invitations/accept");
    expect(sent.map((r) => r.body)).toEqual([{ token: invitation.token }]);
    expect(sent[0]!.headers["x-csrf-token"]).toBe(api.csrfToken);
    expect(window.location.pathname).toBe(`/organizations/${organization.id}`);
    // The caller's list was asked again: the switcher shows the organization just joined.
    expect(screen.getByRole("banner").textContent).toContain("Alpha Works");
  });

  it("as ANOTHER account: one sentence that never shows the invited address, and no way in", async () => {
    const api = signedInApi();
    const invited = "the.invitee@example.test";
    const { invitation } = invitedTo(api, invited);
    const user = userEvent.setup();
    await open(invitation.token, api);
    await heading("Join Alpha Works");
    await user.click(screen.getByRole("button", { name: "Accept invitation" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("This invitation is for another account.");
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expect(document.body.innerHTML).not.toContain(invited);
    expect(window.location.pathname).toBe("/invitations/accept");
  });

  it("control: already a member, it says so and links to the organizations", async () => {
    const api = signedInApi();
    const organization = api.addOrganization("Alpha Works", "viewer");
    const invitation = api.addInvitation(organization, {
      email: api.account.email,
      role: "member",
    });
    const user = userEvent.setup();
    await open(invitation.token, api);
    await heading("Join Alpha Works");
    await user.click(screen.getByRole("button", { name: "Accept invitation" }));
    expect((await screen.findByRole("alert")).textContent).toContain("already a member");
    expect(screen.getByRole("link", { name: "Go to your organizations" })).toBeTruthy();
  });
});

describe("signed out", () => {
  it(
    "register: the password policy's message on the field with no request; then the account, and the login page says so",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const api = signedInApi();
      api.signedIn = false;
      const { organization, invitation } = invitedTo(api, "new.person@example.test", "viewer");
      const user = userEvent.setup();
      await open(invitation.token, api);
      await heading("Join Alpha Works");
      await user.type(screen.getByLabelText(/^Name/), "Nora New");
      await user.type(screen.getByLabelText(/^Password/), "short");
      await user.click(screen.getByRole("button", { name: "Create account and join" }));
      expect(await screen.findByText("Use at least 12 characters.")).toBeTruthy();
      expect(api.to("POST /api/invitations/register")).toEqual([]);
      const password = randomPassword();
      await user.clear(screen.getByLabelText(/^Password/));
      await user.type(screen.getByLabelText(/^Password/), password);
      await user.click(screen.getByRole("button", { name: "Create account and join" }));
      await heading("Log in");
      expect(
        screen.getByText(/Your account is ready and you have joined the organization/),
      ).toBeTruthy();
      expect(api.to("POST /api/invitations/register").map((r) => r.body)).toEqual([
        { token: invitation.token, name: "Nora New", password },
      ]);
      expect(organization.others.map((person) => person.email)).toEqual([
        "new.person@example.test",
      ]);
      expect(document.body.innerHTML).not.toContain(password);
    },
  );

  it(
    "a verified address: the log_in_to_accept answer, a link to log in that comes BACK to the link, and accepting there works",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const api = signedInApi();
      api.signedIn = false;
      const { organization, invitation } = invitedTo(api, api.account.email, "member");
      const user = userEvent.setup();
      await open(invitation.token, api);
      await heading("Join Alpha Works");
      await user.type(screen.getByLabelText(/^Name/), "Ada");
      await user.type(screen.getByLabelText(/^Password/), randomPassword());
      await user.click(screen.getByRole("button", { name: "Create account and join" }));
      expect((await screen.findByRole("alert")).textContent).toContain(
        "An account already uses this address. Log in, then open the invitation link again.",
      );
      await user.click(screen.getByRole("link", { name: "Log in to accept the invitation" }));
      await heading("Log in");
      expect(window.location.search).toBe(`?returnTo=${encodeURIComponent("/invitations/accept")}`);
      await user.type(screen.getByLabelText(/^Email/), api.account.email);
      await user.type(screen.getByLabelText(/^Password/), api.account.password ?? "");
      await user.click(screen.getByRole("button", { name: "Log in" }));
      // Back on the link's page, signed in, with the token still in memory (never in the URL).
      await heading("Join Alpha Works");
      expect(window.location.href).not.toContain(invitation.token);
      await user.click(screen.getByRole("button", { name: "Accept invitation" }));
      await heading("Alpha Works");
      expect(window.location.pathname).toBe(`/organizations/${organization.id}`);
    },
  );
});
