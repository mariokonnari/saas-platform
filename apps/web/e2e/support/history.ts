import type { Page } from "@playwright/test";
import { expect, gotoSpending, type Stack } from "./fixtures.js";

// The history checks of an emailed link (auth stop 8a; moved here from journey.spec.ts in orgs-and-invites stop 7, so the organizations
// journey runs the same checks on the invitation link: one copy, not two).

/** Every URL in Chromium's history list of this tab (DevTools protocol: the entries, not only the current one). */
export async function historyUrls(page: Page): Promise<string[]> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { entries } = (await cdp.send("Page.getNavigationHistory")) as {
      entries: { url: string }[];
    };
    return entries.map((entry) => entry.url);
  } finally {
    await cdp.detach();
  }
}

/** Opens an emailed link and checks that the token left the address bar and every history entry before the person types anything. */
export async function openLinkAndCheckScrub(
  page: Page,
  stack: Stack,
  link: string,
  token: string,
  path: string,
) {
  // The accept page asks the preview route as it opens: declared in the ledger by gotoSpending (D1 = A).
  await gotoSpending(page, link);
  await expect(page).toHaveURL(`${stack.origin}${path}`);
  expect(await page.evaluate(() => window.location.href)).toBe(`${stack.origin}${path}`);
  const history = await historyUrls(page);
  expect(
    history.some((url) => url.includes(token)),
    `the token in a history entry: ${history.join(", ")}`,
  ).toBe(false);
  expect(history.at(-1)).toBe(`${stack.origin}${path}`);
}
