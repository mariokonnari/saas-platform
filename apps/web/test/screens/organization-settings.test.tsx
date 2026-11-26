// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { organizationPage } from "../../src/navigation/paths.js";
import { NO_SETTINGS } from "../../src/screens/organization-settings.js";
import { findPage, renderApp } from "../support/app.js";
import { errorBody, json } from "../support/fake-api.js";
import { clearStorageAfterEach, signedInApi } from "../support/organizations.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";

// The settings screen (orgs-and-invites stop 6a): rename, and what each permission shows (design principles R18 and R23; ADR 0004 rule 5).
// What is shown follows the PERMISSIONS the membership route returned, never a role name: the tests that need a permission set no role of
// the matrix has (settings:read without settings:update) hand the screen exactly that list, so the screen cannot be reading a role.
// Each display test has the server-side negative test beside it (a role without the permission gets a 403), in
// packages/db/test/api-organization-routes.test.ts, because hiding is display and not security.
//
// The mutation proof named in the brief: "the settings link shown to a viewer" turns the viewer test red.

clearStorageAfterEach();

const nav = () => screen.getByRole("navigation", { name: "Organization" });
const field = () => screen.getByLabelText(/^Organization name/) as HTMLInputElement;

describe("the settings screen", () => {
  it("an owner sees the link and the name in a field; Save is disabled WITH its reason while the name is unchanged", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    renderApp(organizationPage(a.id, "settings"), api);
    await findPage("Settings");
    expect(within(nav()).getByRole("link", { name: "Settings" })).toBeTruthy();
    await waitFor(() => expect(field().value).toBe("Alpha Works"));
    const save = screen.getByRole("button", { name: "Save name" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    const reason = screen.getByText("Change the name to save it.");
    expect(save.getAttribute("aria-describedby")).toContain(reason.id);
    await expectAccessibleScreen();
  });

  it("rename: the trimmed name is sent with the CSRF token, the result is announced and focused, and the switcher shows the new name", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    const view = renderApp(organizationPage(a.id, "settings"), api);
    await findPage("Settings");
    await waitFor(() => expect(field().value).toBe("Alpha Works"));
    await view.user.clear(field());
    await view.user.type(field(), "  Alpha Holdings ");
    const save = screen.getByRole("button", { name: "Save name" });
    expect((save as HTMLButtonElement).disabled).toBe(false);
    await view.user.click(save);
    const done = await screen.findByText("The organization is renamed.");
    await waitFor(() => expect(document.activeElement).toBe(done.closest('[role="status"]')));
    const sent = api.to(`PATCH /api/organizations/${a.id}/settings`);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toEqual({ name: "Alpha Holdings" });
    expect(sent[0]!.headers["x-csrf-token"]).toBe(api.csrfToken);
    await waitFor(() =>
      expect(
        within(screen.getByRole("banner")).getAllByText("Alpha Holdings").length,
      ).toBeGreaterThan(0),
    );
    await expectAccessibleScreen();
  });

  it("an empty name is refused on the field, focused, and nothing is sent", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    const view = renderApp(organizationPage(a.id, "settings"), api);
    await waitFor(() => expect(field().value).toBe("Alpha Works"));
    await view.user.clear(field());
    await view.user.click(screen.getByRole("button", { name: "Save name" }));
    await waitFor(() => expect(field().getAttribute("aria-invalid")).toBe("true"));
    expect(document.activeElement).toBe(field());
    expect(api.to(`PATCH /api/organizations/${a.id}/settings`)).toEqual([]);
  });

  it("a 403 on save (the role changed meanwhile) is the form's alert; the server decided", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    api.override(`PATCH /organizations/${a.id}/settings`, () => json(403, errorBody("forbidden")));
    const view = renderApp(organizationPage(a.id, "settings"), api);
    await waitFor(() => expect(field().value).toBe("Alpha Works"));
    await view.user.type(field(), "!");
    await view.user.click(screen.getByRole("button", { name: "Save name" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The name was not changed");
    expect(alert.textContent).toContain("The request was refused.");
  });

  it("a viewer (no settings:read) does not see the Settings link; Overview is still there", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "viewer");
    renderApp(organizationPage(a.id), api);
    await findPage("Alpha Works");
    expect(within(nav()).getByRole("link", { name: "Overview" })).toBeTruthy();
    expect(within(nav()).queryByRole("link", { name: "Settings" })).toBeNull();
    await expectAccessibleScreen();
  });

  it("control: a member has no settings:read either, and an admin has it (the same screen, other permissions)", async () => {
    const api = signedInApi();
    const m = api.addOrganization("Member Org", "member");
    const ad = api.addOrganization("Admin Org", "admin");
    const view = renderApp(organizationPage(m.id), api);
    await findPage("Member Org");
    expect(within(nav()).queryByRole("link", { name: "Settings" })).toBeNull();
    view.unmount();
    renderApp(organizationPage(ad.id), api);
    await findPage("Admin Org");
    expect(within(nav()).getByRole("link", { name: "Settings" })).toBeTruthy();
  });

  it("a viewer who opens the settings by their address is told why, and the screen asks the server nothing about them", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "viewer");
    renderApp(organizationPage(a.id, "settings"), api);
    await findPage("Settings");
    expect(screen.getByRole("status").textContent).toBe(NO_SETTINGS);
    expect(screen.queryByLabelText(/^Organization name/)).toBeNull();
    expect(api.to(`GET /api/organizations/${a.id}/settings`)).toEqual([]);
    await expectAccessibleScreen();
  });

  it("settings:read WITHOUT settings:update (no role of today's matrix): the name is shown, read only, with no field and no button", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    api.override(`GET /organizations/${a.id}/membership`, () =>
      json(200, {
        organizationId: a.id,
        role: "owner",
        permissions: ["organization:read", "settings:read"],
        invitableRoles: [],
      }),
    );
    renderApp(organizationPage(a.id, "settings"), api);
    await findPage("Settings");
    await screen.findByText("Alpha Works", { selector: "main p" });
    expect(screen.queryByLabelText(/^Organization name/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Save name" })).toBeNull();
  });

  it("control: the display follows the permission list, not the role: an 'owner' with no settings:read sees no link", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    api.override(`GET /organizations/${a.id}/membership`, () =>
      json(200, {
        organizationId: a.id,
        role: "owner",
        permissions: ["organization:read"],
        invitableRoles: [],
      }),
    );
    renderApp(organizationPage(a.id), api);
    await findPage("Alpha Works");
    expect(within(nav()).queryByRole("link", { name: "Settings" })).toBeNull();
  });
});
