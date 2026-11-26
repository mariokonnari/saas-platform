import type { BrowserContext, Page } from "@playwright/test";
import { newAddress } from "./support/mail.js";
import {
  emailedLink,
  expect,
  logInThroughScreen,
  newPassword,
  sessionCookie,
  test,
  type Account,
  type Stack,
} from "./support/fixtures.js";

// The auth journey in a real browser, against the real API, worker, database and Mailpit (auth stop 8a; ADR 0013 D6). It is the owner's
// hand check of N243, automated, and what that check could not prove: the cookie's Path and missing Domain, read from the browser; the
// token gone from every HISTORY entry, read from Chromium itself, not only from the address bar; and no token, password, CSRF value or
// cookie value in storage, the console or any request URL the pages made (every request is recorded).

const title = (page: Page, name: string) => page.getByRole("heading", { level: 1, name });

/** Everything secret the journey meets, and everything the pages did, so the end of the test can search one for the other. */
class Observer {
  readonly secrets = new Map<string, string>();
  readonly requestUrls: string[] = [];
  /** Each request that carried a Referer header at all (an empty value counts): its URL and the header. */
  readonly referers: { url: string; referer: string }[] = [];
  readonly console: string[] = [];

  watch(context: BrowserContext, stack: Stack) {
    context.on("request", (request) => {
      this.requestUrls.push(request.url());
      void request
        .allHeaders()
        .then((headers) => {
          const referer = headers["referer"];
          if (referer !== undefined) this.referers.push({ url: request.url(), referer });
        })
        .catch(() => undefined);
    });
    context.on("console", (message) => this.console.push(message.text()));
    context.on("response", (response) => {
      // The CSRF token of every answer that carries one (login, /auth/me, change password): a secret the page must keep in memory only.
      if (!response.url().startsWith(`${stack.origin}/api/auth/`)) return;
      if (!(response.headers()["content-type"] ?? "").includes("application/json")) return;
      void response
        .json()
        .then((body: { csrfToken?: unknown }) => {
          if (typeof body.csrfToken === "string")
            this.secrets.set(`csrf ${this.secrets.size}`, body.csrfToken);
        })
        .catch(() => undefined);
    });
  }

  add(name: string, value: string) {
    this.secrets.set(name, value);
  }
}

/** Every URL in Chromium's history list of this tab (DevTools protocol: the entries, not only the current one). */
async function historyUrls(page: Page): Promise<string[]> {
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
async function openLinkAndCheckScrub(
  page: Page,
  stack: Stack,
  link: string,
  token: string,
  path: string,
) {
  await page.goto(link);
  await expect(page).toHaveURL(`${stack.origin}${path}`);
  expect(await page.evaluate(() => window.location.href)).toBe(`${stack.origin}${path}`);
  const history = await historyUrls(page);
  expect(
    history.some((url) => url.includes(token)),
    `the token in a history entry: ${history.join(", ")}`,
  ).toBe(false);
  expect(history.at(-1)).toBe(`${stack.origin}${path}`);
}

async function storageOf(page: Page): Promise<string> {
  return page.evaluate(() =>
    JSON.stringify({
      local: Object.fromEntries(Object.entries(localStorage)),
      session: Object.fromEntries(Object.entries(sessionStorage)),
      cookie: document.cookie,
    }),
  );
}

test("the auth journey: sign up, verify, log in, the cookie, change password, forgot and reset, log out, log out everywhere", async ({
  browser,
  stack,
}) => {
  test.setTimeout(180_000);
  const observer = new Observer();
  const context = await browser.newContext();
  observer.watch(context, stack);
  const page = await context.newPage();
  const account: Account = {
    name: "Journey Person",
    email: newAddress(stack.runTag),
    password: newPassword(),
  };
  observer.add("first password", account.password);

  await test.step("sign up at 127.0.0.1", async () => {
    await page.goto("/sign-up");
    await page.getByLabel(/^Name/).fill(account.name);
    await page.getByLabel(/^Email/).fill(account.email);
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(title(page, "Check your email")).toBeVisible();
    expect(new URL(page.url()).origin).toBe(stack.origin);
  });

  await test.step("the verification link: the token leaves the address bar and the history; a password is set", async () => {
    const { link, token } = await emailedLink(
      stack,
      account.email,
      "Confirm your email address",
      "/verify",
    );
    observer.add("verification token", token);
    await openLinkAndCheckScrub(page, stack, link, token, "/verify");
    await expect(title(page, "Choose your password")).toBeVisible();
    await page.getByLabel(/^New password/).fill(account.password);
    await page.getByRole("button", { name: "Set password" }).click();
    await expect(title(page, "Log in")).toBeVisible();
    await expect(page.getByText("Your email address is confirmed.")).toBeVisible();
  });

  await test.step("log in: __Host-sid is kept, HttpOnly, Secure, SameSite=Lax, Path=/, no Domain", async () => {
    const loginAnswer = page.waitForResponse(
      (response) =>
        response.url() === `${stack.origin}/api/auth/login` &&
        response.request().method() === "POST",
    );
    await page.getByLabel(/^Email/).fill(account.email);
    await page.getByLabel(/^Password/).fill(account.password);
    await page.getByRole("button", { name: "Log in" }).click();
    const answer = await loginAnswer;
    expect(answer.status()).toBe(200);
    // The landing of ADR 0011 (orgs-and-invites stop 6a): a fresh account has no organization yet.
    await expect(title(page, "Create an organization")).toBeVisible();
    await page.goto("/account");
    await expect(title(page, "Your account")).toBeVisible();

    // What the server sent, through the dev proxy: one Set-Cookie with the ADR's attributes and no Domain.
    const setCookies = (await answer.headersArray())
      .filter((header) => header.name.toLowerCase() === "set-cookie")
      .map((header) => header.value);
    expect(setCookies).toHaveLength(1);
    expect(setCookies[0]).toMatch(/^__Host-sid=[A-Za-z0-9_-]{43}; /);
    expect(setCookies[0]).not.toMatch(/domain=/i);

    // What the browser kept. Chromium refuses a __Host- cookie that is not Secure, has a Domain, or a Path other than "/", so keeping it
    // at all proves those three; the fields say it once more. A host-only cookie has the bare host as its domain, with no leading dot.
    const cookie = await sessionCookie(context);
    expect(cookie, "the browser kept __Host-sid on http://127.0.0.1").toBeDefined();
    expect(cookie).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
      path: "/",
      domain: "127.0.0.1",
    });
    observer.add("first cookie", cookie?.value ?? "");
    expect(await page.evaluate(() => document.cookie)).not.toContain("__Host-sid");

    // The session survives a reload: the page asks /auth/me with the cookie and is still signed in.
    await page.reload();
    await expect(title(page, "Your account")).toBeVisible();
    await expect(page.getByText(account.email)).toBeVisible();
  });

  const other = await browser.newContext();
  observer.watch(other, stack);
  const otherPage = await other.newPage();

  await test.step("change password: this browser stays in with a new cookie, a second browser is signed out", async () => {
    await logInThroughScreen(otherPage, account);
    const before = (await sessionCookie(context))?.value;
    const next = newPassword();
    observer.add("second password", next);
    await page.getByLabel(/^Current password/).fill(account.password);
    await page.getByLabel(/^New password/).fill(next);
    await page.getByRole("button", { name: "Change password" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Password changed" })).toBeVisible();
    account.password = next;

    const after = await sessionCookie(context);
    expect(after?.value).toBeDefined();
    expect(after?.value).not.toBe(before);
    observer.add("rotated cookie", after?.value ?? "");
    await page.reload();
    await expect(title(page, "Your account")).toBeVisible();

    await otherPage.reload();
    await expect(title(otherPage, "Log in")).toBeVisible();
    expect(await sessionCookie(other)).toBeUndefined();
  });

  await test.step("forgot password and reset: the reset token leaves the URL, every session ends, the new password works", async () => {
    await page.goto("/forgot-password");
    await page.getByLabel(/^Email/).fill(account.email);
    await page.getByRole("button", { name: "Send reset link" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: "If an account uses this address" }),
    ).toBeVisible();
    const { link, token } = await emailedLink(
      stack,
      account.email,
      "Reset your password",
      "/reset",
    );
    observer.add("reset token", token);
    await openLinkAndCheckScrub(page, stack, link, token, "/reset");
    const reset = newPassword();
    observer.add("third password", reset);
    await page.getByLabel(/^New password/).fill(reset);
    await page.getByRole("button", { name: "Set new password" }).click();
    await expect(title(page, "Log in")).toBeVisible();
    await expect(page.getByText("Your password is changed")).toBeVisible();
    account.password = reset;
    // This browser was signed in; reset ended that session, and the page asked the server again rather than showing a dead session.
    expect(await sessionCookie(context)).toBeUndefined();
    await logInThroughScreen(page, account);
    observer.add("cookie after reset", (await sessionCookie(context))?.value ?? "");
  });

  await test.step("log out: the cookie is gone and the account page is closed", async () => {
    await page.getByRole("button", { name: "Log out", exact: true }).click();
    await expect(title(page, "Log in")).toBeVisible();
    await expect(page.getByText("You are logged out.")).toBeVisible();
    expect(await sessionCookie(context)).toBeUndefined();
    await page.goto("/account");
    await expect(title(page, "Log in")).toBeVisible();
  });

  await test.step("log out everywhere: confirmed in a dialog, and the second browser is signed out too", async () => {
    await logInThroughScreen(page, account);
    await logInThroughScreen(otherPage, account);
    observer.add("last cookie", (await sessionCookie(context))?.value ?? "");
    observer.add("other cookie", (await sessionCookie(other))?.value ?? "");
    await page.getByRole("button", { name: "Log out everywhere" }).click();
    const dialog = page.getByRole("alertdialog", { name: "Log out on every device?" });
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await dialog.getByRole("button", { name: "Log out everywhere" }).click();
    await expect(title(page, "Log in")).toBeVisible();
    await expect(page.getByText("You are logged out on every device")).toBeVisible();
    expect(await sessionCookie(context)).toBeUndefined();
    await otherPage.reload();
    await expect(title(otherPage, "Log in")).toBeVisible();
  });

  await test.step("no secret in storage, the console, a request URL or a Referer", async () => {
    const storage = [await storageOf(page), await storageOf(otherPage)].join("\n");
    const consoleText = observer.console.join("\n");
    const urls = observer.requestUrls.join("\n");
    const referers = observer.referers.map((entry) => entry.referer).join("\n");
    expect(observer.secrets.size).toBeGreaterThanOrEqual(10);
    expect(observer.requestUrls.length).toBeGreaterThan(20);
    for (const [name, value] of observer.secrets) {
      expect(value.length, name).toBeGreaterThanOrEqual(12);
      expect(storage.includes(value), `${name} in storage`).toBe(false);
      expect(consoleText.includes(value), `${name} in the console`).toBe(false);
      expect(urls.includes(value), `${name} in a request URL`).toBe(false);
      expect(referers.includes(value), `${name} in a Referer`).toBe(false);
    }
    // ADR 0013 D1 rule 2, with no exception: NO request of any page carries a Referer header (the meta tag, and the header that vite
    // preview sends on every response, the linked stylesheet included). The suite runs the production build since the owner's decision B
    // (N247 addendum 2); the dev server's font exception, which came from the inline <style> it inserts, is superseded and closed.
    expect(observer.referers).toEqual([]);
  });

  await other.close();
  await context.close();
});
