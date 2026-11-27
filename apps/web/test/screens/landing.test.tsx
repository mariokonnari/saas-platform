// @vitest-environment jsdom
import { act, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { organizationPage } from "../../src/navigation/paths.js";
import { LAST_ORGANIZATION_KEY, rememberOrganization } from "../../src/organizations/last-used.js";
import { findPage, pathOf, renderApp } from "../support/app.js";
import { json } from "../support/fake-api.js";
import { clearStorageAfterEach, held, notFound, signedInApi } from "../support/organizations.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";

// The landing after login (orgs-and-invites stop 6a; ADR 0011 "Landing after login" and its required tests, and the owner's decision N373
// for several): none shows "Create an organization", one goes straight to it, several go to the remembered one only while it is in the
// person's own list, otherwise to the chooser. And the remembered organization is NEVER authority (ADR 0011 rule 8): its page asks the server
// like any other, and a 404 forgets it and shows the chooser with nothing of the organization ever rendered.
//
// The mutation proof named in the brief, "the last-used organization treated as authority", is made on the real files and turns these red.

clearStorageAfterEach();

describe("the landing", () => {
  it("no organization: Create an organization, which also points to the invitation email", async () => {
    const view = renderApp("/", signedInApi());
    await findPage("Create an organization");
    expect(pathOf(view.router)).toBe("/organizations/new");
    expect(screen.getByText(/If someone invited you/)).toBeTruthy();
    await expectAccessibleScreen();
  });

  it("exactly one organization: straight to it, without the chooser", async () => {
    const api = signedInApi();
    const only = api.addOrganization("Solo Studio");
    const view = renderApp("/", api);
    await findPage("Solo Studio");
    expect(pathOf(view.router)).toBe(organizationPage(only.id));
  });

  it("several, nothing remembered: the chooser, which lists each and the way to create one", async () => {
    const api = signedInApi();
    api.addOrganization("Alpha Works");
    api.addOrganization("Beta Labs");
    const view = renderApp("/", api);
    await findPage("Choose an organization");
    expect(pathOf(view.router)).toBe("/organizations");
    expect(screen.getByRole("link", { name: "Alpha Works" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Beta Labs" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Create an organization" })).toBeTruthy();
    await expectAccessibleScreen();
  });

  it("several, one remembered and still in the list: straight to the remembered one", async () => {
    const api = signedInApi();
    api.addOrganization("Alpha Works");
    const b = api.addOrganization("Beta Labs");
    rememberOrganization(api.account.id, b.id);
    const view = renderApp("/", api);
    await findPage("Beta Labs");
    expect(pathOf(view.router)).toBe(organizationPage(b.id));
  });

  it("control: the same remembered organization for ANOTHER person is ignored: the chooser", async () => {
    const api = signedInApi();
    api.addOrganization("Alpha Works");
    const b = api.addOrganization("Beta Labs");
    rememberOrganization("33333333-3333-4333-8333-333333333333", b.id);
    const view = renderApp("/", api);
    await findPage("Choose an organization");
    expect(pathOf(view.router)).toBe("/organizations");
  });

  it("a remembered organization that is NOT in the person's list grants nothing: the chooser, and it is forgotten", async () => {
    const api = signedInApi();
    api.addOrganization("Alpha Works");
    api.addOrganization("Beta Labs");
    const gone = api.addOrganization("Gone Ltd", null);
    rememberOrganization(api.account.id, gone.id);
    const view = renderApp("/", api);
    await findPage("Choose an organization");
    expect(pathOf(view.router)).toBe("/organizations");
    expect(localStorage.getItem(LAST_ORGANIZATION_KEY)).toBeNull();
    // It never even asked for the organization's membership: the list decided.
    expect(api.to(`GET /api/organizations/${gone.id}/membership`)).toEqual([]);
  });
});

describe("the remembered organization is never authority (ADR 0011 rule 8)", () => {
  it("in the list but the membership answers 404 (removed a moment ago): nothing of it is shown, the chooser, and it is forgotten", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works");
    api.addOrganization("Beta Labs");
    rememberOrganization(api.account.id, a.id);
    const answer = held();
    api.override(`GET /organizations/${a.id}/membership`, answer.handler);

    const view = renderApp("/", api);
    await waitFor(() => expect(answer.waiting).toBe(1));
    // While the server has not answered, the organization's page shows Loading, not the organization.
    expect(pathOf(view.router)).toBe(organizationPage(a.id));
    expect(screen.queryByRole("heading", { level: 1, name: "Alpha Works" })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Organization" })?.textContent ?? "").toBe("");
    expect(screen.getByRole("status").textContent).toContain("Loading");

    await act(async () => answer.release(notFound));
    await findPage("Choose an organization");
    expect(screen.queryByRole("heading", { level: 1, name: "Alpha Works" })).toBeNull();
    expect(localStorage.getItem(LAST_ORGANIZATION_KEY)).toBeNull();
  });

  it("opening the remembered organization's settings by its address asks the server first; nothing renders before its answer", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works");
    rememberOrganization(api.account.id, a.id);
    const answer = held();
    api.override(`GET /organizations/${a.id}/membership`, answer.handler);
    renderApp(organizationPage(a.id, "settings"), api);
    await waitFor(() => expect(answer.waiting).toBe(1));
    expect(screen.queryByRole("heading", { level: 1, name: "Settings" })).toBeNull();
    expect(api.to(`GET /api/organizations/${a.id}/settings`)).toEqual([]);
  });

  it("it is written only after the server confirmed the membership, never from the address alone", async () => {
    const api = signedInApi();
    const stranger = api.addOrganization("Not Mine", null);
    renderApp(organizationPage(stranger.id), api);
    await findPage("Choose an organization");
    expect(localStorage.getItem(LAST_ORGANIZATION_KEY)).toBeNull();
  });

  it("while the membership has not answered, nothing is remembered; it is written at the 200 (mutation M4c of stop 6a survived the test above)", async () => {
    // The test above alone cannot tell "never written" from "written, then forgotten when the 404 came": the lost-membership path removes
    // the key. Here the answer is held, so a key written from the address alone would be visible before any answer.
    const api = signedInApi();
    const mine = api.addOrganization("Alpha Works", "owner");
    const answer = held();
    api.override(`GET /organizations/${mine.id}/membership`, answer.handler);
    renderApp(organizationPage(mine.id), api);
    await waitFor(() => expect(answer.waiting).toBe(1));
    expect(localStorage.getItem(LAST_ORGANIZATION_KEY)).toBeNull();
    await act(async () =>
      answer.release(() =>
        json(200, {
          organizationId: mine.id,
          role: "owner",
          permissions: ["organization:read"],
          invitableRoles: [],
        }),
      ),
    );
    await findPage("Alpha Works");
    expect(JSON.parse(localStorage.getItem(LAST_ORGANIZATION_KEY)!)).toEqual({
      userId: api.account.id,
      organizationId: mine.id,
    });
  });
});
