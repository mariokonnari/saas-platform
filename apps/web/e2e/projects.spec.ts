import type { Page } from "@playwright/test";
import { claimPooledAccount, expect, test } from "./support/fixtures.js";
import { title } from "./support/organizations.js";
import {
  joinThroughApi,
  organizationThroughApi,
  projectThroughApi,
  signedInPerson,
} from "./support/team.js";

// The projects journey in a real browser (projects stop 6; ADR 0015), against the real API, worker, database and Mailpit and the production
// build. Three people, each a pooled account in a browser of their own; the team (the organization, the two invitations accepted, the
// admin's project, and fifty projects of the owner so that the audit log needs "Load more") is set up THROUGH THE API, and only the steps
// under test are on screen:
//   a member creates a project, and on the admin's project sees no rename and no delete (hidden, not disabled: the server's canRename);
//   the admin renames the member's project and deletes it (an alert dialog that starts on Cancel), and the list no longer has it;
//   the owner opens the audit log: the events in words, the deleted project as "A deleted project" on all three of its rows (the log keeps
//   ids only, D4 = B), filters by action (the filter in the address) and uses Load more (the next page with the cursor AND the filter);
//   the member has no Audit log entry, and by its address the page says so.

const BULK = 50;
const auditTable = (page: Page) => page.getByRole("table", { name: "Audit events, newest first" });
/** The data rows of the audit table (the first row is the header). */
const auditRows = (page: Page) => auditTable(page).locator("tbody tr");

test("the projects journey: a member creates, the admin renames and deletes, the owner reads the audit log, filters and loads more; a member has no audit log", async ({
  browser,
  stack,
  account: ownerAccount,
}, testInfo) => {
  test.setTimeout(240_000);
  const owner = await signedInPerson(browser, stack, ownerAccount);
  const admin = await signedInPerson(
    browser,
    stack,
    claimPooledAccount(stack, testInfo, "the admin"),
  );
  const member = await signedInPerson(
    browser,
    stack,
    claimPooledAccount(stack, testInfo, "the member"),
  );
  const organizationName = `Projects ${stack.runTag}`;
  const memberProject = "Member notes";
  const renamed = "Member notes, reviewed";
  let organizationId = "";

  await test.step("the team, through the API: the organization, an admin and a member who accepted, the admin's project, fifty of the owner's", async () => {
    organizationId = await organizationThroughApi(stack, owner, organizationName);
    await joinThroughApi(stack, owner, organizationId, admin, "admin");
    await joinThroughApi(stack, owner, organizationId, member, "member");
    await projectThroughApi(stack, admin, organizationId, "Admin plan");
    for (let n = 1; n <= BULK; n += 1)
      await projectThroughApi(stack, owner, organizationId, `Bulk ${String(n).padStart(2, "0")}`);
  });
  const overview = `/organizations/${organizationId}`;

  await test.step("the member creates a project on screen; it carries Created by you", async () => {
    const page = member.page;
    await page.goto(overview);
    await expect(title(page, organizationName)).toBeVisible();
    await page.getByRole("button", { name: "New project" }).click();
    const dialog = page.getByRole("dialog", { name: "New project" });
    await dialog.getByLabel(/^Project name/).fill(memberProject);
    await dialog.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByText(`The project ${memberProject} is created.`)).toBeVisible();
    const row = page
      .getByRole("table", { name: "Projects" })
      .getByRole("row")
      .filter({
        has: page.getByRole("link", { name: memberProject, exact: true }),
      });
    await expect(row).toContainText("Created by you");
  });

  await test.step("on the admin's project the member sees the name as text: no rename field, no Save, no Delete", async () => {
    const page = member.page;
    await page.getByRole("link", { name: "Admin plan", exact: true }).click();
    await expect(title(page, "Admin plan")).toBeVisible();
    await expect(page.getByLabel(/^Project name/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Save name" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Delete this project" })).toHaveCount(0);
  });

  await test.step("the admin renames the member's project, then deletes it behind a dialog that starts on Cancel", async () => {
    const page = admin.page;
    await page.goto(overview);
    await expect(title(page, organizationName)).toBeVisible();
    await page.getByRole("link", { name: memberProject, exact: true }).click();
    await expect(title(page, memberProject)).toBeVisible();
    await page.getByLabel(/^Project name/).fill(renamed);
    await page.getByRole("button", { name: "Save name" }).click();
    await expect(page.getByText("The project is renamed.")).toBeVisible();
    await expect(title(page, renamed)).toBeVisible();
    await page.getByRole("button", { name: "Delete this project" }).click();
    const dialog = page.getByRole("alertdialog", { name: "Delete this project?" });
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await dialog.getByRole("button", { name: "Delete project" }).click();
    await expect(title(page, organizationName)).toBeVisible();
    await expect(page.getByText(`The project ${renamed} is deleted.`)).toBeVisible();
    await expect(page.getByRole("link", { name: renamed, exact: true })).toHaveCount(0);
  });

  await test.step("the owner opens the audit log: the newest events in words, the deleted project as 'A deleted project' on all three of its rows", async () => {
    const page = owner.page;
    await page.goto(overview);
    await expect(title(page, organizationName)).toBeVisible();
    await page
      .getByRole("navigation", { name: "Organization" })
      .getByRole("link", { name: "Audit log" })
      .click();
    await expect(title(page, "Audit log")).toBeVisible();
    await expect(auditRows(page)).toHaveCount(50);
    const top = auditRows(page);
    await expect(top.nth(0)).toContainText(admin.account.email);
    await expect(top.nth(0)).toContainText("Project deleted");
    await expect(top.nth(0)).toContainText("A deleted project");
    await expect(top.nth(1)).toContainText(admin.account.email);
    await expect(top.nth(1)).toContainText("Project renamed");
    await expect(top.nth(1)).toContainText("A deleted project");
    await expect(top.nth(2)).toContainText(member.account.email);
    await expect(top.nth(2)).toContainText("Project created");
    await expect(top.nth(2)).toContainText("A deleted project");
    // A project that still exists is named by its current name; no cell of the page says "expired" for these live people.
    await expect(top.nth(3)).toContainText(`Bulk ${String(BULK).padStart(2, "0")}`);
    await expect(auditTable(page)).not.toContainText("Details expired");
    await expect(
      page.getByText("Newer events appear when you refresh.", { exact: false }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Load more" })).toBeVisible();
  });

  await test.step("the owner filters by Project created (in the address), and Load more brings the older ones with the filter", async () => {
    const page = owner.page;
    const form = page.getByRole("form", { name: "Filters" });
    // A Select's trigger is named by its value, then its label ("Any action Action").
    await form.getByRole("button", { name: /Action$/ }).click();
    await page.getByRole("option", { name: "Project created", exact: true }).click();
    const firstPage = page.waitForResponse(
      (answer) =>
        answer
          .url()
          .includes(`/api/organizations/${organizationId}/audit-events?action=project.created`) &&
        !answer.url().includes("cursor="),
    );
    await page.getByRole("button", { name: "Apply filters" }).click();
    await firstPage;
    await expect(page).toHaveURL(/\/audit\?action=project\.created$/);
    await expect(auditRows(page)).toHaveCount(50);
    const next = page.waitForResponse(
      (answer) =>
        answer.url().includes("action=project.created") && answer.url().includes("cursor="),
    );
    await page.getByRole("button", { name: "Load more" }).click();
    expect((await next).status()).toBe(200);
    // Fifty of the owner's, the admin's and the member's: fifty-two creations, every one shown once.
    await expect(auditRows(page)).toHaveCount(BULK + 2);
    await expect(page.getByText("That is the oldest event.")).toBeFocused();
    for (const text of await auditRows(page).allInnerTexts())
      expect(text).toContain("Project created");
  });

  await test.step("the member has no Audit log entry, and by its address the page says so and shows no event", async () => {
    const page = member.page;
    await page.goto(overview);
    await expect(title(page, organizationName)).toBeVisible();
    const nav = page.getByRole("navigation", { name: "Organization" });
    await expect(nav.getByRole("link", { name: "Members" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Audit log" })).toHaveCount(0);
    const asked: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/audit-events")) asked.push(request.url());
    });
    await page.goto(`${overview}/audit`);
    await expect(title(page, "Audit log")).toBeVisible();
    await expect(
      page.getByText("Your role in this organization does not include its audit log.", {
        exact: false,
      }),
    ).toBeVisible();
    await expect(page.getByRole("table")).toHaveCount(0);
    expect(asked).toEqual([]);
  });

  for (const person of [owner, admin, member]) await person.context.close();
});
