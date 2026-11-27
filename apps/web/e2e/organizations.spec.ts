import type { Page } from "@playwright/test";
import {
  confirmedAccount,
  emailedLink,
  expect,
  logInThroughScreen,
  newPassword,
  test,
} from "./support/fixtures.js";
import { historyUrls, openLinkAndCheckScrub } from "./support/history.js";
import { newAddress } from "./support/mail.js";
import { createOrganization, inviteThroughScreen, title } from "./support/organizations.js";

// The organizations journey in a real browser (orgs-and-invites stop 7), against the real API, worker, database and Mailpit and the
// production build, as every spec of this suite: its own database, its own Mailpit messages, the evidence of a failed run kept.
//
// An owner signs up, creates an organization and invites an address; in a SECOND browser context the invitee opens the Mailpit link, sees
// only the organization's name and the role, registers, logs in and lands inside the organization; the owner changes the new member's role
// and removes them; the removed member's next request lands on the chooser. Checked on the way: the accept token leaves the address bar
// and every history entry before the page is used, and is in no request URL; the invited address appears on no page of the invitee's and
// only in the owner's own lists; a member has no Invite and no Settings at all (hidden, not disabled); the sole owner's Leave is disabled
// with its reason.

const INVITATION_SUBJECT = "You have been invited to a workspace";

/** The text a person can read on the page right now. */
const textOf = (page: Page) => page.evaluate(() => document.body.innerText);

test("the organizations journey: create, invite, the link in a second browser, register, join, change the role, remove, and the chooser", async ({
  page,
  browser,
  stack,
}) => {
  test.setTimeout(180_000);
  const owner = await confirmedAccount(stack, page.context().request);
  const organizationName = `Journey ${stack.runTag}`;
  const invitee = { name: "Ivy Invitee", email: newAddress(stack.runTag), password: newPassword() };

  await test.step("the owner logs in and creates an organization; as its only owner, Leave is disabled with its reason", async () => {
    await logInThroughScreen(page, owner);
    await createOrganization(page, organizationName);
    await page
      .getByRole("navigation", { name: "Organization" })
      .getByRole("link", { name: "Members" })
      .click();
    await expect(title(page, "Members")).toBeVisible();
    const leave = page.getByRole("button", { name: "Leave the organization" });
    await expect(leave).toBeDisabled();
    const reason = page.getByText(
      "You are the only owner. Make another member an owner before you leave.",
    );
    await expect(reason).toBeVisible();
    const reasonId = await reason.getAttribute("id");
    expect(await leave.getAttribute("aria-describedby")).toContain(reasonId ?? "missing");
  });

  await test.step("the owner invites the address as a Member; the owner's own list shows it", async () => {
    await inviteThroughScreen(page, invitee.email, "Member");
    const row = page
      .getByRole("list", { name: "Invitations" })
      .getByRole("listitem")
      .filter({ hasText: invitee.email });
    await expect(row).toContainText("Role: Member");
    // Until the job has sent the email, the invitation says so (`sent` is false); Pending once it is out (the step after the email).
    await expect(row).toContainText(/Not sent yet|Pending/);
  });

  const other = await browser.newContext();
  const guest = await other.newPage();
  const seen: string[] = [];
  const requests: string[] = [];
  other.on("request", (request) => requests.push(request.url()));

  const { link, token } = await emailedLink(
    stack,
    invitee.email,
    INVITATION_SUBJECT,
    "/invitations/accept",
  );

  await test.step("once the email is out, the owner's list says Pending", async () => {
    await page.reload();
    const row = page
      .getByRole("list", { name: "Invitations" })
      .getByRole("listitem")
      .filter({ hasText: invitee.email });
    await expect(row).toContainText("Pending");
  });

  await test.step("in a second browser, the link: the token leaves the address bar and the history; the preview shows the name and the role only", async () => {
    await openLinkAndCheckScrub(guest, stack, link, token, "/invitations/accept");
    await expect(title(guest, `Join ${organizationName}`)).toBeVisible();
    await expect(
      guest.getByText(`You are invited to join ${organizationName} as Member.`, { exact: false }),
    ).toBeVisible();
    seen.push(await textOf(guest));
  });

  await test.step("the invitee registers, logs in, and lands inside the organization", async () => {
    await guest.getByLabel(/^Name/).fill(invitee.name);
    await guest.getByLabel(/^Password/).fill(invitee.password);
    await guest.getByRole("button", { name: "Create account and join" }).click();
    await expect(title(guest, "Log in")).toBeVisible();
    await expect(
      guest.getByText("Your account is ready and you have joined the organization."),
    ).toBeVisible();
    seen.push(await textOf(guest));
    await guest.getByLabel(/^Email/).fill(invitee.email);
    await guest.getByLabel(/^Password/).fill(invitee.password);
    await guest.getByRole("button", { name: "Log in" }).click();
    await expect(title(guest, organizationName)).toBeVisible();
    expect(new URL(guest.url()).pathname).toMatch(/^\/organizations\/[0-9a-f-]{36}$/);
    seen.push(await textOf(guest));
  });

  await test.step("as a member: no Invitations and no Settings anywhere (hidden, not disabled); the member list shows no address", async () => {
    const nav = guest.getByRole("navigation", { name: "Organization" });
    await expect(nav.getByRole("link", { name: "Members" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Invitations" })).toHaveCount(0);
    await expect(nav.getByRole("link", { name: "Settings" })).toHaveCount(0);
    await expect(guest.getByRole("button", { name: "Invite someone" })).toHaveCount(0);
    await nav.getByRole("link", { name: "Members" }).click();
    await expect(title(guest, "Members")).toBeVisible();
    await expect(guest.getByRole("list", { name: "Members" }).getByRole("listitem")).toHaveCount(2);
    // No control on any row but the member's own Leave.
    await expect(guest.getByRole("button", { name: /^Remove / })).toHaveCount(0);
    await expect(guest.getByRole("button", { name: /^Role of / })).toHaveCount(0);
    seen.push(await textOf(guest));
    // By their addresses, the two pages say why and offer nothing.
    const organizationPath = new URL(guest.url()).pathname.replace(/\/members$/, "");
    await guest.goto(`${organizationPath}/invitations`);
    await expect(title(guest, "Invitations")).toBeVisible();
    await expect(guest.getByRole("button", { name: "Invite someone" })).toHaveCount(0);
    await guest.goto(`${organizationPath}/settings`);
    await expect(title(guest, "Settings")).toBeVisible();
    await expect(guest.getByLabel(/^Organization name/)).toHaveCount(0);
    seen.push(await textOf(guest));
    await guest.goto(organizationPath);
    await expect(title(guest, organizationName)).toBeVisible();
  });

  await test.step("the owner sees the new member with the address, changes the role to Viewer, then removes them", async () => {
    await page
      .getByRole("navigation", { name: "Organization" })
      .getByRole("link", { name: "Members" })
      .click();
    await expect(title(page, "Members")).toBeVisible();
    const row = page
      .getByRole("list", { name: "Members" })
      .getByRole("listitem")
      .filter({ hasText: invitee.name });
    await expect(row).toContainText(invitee.email);
    await row.getByRole("button", { name: `Role of ${invitee.name}` }).click();
    await page.getByRole("option", { name: "Viewer" }).click();
    await expect(page.getByText(`The role of ${invitee.name} is changed.`)).toBeVisible();
    await page.getByRole("button", { name: `Remove ${invitee.name}` }).click();
    const dialog = page.getByRole("alertdialog", { name: `Remove ${invitee.name}?` });
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await dialog.getByRole("button", { name: "Remove" }).click();
    await expect(page.getByText(`${invitee.name} is removed from the organization.`)).toBeVisible();
    await expect(page.getByRole("list", { name: "Members" }).getByRole("listitem")).toHaveCount(1);
  });

  await test.step("the removed member's next request lands on the chooser, which says the organization is not available", async () => {
    await guest
      .getByRole("navigation", { name: "Organization" })
      .getByRole("link", { name: "Members" })
      .click();
    await expect(title(guest, "Choose an organization")).toBeVisible();
    await expect(
      guest.getByText("That organization is not available.", { exact: false }),
    ).toBeVisible();
    await expect(guest.getByRole("link", { name: organizationName })).toHaveCount(0);
    seen.push(await textOf(guest));
  });

  await test.step("the invited address was on no page the invitee saw, and the token in no request URL and no history entry", async () => {
    for (const text of seen) expect(text).not.toContain(invitee.email);
    expect(requests.filter((url) => url.includes(token))).toEqual([]);
    const history = await historyUrls(guest);
    expect(history.some((url) => url.includes(token))).toBe(false);
  });

  await other.close();
});
