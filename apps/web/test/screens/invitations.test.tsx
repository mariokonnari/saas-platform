// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { organizationPage } from "../../src/navigation/paths.js";
import { NO_INVITATIONS_ACCESS } from "../../src/screens/organization-invitations.js";
import { findPage, renderApp } from "../support/app.js";
import { clearStorageAfterEach, signedInApi } from "../support/organizations.js";
import { expectAccessibleScreen } from "../support/screen-checks.js";
import { FORM_FLOW_TIMEOUT_MS } from "../support/timeouts.js";

// The invitations screen (orgs-and-invites stop 6b; the owner's decision N380). The fake API answers with the REAL invitationView and
// membershipView, so `canRevoke` and `invitableRoles` are the shared rules'. The hide-versus-disable cases, each with the server's
// refusal beside it (packages/db/test/api-organization-routes.test.ts):
//   hidden    the screen and its link without invitation:read                 server: "a member may not list (403)"
//   hidden    Revoke on an admin invitation for an admin                         server: "an admin revoking an ADMIN invitation: 403"
//   offered   only the roles the caller may invite, never Owner                  server: "owner role and an admin granting admin refused"
// The mutation proof named in the brief: Owner offered in the invite dialog.

clearStorageAfterEach();

const list = () => screen.getByRole("list", { name: "Invitations" });
const rowOf = (email: string) =>
  within(list())
    .getAllByRole("listitem")
    .find((item) => item.textContent?.includes(email))!;

async function onInvitations(role: "owner" | "admin" | "member" | "viewer") {
  const api = signedInApi();
  const a = api.addOrganization("Alpha Works", role);
  const pending = api.addInvitation(a, { email: "pat.pending@example.test", role: "member" });
  const expired = api.addInvitation(a, {
    email: "eve.expired@example.test",
    role: "viewer",
    expired: true,
  });
  const unsent = api.addInvitation(a, {
    email: "nat.notsent@example.test",
    role: "admin",
    sent: false,
  });
  const view = renderApp(organizationPage(a.id, "invitations"), api);
  await findPage("Invitations");
  return { api, a, pending, expired, unsent, view };
}

async function openInvite(view: Awaited<ReturnType<typeof onInvitations>>["view"]) {
  await view.user.click(screen.getByRole("button", { name: "Invite someone" }));
  return screen.findByRole("dialog", { name: "Invite someone" });
}

describe("the invitations screen", () => {
  it("as the owner: each invitation with its address, role label and state in words (Pending, Expired, Not sent), and Revoke on each", async () => {
    const { pending, expired, unsent } = await onInvitations("owner");
    await screen.findByRole("list", { name: "Invitations" });
    expect(rowOf(pending.email).textContent).toContain("Role: Member");
    expect(within(rowOf(pending.email)).getByText("Pending")).toBeTruthy();
    expect(
      within(rowOf(expired.email)).getByText("Expired", { selector: "span.rounded-pill, span" }),
    ).toBeTruthy();
    // Not sent yet: true both a moment after any invitation and when the inviter can no longer invite (D15), which the API does not tell
    // apart; the words claim neither case alone (note N388).
    expect(within(rowOf(unsent.email)).getByText("Not sent yet")).toBeTruthy();
    expect(rowOf(unsent.email).textContent).toContain("If it never arrives");
    expect(rowOf(unsent.email).textContent).not.toContain("can no longer invite.");
    for (const email of [pending.email, expired.email, unsent.email]) {
      expect(
        within(rowOf(email)).getByRole("button", { name: `Revoke the invitation to ${email}` }),
      ).toBeTruthy();
    }
    await expectAccessibleScreen();
  });

  it("as an admin: no Revoke on the ADMIN invitation (hidden), Revoke on the member's", async () => {
    const { pending, unsent } = await onInvitations("admin");
    await screen.findByRole("list", { name: "Invitations" });
    expect(within(rowOf(unsent.email)).queryAllByRole("button")).toEqual([]);
    expect(
      within(rowOf(pending.email)).getByRole("button", {
        name: `Revoke the invitation to ${pending.email}`,
      }),
    ).toBeTruthy();
  });

  it("the invite dialog offers exactly the roles the server sent: Admin, Member, Viewer for the owner; never Owner", async () => {
    const { view } = await onInvitations("owner");
    const dialog = await openInvite(view);
    await view.user.click(within(dialog).getByRole("button", { name: /Role/ }));
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual([
      "Admin",
      "Member",
      "Viewer",
    ]);
  });

  it("control: for an admin the same dialog offers only Member and Viewer, starting on the least powerful", async () => {
    const { view } = await onInvitations("admin");
    const dialog = await openInvite(view);
    const select = within(dialog).getByRole("button", { name: /Role/ });
    expect(select.textContent).toContain("Viewer");
    await view.user.click(select);
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual([
      "Member",
      "Viewer",
    ]);
  });

  it(
    "invite: the address and the chosen role are sent; the dialog closes, the result is said, and the invitation list is asked again",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, view } = await onInvitations("owner");
      const before = api.to(`GET /api/organizations/${a.id}/invitations`).length;
      const dialog = await openInvite(view);
      await expectAccessibleScreen(document.body, dialog);
      await view.user.type(within(dialog).getByLabelText(/^Email/), "new.person@example.test");
      await view.user.click(within(dialog).getByRole("button", { name: /Role/ }));
      await view.user.click(await screen.findByRole("option", { name: "Member" }));
      await view.user.click(within(dialog).getByRole("button", { name: "Send invitation" }));
      await screen.findByText("An invitation is on its way to new.person@example.test.");
      expect(screen.queryByRole("dialog")).toBeNull();
      const sent = api.to(`POST /api/organizations/${a.id}/invitations`);
      expect(sent.map((r) => r.body)).toEqual([
        { email: "new.person@example.test", role: "member" },
      ]);
      await waitFor(() =>
        expect(api.to(`GET /api/organizations/${a.id}/invitations`).length).toBe(before + 1),
      );
      await waitFor(() => expect(rowOf("new.person@example.test")).toBeTruthy());
    },
  );

  it(
    "the 409s in words INSIDE the dialog, which stays open: already invited, and already a member",
    { timeout: FORM_FLOW_TIMEOUT_MS },
    async () => {
      const { api, a, pending, view } = await onInvitations("owner");
      const colleague = api.addMember(a, "Cara Colleague", "member");
      const dialog = await openInvite(view);
      await view.user.type(within(dialog).getByLabelText(/^Email/), pending.email);
      await view.user.click(within(dialog).getByRole("button", { name: "Send invitation" }));
      const first = await within(dialog).findByRole("alert");
      expect(first.textContent).toContain("An invitation to this address is already waiting.");
      await waitFor(() => expect(document.activeElement).toBe(first));
      await view.user.clear(within(dialog).getByLabelText(/^Email/));
      await view.user.type(within(dialog).getByLabelText(/^Email/), colleague.email);
      await view.user.click(within(dialog).getByRole("button", { name: "Send invitation" }));
      await waitFor(() =>
        expect(within(dialog).getByRole("alert").textContent).toContain(
          "This person is already a member of the organization.",
        ),
      );
      expect(screen.getByRole("dialog", { name: "Invite someone" })).toBeTruthy();
    },
  );

  it("an empty address is refused on the field, focused, and nothing is sent", async () => {
    const { api, a, view } = await onInvitations("owner");
    const dialog = await openInvite(view);
    await view.user.click(within(dialog).getByRole("button", { name: "Send invitation" }));
    const field = within(dialog).getByLabelText(/^Email/);
    await waitFor(() => expect(field.getAttribute("aria-invalid")).toBe("true"));
    expect(document.activeElement).toBe(field);
    expect(api.to(`POST /api/organizations/${a.id}/invitations`)).toEqual([]);
  });

  it("revoke: a confirmation that starts on Cancel; confirmed, the DELETE, the result, and the list asked again", async () => {
    const { api, a, pending, view } = await onInvitations("owner");
    await screen.findByRole("list", { name: "Invitations" });
    await view.user.click(
      within(rowOf(pending.email)).getByRole("button", {
        name: `Revoke the invitation to ${pending.email}`,
      }),
    );
    const dialog = await screen.findByRole("alertdialog", { name: "Revoke this invitation?" });
    await waitFor(() =>
      expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" })),
    );
    await view.user.click(within(dialog).getByRole("button", { name: "Revoke" }));
    await screen.findByText(
      `The invitation to ${pending.email} is revoked. Its link no longer works.`,
    );
    expect(api.to(`DELETE /api/organizations/${a.id}/invitations/${pending.id}`)).toHaveLength(1);
    await waitFor(() => expect(screen.queryByText(pending.email, { selector: "span" })).toBeNull());
  });

  it("an empty list shows its empty state", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "owner");
    renderApp(organizationPage(a.id, "invitations"), api);
    expect(await screen.findByRole("heading", { name: "No invitations waiting" })).toBeTruthy();
    await expectAccessibleScreen();
  });
});

describe("without invitation:read", () => {
  it("a viewer has no Invitations link, and by its address a sentence and NO request", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "viewer");
    renderApp(organizationPage(a.id, "invitations"), api);
    await findPage("Invitations");
    expect(screen.getByRole("status").textContent).toBe(NO_INVITATIONS_ACCESS);
    const nav = screen.getByRole("navigation", { name: "Organization" });
    expect(within(nav).queryByRole("link", { name: "Invitations" })).toBeNull();
    expect(api.to(`GET /api/organizations/${a.id}/invitations`)).toEqual([]);
    expect(screen.queryByRole("button", { name: "Invite someone" })).toBeNull();
  });

  it("control: an admin has the link (the same shell, other permissions)", async () => {
    const api = signedInApi();
    const a = api.addOrganization("Alpha Works", "admin");
    renderApp(organizationPage(a.id), api);
    await findPage("Alpha Works");
    const nav = screen.getByRole("navigation", { name: "Organization" });
    expect(within(nav).getByRole("link", { name: "Invitations" })).toBeTruthy();
  });
});
