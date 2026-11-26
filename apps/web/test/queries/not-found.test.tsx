// @vitest-environment jsdom
import { act, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { organizationPage } from "../../src/navigation/paths.js";
import { LAST_ORGANIZATION_KEY } from "../../src/organizations/last-used.js";
import { queryKeys } from "../../src/queries/keys.js";
import { markJoined, markLeft } from "../../src/queries/query-client.js";
import { findPage, pathOf, renderApp } from "../support/app.js";
import { json } from "../support/fake-api.js";
import { clearStorageAfterEach, held, notFound, signedInApi } from "../support/organizations.js";
import { FORM_FLOW_TIMEOUT_MS } from "../support/timeouts.js";

// The 404 rule of the query layer (orgs-and-invites stop 6a; D12 "the cache cleared ... on a 404", as the owner decided it, note N373):
// on a 404 from any organization route, GET …/membership is asked ONCE; a 404 there means the membership is gone (the WHOLE cache is
// cleared and the page goes to the chooser), a 200 means only the item was missing (the cache is kept).
//
// The mutation proofs named in the owner's decision: "clear on every 404" turns the first test red (the cache is kept on a 200), and
// "never clear" turns the second red (the cache is cleared on a 404).

clearStorageAfterEach();

/** A signed-in account in two organizations, with B's settings already in the cache, now on A's settings. */
async function onSettingsOfA() {
  const api = signedInApi();
  const a = api.addOrganization("Alpha Works", "owner");
  const b = api.addOrganization("Beta Labs", "owner");
  const view = renderApp(organizationPage(b.id, "settings"), api);
  await findPage("Settings");
  await waitFor(() =>
    expect(view.queryClient.getQueryData(queryKeys.settings(api.account.id, b.id))).toEqual({
      name: "Beta Labs",
    }),
  );
  await act(() => view.router.navigate(organizationPage(a.id, "settings")));
  await waitFor(() =>
    expect(view.queryClient.getQueryData(queryKeys.settings(api.account.id, a.id))).toEqual({
      name: "Alpha Works",
    }),
  );
  return { api, a, b, view, user: api.account.id };
}

const membershipRequests = (api: ReturnType<typeof signedInApi>, id: string) =>
  api.to(`GET /api/organizations/${id}/membership`).length;

describe("a 404 from an organization route", () => {
  it("membership answers 200: only the item was missing, the cache is KEPT and the screen shows its own error", async () => {
    const { api, a, b, view, user } = await onSettingsOfA();
    api.override(`GET /organizations/${a.id}/settings`, notFound);
    const before = membershipRequests(api, a.id);

    await act(() => view.queryClient.refetchQueries({ queryKey: queryKeys.settings(user, a.id) }));
    await waitFor(() => expect(membershipRequests(api, a.id)).toBe(before + 1));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("This is not available.");

    // Kept: B's settings and A's membership are still there, and the page did not move.
    expect(view.queryClient.getQueryData(queryKeys.settings(user, b.id))).toEqual({
      name: "Beta Labs",
    });
    expect(view.queryClient.getQueryData(queryKeys.membership(user, a.id))).toBeDefined();
    expect(pathOf(view.router)).toBe(organizationPage(a.id, "settings"));
  });

  it(
    "membership answers 404: the membership is gone, the WHOLE cache is cleared, the remembered organization is forgotten, and the chooser says so",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, b, view, user } = await onSettingsOfA();
      expect(JSON.parse(localStorage.getItem(LAST_ORGANIZATION_KEY)!)).toEqual({
        userId: user,
        organizationId: a.id,
      });
      // Control first: the cache holds B's data, so a clear is observable.
      expect(view.queryClient.getQueryData(queryKeys.settings(user, b.id))).toBeDefined();
      a.role = null; // removed from A by someone else: the fake now answers the one 404 for every A route
      const before = membershipRequests(api, a.id);

      await act(() =>
        view.queryClient.refetchQueries({ queryKey: queryKeys.settings(user, a.id) }),
      );
      await findPage("Choose an organization");
      expect(membershipRequests(api, a.id)).toBe(before + 1);
      expect(pathOf(view.router)).toBe("/organizations");
      expect(screen.getByRole("status").textContent).toContain(
        "That organization is not available.",
      );
      // Cleared: nothing of A or B is left; the chooser's own list was asked again and holds only B.
      expect(view.queryClient.getQueryData(queryKeys.settings(user, b.id))).toBeUndefined();
      expect(view.queryClient.getQueryData(queryKeys.settings(user, a.id))).toBeUndefined();
      expect(view.queryClient.getQueryData(queryKeys.membership(user, a.id))).toBeUndefined();
      expect(screen.getByRole("link", { name: "Beta Labs" })).toBeTruthy();
      expect(screen.queryByRole("link", { name: "Alpha Works" })).toBeNull();
      expect(localStorage.getItem(LAST_ORGANIZATION_KEY)).toBeNull();
    },
  );

  it(
    "two 404s at the same time (a refetch and a rename) ask the membership ONCE",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, view, user } = await onSettingsOfA();
      a.role = null;
      const probe = held();
      api.override(`GET /organizations/${a.id}/membership`, probe.handler);

      await view.user.clear(screen.getByLabelText(/^Organization name/));
      await view.user.type(screen.getByLabelText(/^Organization name/), "Renamed");
      await view.user.click(screen.getByRole("button", { name: "Save name" }));
      await waitFor(() =>
        expect(api.to(`PATCH /api/organizations/${a.id}/settings`)).toHaveLength(1),
      );
      void view.queryClient.refetchQueries({ queryKey: queryKeys.settings(user, a.id) });
      await waitFor(() => expect(probe.waiting).toBe(1));
      // Both 404s have arrived and are waiting for the same answer; give any second probe a chance to start.
      await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(probe.waiting).toBe(1);

      await act(async () => probe.release(notFound));
      await findPage("Choose an organization");
    },
  );

  it("the membership query's OWN 404 is the answer: no second request, and the chooser", async () => {
    const { api, a, view, user } = await onSettingsOfA();
    a.role = null;
    const before = membershipRequests(api, a.id);
    await act(() =>
      view.queryClient.refetchQueries({ queryKey: queryKeys.membership(user, a.id) }),
    );
    await findPage("Choose an organization");
    expect(membershipRequests(api, a.id)).toBe(before + 1);
  });

  it("an organization the person just LEFT is not asked again: its queries removed and its layout rendered once more, no request is sent (note N393)", async () => {
    // The race of note N393, forced with no timing: leaving removes the organization's queries while its layout may still be mounted.
    const { api, a, view, user } = await onSettingsOfA();
    a.role = null;
    const before = api.requests.length;
    markLeft(view.queryClient, user, a.id);
    view.queryClient.removeQueries({ queryKey: queryKeys.organization(user, a.id) });
    await act(() => view.router.navigate(organizationPage(a.id)));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(
      api.requests.slice(before).filter((r) => r.path.includes(`/organizations/${a.id}/`)),
    ).toEqual([]);
    expect(screen.queryByRole("heading", { level: 1, name: "Choose an organization" })).toBeNull();
  });

  it(
    "an organization the person just LEFT: a 404 from it (here a rename) is the expected answer and is ignored (no probe, no clear, no chooser); control: after joining again it follows the rule",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, b, view, user } = await onSettingsOfA();
      a.role = null;
      markLeft(view.queryClient, user, a.id);
      const probes = membershipRequests(api, a.id);
      await view.user.clear(screen.getByLabelText(/^Organization name/));
      await view.user.type(screen.getByLabelText(/^Organization name/), "Renamed");
      await view.user.click(screen.getByRole("button", { name: "Save name" }));
      await waitFor(() =>
        expect(api.to(`PATCH /api/organizations/${a.id}/settings`)).toHaveLength(1),
      );
      await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(membershipRequests(api, a.id)).toBe(probes);
      expect(pathOf(view.router)).toBe(organizationPage(a.id, "settings"));
      expect(view.queryClient.getQueryData(queryKeys.settings(user, b.id))).toBeDefined();

      markJoined(view.queryClient, user, a.id);
      await view.user.click(screen.getByRole("button", { name: "Save name" }));
      await findPage("Choose an organization");
      expect(view.queryClient.getQueryData(queryKeys.settings(user, b.id))).toBeUndefined();
    },
  );

  it("control: a 404 outside any organization (no organization in the key) asks nothing and clears nothing", async () => {
    const { api, a, b, view, user } = await onSettingsOfA();
    api.override("GET /organizations", notFound);
    const before = membershipRequests(api, a.id) + membershipRequests(api, b.id);
    await act(() => view.queryClient.refetchQueries({ queryKey: queryKeys.myOrganizations(user) }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(membershipRequests(api, a.id) + membershipRequests(api, b.id)).toBe(before);
    expect(view.queryClient.getQueryData(queryKeys.settings(user, b.id))).toBeDefined();
  });

  it("control: a 500 from an organization route asks nothing and clears nothing", async () => {
    const { api, a, b, view, user } = await onSettingsOfA();
    api.override(`GET /organizations/${a.id}/settings`, () =>
      json(500, { error: { code: "internal_error", message: "x" }, requestId: "r" }),
    );
    const before = membershipRequests(api, a.id);
    await act(() => view.queryClient.refetchQueries({ queryKey: queryKeys.settings(user, a.id) }));
    await screen.findByRole("alert");
    expect(membershipRequests(api, a.id)).toBe(before);
    expect(view.queryClient.getQueryData(queryKeys.settings(user, b.id))).toBeDefined();
  });
});
