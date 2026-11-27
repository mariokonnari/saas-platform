import { randomBytes } from "node:crypto";
import {
  test as base,
  expect,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { trackRequests } from "./checks.js";
import { fragmentToken, linkIn, messagesTo, messageText, newAddress } from "./mail.js";

// What every spec of the browser suite shares (auth stop 8a): where the stack is (set by global-setup.ts), a run-time password (rule 15:
// no file holds one), the emails, and an account made through the real API for the specs that need one but do not test sign-up.

export interface Stack {
  origin: string;
  mailpitApi: string;
  /** The dev server that serves /design only (it is not in the production build). */
  design: string;
  runTag: string;
}

function stackFromEnv(baseURL: string | undefined): Stack {
  const origin = process.env["E2E_WEB_ORIGIN"];
  const mailpitApi = process.env["E2E_MAILPIT_API"];
  const runTag = process.env["E2E_RUN_TAG"];
  const design = process.env["E2E_DESIGN_ORIGIN"];
  if (!origin || !mailpitApi || !runTag || !design) {
    throw new Error(
      "the stack is not up: run the suite with `pnpm e2e` (the global setup starts it)",
    );
  }
  // The config's baseURL and the origin the stack was started on are computed from the same ports; a difference is a broken setup.
  if (baseURL !== origin)
    throw new Error(`baseURL ${String(baseURL)} is not the stack's origin ${origin}`);
  return { origin, mailpitApi, runTag, design };
}

export const test = base.extend<{ stack: Stack }>({
  stack: async ({ baseURL }, use) => {
    await use(stackFromEnv(baseURL));
  },
  // Every test's page counts its requests in flight from its first one, for the stillness wait of support/checks.ts (note N395).
  // E2E_CPU_THROTTLE (opt-in, unset in CI and by default): Chromium's CPU throttling rate for the test's page, to run a spec at roughly the
  // speed of CI's runner on a fast machine (note N395: CI's failure did not show locally until the stillness was measured).
  page: async ({ page }, use) => {
    trackRequests(page);
    const rate = Number(process.env["E2E_CPU_THROTTLE"] ?? "");
    if (Number.isFinite(rate) && rate > 1) {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate });
    }
    await use(page);
  },
});
export { expect };

/** 24 base64url characters from 18 random bytes: within the policy (12 to 128), and in no list of common passwords. */
export const newPassword = (): string => randomBytes(18).toString("base64url");

/** Waits (bounded, by asking again) for the one email to `address` with `subject`, and returns its text. */
export async function emailTo(
  stack: Stack,
  address: string,
  subject: string,
  count = 1,
): Promise<string> {
  let id: string | undefined;
  await expect
    .poll(
      async () => {
        const found = (await messagesTo(stack.mailpitApi, address)).filter(
          (m) => m.Subject === subject,
        );
        id = found[0]?.ID;
        return found.length;
      },
      { message: `${count} email(s) "${subject}" to the suite's address`, timeout: 20_000 },
    )
    .toBe(count);
  return messageText(stack.mailpitApi, id ?? "");
}

/** The emailed link to `path`, checked to be on the app's origin with no query string and with a token in its fragment. */
export async function emailedLink(
  stack: Stack,
  address: string,
  subject: string,
  path: string,
  count = 1,
): Promise<{ link: string; token: string }> {
  const text = await emailTo(stack, address, subject, count);
  const link = linkIn(text, stack.origin, path);
  expect(link, `one link to ${path} on ${stack.origin}, no query string`).not.toBeNull();
  const token = fragmentToken(link ?? "");
  expect(token, "the token is in the fragment").toMatch(/^[A-Za-z0-9_-]{43}$/);
  return { link: link ?? "", token: token ?? "" };
}

export interface Account {
  name: string;
  email: string;
  password: string;
}

const writeHeaders = (stack: Stack) => ({ Origin: stack.origin });

/**
 * An account made and confirmed through the real API, as a browser would (Origin set, JSON body): sign-up, the emailed verification
 * link, verify with a run-time password. For a spec that needs a signed-in page but is not about sign-up; journey.spec.ts does it all
 * through the screens.
 */
export async function confirmedAccount(stack: Stack, request: APIRequestContext): Promise<Account> {
  const account = { name: "E2E Person", email: newAddress(stack.runTag), password: newPassword() };
  const signUp = await request.post(`${stack.origin}/api/auth/sign-up`, {
    data: { name: account.name, email: account.email },
    headers: writeHeaders(stack),
  });
  expect(signUp.status()).toBe(202);
  const { token } = await emailedLink(
    stack,
    account.email,
    "Confirm your email address",
    "/verify",
  );
  const verify = await request.post(`${stack.origin}/api/auth/verify`, {
    data: { token, password: account.password },
    headers: writeHeaders(stack),
  });
  expect(verify.status()).toBe(200);
  return account;
}

/**
 * Logs in through the login screen and waits for the account page. Since orgs-and-invites stop 6a the page after login is the landing of
 * ADR 0011 (a fresh account has no organization: "Create an organization"), so the login asks for the account page as its returnTo.
 */
export async function logInThroughScreen(page: Page, account: Account): Promise<void> {
  await page.goto(`/login?returnTo=${encodeURIComponent("/account")}`);
  await page.getByLabel(/^Email/).fill(account.email);
  await page.getByLabel(/^Password/).fill(account.password);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Your account" })).toBeVisible();
}

/** The session cookie of a context, or undefined. */
export async function sessionCookie(context: BrowserContext) {
  return (await context.cookies()).find((cookie) => cookie.name === "__Host-sid");
}
