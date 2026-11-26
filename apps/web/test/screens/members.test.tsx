// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { organizationPage } from "../../src/navigation/paths.js";
import { LAST_OWNER_REASON } from "../../src/screens/organization-members.js";
import { findPage, pathOf, renderApp } from "../support/app.js";
import { clearStorageAfterEach, signedInApi } from "../support/organizations.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";
import { FORM_FLOW_TIMEOUT_MS } from "../support/timeouts.js";

// The members screen (orgs-and-invites stop 6b; the owner's decision N380, option A). The screen shows what the server sent: the fake API
// builds the list with the REAL memberListView of packages/shared, so a row's label, address and actions are the server's. The cases of
// the landing row "The permission-gated display tests", each with the server's refusal beside it in
// packages/db/test/api-organization-routes.test.ts:
//   hidden    a row the caller can never act on shows no Select and no Remove      server: "an admin acting on an admin ... each 403"
//             (and "an admin removing an owner: 403")
//   disabled  Leave for the only owner, with its reason                          server: "the only owner leaving: 409 last_owner"
//   hidden    the address without member:read_email                             server: the D13 test of GET …/members
// The mutation proofs named in the brief: emails shown without the permission, Leave enabled for the last owner, Remove shown on a row the
// caller cannot act on.

clearStorageAfterEach();

const list = () => screen.getByRole("list", { name: "Members" });
const rowOf = (name: string) =>
  within(list())
    .getAllByRole("listitem")
    .find((item) => item.textContent?.includes(name))!;

async function asRole(role: "owner" | "admin" | "member" | "viewer") {
  const api = signedInApi();
  const a = api.addOrganization("Alpha Works", role);
  const owner = role === "owner" ? null : api.addMember(a, "Olive Owner", "owner");
  const admin = api.addMember(a, "Adam Admin", "admin");
  const member = api.addMember(a, "Mia Member", "member");
  const viewer = api.addMember(a, "Vic Viewer", "viewer");
  const view = renderApp(organizationPage(a.id, "members"), api);
  await findPage("Members");
  await screen.findByRole("list", { name: "Members" });
  return { api, a, owner, admin, member, viewer, view };
}

describe("the members screen", () => {
  it("as the owner: every member with the role's label and the address; a Select on every row; Remove on every other row; Leave disabled WITH its reason (the only owner)", async () => {
    const { api, admin, member } = await asRole("owner");
    expect(within(rowOf(member.name)).getByText(member.email)).toBeTruthy();
    expect(
      within(rowOf(admin.name)).getByRole("button", { name: /Role of Adam Admin/ }),
    ).toBeTruthy();
    expect(
      within(rowOf(member.name)).getByRole("button", { name: `Remove ${member.name}` }),
    ).toBeTruthy();
    const own = rowOf(`${api.account.name} (you)`);
    expect(within(own).queryByRole("button", { name: `Remove ${api.account.name}` })).toBeNull();
    const leave = within(own).getByRole("button", { name: "Leave the organization" });
    expect((leave as HTMLButtonElement).disabled).toBe(true);
    const reason = within(own).getByText(LAST_OWNER_REASON);
    expect(leave.getAttribute("aria-describedby")).toContain(reason.id);
    await expectAccessibleScreen();
  });

  it("as the owner, the role Select offers exactly the four roles the server sent, starting on the member's role", async () => {
    const { member, view } = await asRole("owner");
    const select = within(rowOf(member.name)).getByRole("button", { name: /Role of Mia Member/ });
    expect(select.textContent).toContain("Member");
    await view.user.click(select);
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "Owner",
      "Admin",
      "Member",
      "Viewer",
    ]);
  });

  it("as an admin: NO controls on the owner's and an admin's rows (hidden, not disabled); a member's row offers only Member and Viewer", async () => {
    const { owner, admin, member, view } = await asRole("admin");
    for (const name of [owner!.name, admin.name]) {
      const row = rowOf(name);
      expect(within(row).queryAllByRole("button")).toEqual([]);
      expect(within(row).getByText(/^Role: /).textContent).toMatch(/Owner|Admin/);
    }
    // Before the Select opens: while its popover is open, React Aria hides the rest of the page from assistive technology.
    expect(
      within(rowOf(member.name)).getByRole("button", { name: `Remove ${member.name}` }),
    ).toBeTruthy();
    await view.user.click(
      within(rowOf(member.name)).getByRole("button", { name: /Role of Mia Member/ }),
    );
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual([
      "Member",
      "Viewer",
    ]);
  });

  it("as a viewer: no address anywhere, no control on any row, and Leave allowed (it opens a confirmation)", async () => {
    const { api, member, view } = await asRole("viewer");
    expect(screen.queryByText(member.email)).toBeNull();
    expect(document.body.innerHTML).not.toContain("@example.test");
    for (const name of [member.name, "Olive Owner", "Adam Admin"]) {
      expect(within(rowOf(name)).queryAllByRole("button")).toEqual([]);
    }
    const leave = within(rowOf(`${api.account.name} (you)`)).getByRole("button", {
      name: "Leave the organization",
    });
    expect((leave as HTMLButtonElement).disabled).toBe(false);
    await view.user.click(leave);
    const dialog = await screen.findByRole("alertdialog");
    await waitFor(() =>
      expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" })),
    );
    await expectAccessibleScreen(document.body, dialog);
  });

  it("control: the owner's screen DOES show the addresses and the controls the viewer's hides (the same component, other data)", async () => {
    const { member } = await asRole("owner");
    expect(screen.getByText(member.email)).toBeTruthy();
    expect(within(rowOf(member.name)).getAllByRole("button").length).toBeGreaterThan(0);
  });
});

describe("changes, their answers, and the cache", () => {
  it("a role change sends the id the server offered as { role }, says so, and asks the member list again (not the membership)", async () => {
    const { api, a, member, view } = await asRole("owner");
    const listsBefore = api.to(`GET /api/organizations/${a.id}/members`).length;
    const membershipBefore = api.to(`GET /api/organizations/${a.id}/membership`).length;
    await view.user.click(
      within(rowOf(member.name)).getByRole("button", { name: /Role of Mia Member/ }),
    );
    await view.user.click(await screen.findByRole("option", { name: "Viewer" }));
    const done = await screen.findByText(`The role of ${member.name} is changed.`);
    await waitFor(() => expect(document.activeElement).toBe(done.closest('[role="status"]')));
    const sent = api.to(`PATCH /api/organizations/${a.id}/members/${member.userId}`);
    expect(sent.map((r) => r.body)).toEqual([{ role: "viewer" }]);
    expect(sent[0]!.headers["x-csrf-token"]).toBe(api.csrfToken);
    await waitFor(() =>
      expect(api.to(`GET /api/organizations/${a.id}/members`).length).toBe(listsBefore + 1),
    );
    expect(api.to(`GET /api/organizations/${a.id}/membership`).length).toBe(membershipBefore);
    await waitFor(() =>
      expect(
        within(rowOf(member.name)).getByRole("button", { name: /Role of/ }).textContent,
      ).toContain("Viewer"),
    );
  });

  it(
    "the only owner demoting themselves: the 409 last_owner in words, focused, and the Select goes back to Owner",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, view } = await asRole("owner");
      const own = () => rowOf(`${api.account.name} (you)`);
      await view.user.click(within(own()).getByRole("button", { name: /Role of/ }));
      await view.user.click(await screen.findByRole("option", { name: "Admin" }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain(
        "The organization must keep at least one owner. Make another member an owner first.",
      );
      await waitFor(() => expect(document.activeElement).toBe(alert));
      await waitFor(() =>
        expect(within(own()).getByRole("button", { name: /Role of/ }).textContent).toContain(
          "Owner",
        ),
      );
    },
  );

  it("remove: a danger trigger, a confirmation that starts on Cancel and sends nothing until confirmed; then the list is asked again and the member is gone", async () => {
    const { api, a, member, view } = await asRole("owner");
    await view.user.click(
      within(rowOf(member.name)).getByRole("button", { name: `Remove ${member.name}` }),
    );
    const dialog = await screen.findByRole("alertdialog", { name: `Remove ${member.name}?` });
    await waitFor(() =>
      expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" })),
    );
    await view.user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(api.to(`DELETE /api/organizations/${a.id}/members/${member.userId}`)).toEqual([]);
    await view.user.click(
      within(rowOf(member.name)).getByRole("button", { name: `Remove ${member.name}` }),
    );
    const again = await screen.findByRole("alertdialog");
    await view.user.click(within(again).getByRole("button", { name: "Remove" }));
    await screen.findByText(`${member.name} is removed from the organization.`);
    expect(api.to(`DELETE /api/organizations/${a.id}/members/${member.userId}`)).toHaveLength(1);
    await waitFor(() => expect(screen.queryByText(member.email)).toBeNull());
  });

  it("leave (a viewer): DELETE …/membership, the organization leaves the person's list, and the landing", async () => {
    const { api, a, view } = await asRole("viewer");
    await view.user.click(screen.getByRole("button", { name: "Leave the organization" }));
    const dialog = await screen.findByRole("alertdialog");
    await view.user.click(within(dialog).getByRole("button", { name: "Leave" }));
    await findPage("Create an organization");
    expect(api.to(`DELETE /api/organizations/${a.id}/membership`)).toHaveLength(1);
    expect(pathOf(view.router)).toBe("/organizations/new");
    // The race found in stop 7's final run (note N393): nothing of the organization just left is asked again after the DELETE (a
    // refetch would get the 404 and the 404 rule would send the person to the chooser saying the organization "is not available"),
    // and nothing of it is left in the cache.
    const afterDelete = api.requests.slice(
      api.requests.findIndex((r) => r.method === "DELETE" && r.path.endsWith("/membership")) + 1,
    );
    expect(
      afterDelete.filter((r) => r.path.includes(`/organizations/${a.id}/`)).map((r) => r.path),
    ).toEqual([]);
    expect(screen.queryByText(/That organization is not available/)).toBeNull();
    // Nothing of it holds data (a disabled query object re-created by the layout may stay until garbage collection, empty and asking nothing).
    expect(
      view.queryClient
        .getQueryCache()
        .getAll()
        .filter((query) => query.queryKey.includes(a.id) && query.state.data !== undefined),
    ).toEqual([]);
  });

  it("control: a refused change (403: the role changed meanwhile) is said in words, and nothing is claimed done", async () => {
    const { api, a, member, view } = await asRole("owner");
    api.override(
      `PATCH /organizations/${a.id}/members/${member.userId}`,
      () =>
        new Response(
          JSON.stringify({ error: { code: "forbidden", message: "x" }, requestId: "r" }),
          {
            status: 403,
            headers: { "content-type": "application/json" },
          },
        ),
    );
    await view.user.click(
      within(rowOf(member.name)).getByRole("button", { name: /Role of Mia Member/ }),
    );
    await view.user.click(await screen.findByRole("option", { name: "Admin" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("was not changed");
    expect(screen.queryByText(`The role of ${member.name} is changed.`)).toBeNull();
  });
});
