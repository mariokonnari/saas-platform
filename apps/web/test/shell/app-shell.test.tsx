// @vitest-environment jsdom
import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { initials } from "../../src/components/avatar.js";
import { organizationPage } from "../../src/navigation/paths.js";
import { LAST_ORGANIZATION_KEY } from "../../src/organizations/last-used.js";
import { queryKeys } from "../../src/queries/keys.js";
import { APP_NAME } from "../../src/screens/page.js";
import { findPage, pathOf, renderApp, type RenderedApp } from "../support/app.js";
import { errorBody, json } from "../support/fake-api.js";
import { clearStorageAfterEach, held, signedInApi } from "../support/organizations.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";
import { FORM_FLOW_TIMEOUT_MS } from "../support/timeouts.js";

// The app shell (orgs-and-invites stop 6a): the sidebar (wordmark, switcher, navigation, the person with an avatar and a menu), the
// organization in the address, the cache cleared at every sign-out (D12) and the remembered organization removed at Log out and at Log out
// everywhere (the owner's decision N373), focus on the heading after a page change, and the layout that does not scroll sideways.
//
// The mutation proof named in the brief: "the cache kept on logout" turns the logout tests here red.

clearStorageAfterEach();

const banner = () => screen.getByRole("banner");

async function inAlpha() {
  const api = signedInApi();
  const a = api.addOrganization("Alpha Works", "owner");
  const b = api.addOrganization("Beta Labs", "admin");
  const view = renderApp(organizationPage(a.id, "settings"), api);
  await findPage("Settings");
  await waitFor(() =>
    expect(view.queryClient.getQueryData(queryKeys.settings(api.account.id, a.id))).toBeDefined(),
  );
  return { api, a, b, view };
}

/** Everything the cache holds, as keys. */
const cached = (view: RenderedApp) =>
  view.queryClient
    .getQueryCache()
    .getAll()
    .map((query) => query.queryKey);

async function logOutFromMenu(view: RenderedApp, name: string) {
  await view.user.click(within(banner()).getByRole("button", { name }));
  await view.user.click(await screen.findByRole("menuitem", { name: "Log out" }));
}

describe("the sidebar", () => {
  it("has the wordmark, the switcher on this organization, the navigation, and the person with an avatar and a menu", async () => {
    const { api, view } = await inAlpha();
    const header = banner();
    expect(within(header).getByText(APP_NAME)).toBeTruthy();
    const switcher = within(header).getByRole("button", { name: /Organization/ });
    expect(switcher.textContent).toContain("Alpha Works");
    const navigation = within(header).getByRole("navigation", { name: "Organization" });
    expect(
      within(navigation)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Overview", "Members", "Invitations", "Settings", "Audit log"]);
    expect(
      within(navigation).getByRole("link", { name: "Settings" }).getAttribute("aria-current"),
    ).toBe("page");
    expect(within(header).getByText(initials(api.account.name)).getAttribute("aria-hidden")).toBe(
      "true",
    );
    await view.user.click(within(header).getByRole("button", { name: api.account.name }));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Your account", "Log out"]);
    await view.user.keyboard("{Escape}");
    await expectAccessibleScreen();
  });

  it("the switcher lists the person's own organizations and goes to the one chosen; focus moves to its heading", async () => {
    const { b, view } = await inAlpha();
    await view.user.click(within(banner()).getByRole("button", { name: /Organization/ }));
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["Alpha Works", "Beta Labs"]);
    await view.user.click(screen.getByRole("option", { name: "Beta Labs" }));
    const heading = await findPage("Beta Labs");
    expect(pathOf(view.router)).toBe(organizationPage(b.id));
    await waitFor(() => expect(document.activeElement).toBe(heading));
    expect(within(banner()).getByRole("button", { name: /Organization/ }).textContent).toContain(
      "Beta Labs",
    );
  });

  it("nothing of the organization is listed before the server answered the membership", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    const answer = held();
    api.override(`GET /organizations/${a.id}/membership`, answer.handler);
    renderApp(organizationPage(a.id), api);
    await waitFor(() => expect(answer.waiting).toBe(1));
    const navigation = within(banner()).getByRole("navigation", { name: "Organization" });
    expect(within(navigation).queryAllByRole("link")).toEqual([]);
    await act(async () =>
      answer.release(() =>
        json(200, {
          organizationId: a.id,
          role: "owner",
          permissions: ["organization:read", "settings:read"],
          invitableRoles: [],
        }),
      ),
    );
    await findPage("Alpha Works");
    expect(within(navigation).getAllByRole("link")).toHaveLength(2);
  });

  it("Your account opens the account page, which links back to the organizations", async () => {
    const { api, view } = await inAlpha();
    await view.user.click(within(banner()).getByRole("button", { name: api.account.name }));
    await view.user.click(await screen.findByRole("menuitem", { name: "Your account" }));
    await findPage("Your account");
    await view.user.click(screen.getByRole("link", { name: "Your organizations" }));
    await findPage("Choose an organization");
  });

  it("the layout wraps instead of scrolling sideways at 390 px: stacked on a narrow screen, the content may shrink, long names wrap", async () => {
    // jsdom has no layout; this checks the classes that make the 390 px layout, and the real-browser pass (axe and the scroll width at 390
    // and 760 px) is stop 7's (docs/local-development.md has the hand check).
    const { view } = await inAlpha();
    const shell = view.container.querySelector("[data-organization]")!;
    expect(shell.className.split(" ")).toEqual(
      expect.arrayContaining(["flex", "flex-col", "md:flex-row"]),
    );
    const content = shell.lastElementChild!;
    expect(content.className.split(" ")).toContain("min-w-0");
    expect(banner().className.split(" ")).toEqual(expect.arrayContaining(["md:w-sidebar", "p-4"]));
    expect(within(banner()).getByRole("list").className.split(" ")).toContain("flex-wrap");
  });
});

describe("signing out clears what belonged to the session", () => {
  it(
    "Log out from the menu: the request carries the CSRF token, the WHOLE cache is cleared, the remembered organization is removed, the login page",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, view } = await inAlpha();
      expect(cached(view).length).toBeGreaterThan(0);
      expect(JSON.parse(localStorage.getItem(LAST_ORGANIZATION_KEY)!)).toEqual({
        userId: api.account.id,
        organizationId: a.id,
      });
      const token = api.csrfToken;
      await logOutFromMenu(view, api.account.name);
      await findPage("Log in");
      expect(api.to("POST /api/auth/logout")[0]?.headers["x-csrf-token"]).toBe(token);
      expect(cached(view)).toEqual([]);
      expect(localStorage.getItem(LAST_ORGANIZATION_KEY)).toBeNull();
      expect(pathOf(view.router)).toBe("/login");
      expect(screen.getByRole("status").textContent).toContain("You are logged out.");
    },
  );

  it(
    "after a logout, a new login starts from an empty cache: the organization's screen waits for the server, nothing stale is shown",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, view } = await inAlpha();
      await logOutFromMenu(view, api.account.name);
      await findPage("Log in");
      // Log in again on this same page (the remembered organization was removed, so two organizations land on the chooser).
      await view.user.type(screen.getByLabelText(/^Email/), api.account.email);
      await view.user.type(screen.getByLabelText(/^Password/), api.account.password ?? "");
      await view.user.click(screen.getByRole("button", { name: "Log in" }));
      await findPage("Choose an organization");
      const answer = held();
      api.override(`GET /organizations/${a.id}/membership`, answer.handler);
      await act(() => view.router.navigate(organizationPage(a.id, "settings")));
      await waitFor(() => expect(answer.waiting).toBe(1));
      expect(screen.queryByLabelText(/^Organization name/)).toBeNull();
      expect(screen.queryByRole("heading", { level: 1, name: "Settings" })).toBeNull();
      await act(async () =>
        answer.release(() =>
          json(200, {
            organizationId: a.id,
            role: "owner",
            permissions: ["organization:read", "settings:read", "settings:update"],
            invitableRoles: [],
          }),
        ),
      );
      await findPage("Settings");
    },
  );

  it("Log out on the account page removes the remembered organization and clears the cache too", async () => {
    const { api, view } = await inAlpha();
    await act(() => view.router.navigate("/account"));
    await findPage("Your account");
    await view.user.click(screen.getByRole("button", { name: "Log out" }));
    await findPage("Log in");
    expect(localStorage.getItem(LAST_ORGANIZATION_KEY)).toBeNull();
    expect(cached(view)).toEqual([]);
    expect(api.signedIn).toBe(false);
  });

  it("Log out everywhere removes the remembered organization and clears the cache too", async () => {
    const { view } = await inAlpha();
    await act(() => view.router.navigate("/account"));
    await findPage("Your account");
    await view.user.click(screen.getByRole("button", { name: "Log out everywhere" }));
    const dialog = await screen.findByRole("alertdialog");
    await view.user.click(within(dialog).getByRole("button", { name: "Log out everywhere" }));
    await findPage("Log in");
    expect(localStorage.getItem(LAST_ORGANIZATION_KEY)).toBeNull();
    expect(cached(view)).toEqual([]);
  });

  it("control: a 401 (the session ended elsewhere) clears the cache but KEEPS the remembered organization, as decided", async () => {
    const { api, a, view } = await inAlpha();
    api.signedIn = false;
    await act(() =>
      view.queryClient.refetchQueries({ queryKey: queryKeys.settings(api.account.id, a.id) }),
    );
    await findPage("Log in");
    expect(cached(view)).toEqual([]);
    expect(JSON.parse(localStorage.getItem(LAST_ORGANIZATION_KEY)!)).toEqual({
      userId: api.account.id,
      organizationId: a.id,
    });
  });

  it("control: a logout the server refuses (503) keeps the session, the cache and the key, and says so in the sidebar", async () => {
    const { api, view } = await inAlpha();
    api.override("POST /auth/logout", () =>
      json(503, errorBody("temporarily_unavailable"), { "retry-after": "5" }),
    );
    const before = cached(view).length;
    await logOutFromMenu(view, api.account.name);
    const alert = await within(banner()).findByRole("alert");
    expect(alert.textContent).toContain("You are still logged in");
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expect(cached(view).length).toBe(before);
    expect(localStorage.getItem(LAST_ORGANIZATION_KEY)).not.toBeNull();
  });
});
