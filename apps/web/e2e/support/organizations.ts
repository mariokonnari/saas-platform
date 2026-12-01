import type { Page } from "@playwright/test";
import { axeFindings, focusRingFindings, overflowFindings, undecidedReasons } from "./checks.js";
import { expect } from "./fixtures.js";

// Helpers for the organization screens in a real browser (orgs-and-invites stop 7): create an organization and invite someone through the
// screens, as a person does, and one check of a screen.

export const title = (page: Page, name: string | RegExp) =>
  page.getByRole("heading", { level: 1, name });

/** Creates an organization through the create page and waits for its first page. */
export async function createOrganization(page: Page, name: string): Promise<void> {
  await page.goto("/organizations/new");
  await expect(title(page, "Create an organization")).toBeVisible();
  await page.getByLabel(/^Organization name/).fill(name);
  await page.getByRole("button", { name: "Create organization" }).click();
  await expect(title(page, name)).toBeVisible();
}

/** Invites an address from the invitations screen with the role chosen in the dialog. */
export async function inviteThroughScreen(
  page: Page,
  email: string,
  roleLabel: "Admin" | "Member" | "Viewer",
): Promise<void> {
  await page
    .getByRole("navigation", { name: "Organization" })
    .getByRole("link", { name: "Invitations" })
    .click();
  await expect(title(page, "Invitations")).toBeVisible();
  await page.getByRole("button", { name: "Invite someone" }).click();
  const dialog = page.getByRole("dialog", { name: "Invite someone" });
  await dialog.getByLabel(/^Email/).fill(email);
  // The trigger is named by its value, then its label ("Viewer Role").
  await dialog.getByRole("button", { name: /Role$/ }).click();
  await page.getByRole("option", { name: roleLabel }).click();
  await dialog.getByRole("button", { name: "Send invitation" }).click();
  await expect(page.getByText(`An invitation is on its way to ${email}.`)).toBeVisible();
}

/**
 * Axe with colour contrast, the horizontal scroll and (unless a modal is open) a visible focus ring on every Tab stop. The undecided reasons
 * accepted are named by the caller, each a stated limit of the existing specs: `nonBmp` (a Select trigger's arrow glyph, an aria-hidden
 * symbol, as on /design) and, with a modal open, `bgOverlap` and `elmPartiallyObscuring` (the dialog's text over the page, as for the
 * log-out-everywhere dialog). Anything else undecided fails.
 */
export async function expectCleanScreen(
  page: Page,
  accepted: readonly string[] = [],
  options: { focusRing?: boolean } = {},
): Promise<void> {
  const axe = await axeFindings(page);
  expect(axe.colorContrastRan, "axe ran color-contrast").toBe(true);
  expect(axe.findings).toEqual([]);
  expect(
    undecidedReasons(axe.undecided).filter((reason) => !accepted.includes(reason)),
    `undecided elements: ${axe.undecided.join(" | ")}`,
  ).toEqual([]);
  expect(await overflowFindings(page)).toEqual([]);
  if (options.focusRing !== false) {
    const focus = await focusRingFindings(page);
    expect(focus.findings).toEqual([]);
    expect(focus.stops).toBeGreaterThan(0);
  }
}
