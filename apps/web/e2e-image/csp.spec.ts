import { expect, test, type Page } from "@playwright/test";

// The production Content-Security-Policy against the real page (going-public stop 3, note N438). Run by `pnpm image` against the
// running container (playwright.image.config.ts). Every violation the page reports is collected: the `securitypolicyviolation` event
// through an init script (installed by Playwright before the page's own scripts, outside the page's CSP), and the console's "Refused to"
// lines. The control proves the collector sees a violation: an inline script, which the policy must block.

interface Violation {
  directive: string;
  blocked: string;
}

async function collectViolations(page: Page): Promise<() => Promise<string[]>> {
  const consoleLines: string[] = [];
  page.on("console", (message) => {
    if (/Content Security Policy|Refused to/i.test(message.text()))
      consoleLines.push(message.text());
  });
  await page.addInitScript(() => {
    const list: Violation[] = [];
    (window as unknown as { cspViolations: Violation[] }).cspViolations = list;
    document.addEventListener("securitypolicyviolation", (event) => {
      list.push({ directive: event.violatedDirective, blocked: event.blockedURI });
    });
  });
  return async () => {
    const events = await page.evaluate(
      () => (window as unknown as { cspViolations: Violation[] }).cspViolations,
    );
    return [...events.map((entry) => `${entry.directive} ${entry.blocked}`), ...consoleLines];
  };
}

test("the login page renders through the container under the CSP, fonts included, with no violation", async ({
  page,
}) => {
  const violations = await collectViolations(page);
  const options = page.waitForResponse((response) => response.url().endsWith("/api/auth/options"));
  const response = await page.goto("/login");
  expect(response?.status()).toBe(200);
  expect(response?.headers()["content-security-policy"]).toContain("default-src 'self'");
  await expect(page.getByRole("heading", { level: 1, name: "Log in" })).toBeVisible();
  expect((await options).status()).toBe(200);
  // Sign-up is off in the container (SIGNUP_ENABLED=false), so the answer hides the link.
  await expect(page.getByRole("link", { name: "Create an account" })).toHaveCount(0);
  // The self-hosted fonts load under font-src 'self'.
  const fontsLoaded = await page.evaluate(async () => {
    await document.fonts.ready;
    return [...document.fonts].filter((face) => face.status === "loaded").length;
  });
  expect(fontsLoaded).toBeGreaterThan(0);
  expect(await violations()).toEqual([]);
});

test("control: an inline script is blocked and reported, so the collector above can see a violation", async ({
  page,
}) => {
  const violations = await collectViolations(page);
  await page.goto("/login");
  await expect(page.getByRole("heading", { level: 1, name: "Log in" })).toBeVisible();
  await page.addScriptTag({ content: "window.inlineRan = true;" }).catch(() => undefined);
  await expect.poll(violations).not.toEqual([]);
  expect(await violations()).toContainEqual(expect.stringContaining("script-src"));
  expect(
    await page.evaluate(() => (window as unknown as { inlineRan?: boolean }).inlineRan),
  ).toBeUndefined();
});
