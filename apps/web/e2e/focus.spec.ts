import type { Page } from "@playwright/test";
import { confirmedAccount, expect, test } from "./support/fixtures.js";

// Focus after a client-side page change, in a real browser (auth stop 8a; navigation/page-focus.tsx; the landing row "Focus is not moved
// on a client-side page change"). The pattern: the new page's <h1> takes focus after a page change, and not on the first page of a load.
// The jsdom test (test/navigation/page-focus.test.tsx) shows the same rule on elements; this one shows it with the keyboard, the real
// history and the focus ring the browser draws.

const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name });

const activeTag = (page: Page) =>
  page.evaluate(() => ({
    tag: document.activeElement?.tagName.toLowerCase() ?? null,
    text: document.activeElement?.textContent ?? null,
  }));

test("the first page of a load leaves focus on the document", async ({ page }) => {
  await page.goto("/login");
  await expect(heading(page, "Log in")).toBeVisible();
  expect(await activeTag(page)).toEqual({ tag: "body", text: expect.any(String) });
});

test("a link followed with the keyboard moves focus to the new page's heading, with a visible ring; Tab then starts there", async ({
  page,
}) => {
  await page.goto("/login");
  await expect(heading(page, "Log in")).toBeVisible();
  const link = page.getByRole("link", { name: "Create an account" });
  await link.focus();
  await page.keyboard.press("Enter");
  const signUp = heading(page, "Create your account");
  await expect(signUp).toBeFocused();
  // Reached by the keyboard, so the heading matches :focus-visible and draws the ring of R13.
  const ring = await signUp.evaluate((node) => ({
    focusVisible: node.matches(":focus-visible"),
    outline: getComputedStyle(node).outlineStyle,
  }));
  expect(ring).toEqual({ focusVisible: true, outline: "solid" });
  // The next Tab goes to the first control of the new page, not to wherever the old link was.
  await page.keyboard.press("Tab");
  await expect(page.getByLabel(/^Name/)).toBeFocused();
});

test("the browser's Back button is a page change too", async ({ page }) => {
  await page.goto("/login");
  await page.getByRole("link", { name: "Forgot your password?" }).click();
  await expect(heading(page, "Reset your password")).toBeFocused();
  await page.goBack();
  await expect(heading(page, "Log in")).toBeFocused();
});

test("a submit that changes the page (login, then the landing: Create an organization) moves focus to the new heading", async ({
  page,
  stack,
}) => {
  const account = await confirmedAccount(stack, page.context().request);
  await page.goto("/login");
  await page.getByLabel(/^Email/).fill(account.email);
  await page.getByLabel(/^Password/).fill(account.password);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(heading(page, "Create an organization")).toBeFocused();
});

test("a redirect before the first page is still a first load: '/' shows the login page with focus on the document", async ({
  page,
}) => {
  await page.goto("/");
  await expect(heading(page, "Log in")).toBeVisible();
  expect((await activeTag(page)).tag).toBe("body");
});
