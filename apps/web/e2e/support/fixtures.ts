import path from "node:path";
import {
  test as base,
  expect,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import {
  CLAIMS_FOLDER,
  claimAccount,
  decodePool,
  newPassword,
  POOL_ACCOUNT_NAME,
  POOL_VARIABLE,
} from "./account-pool.js";
import { trackRequests } from "./checks.js";
import { fragmentToken, linkIn, messagesTo, messageText } from "./mail.js";
import { spend, type AddressBucket } from "./rate-ledger.js";
import { RUN_DIR_VARIABLE } from "./stack-env.js";

// What every spec of the browser suite shares (auth stop 8a): where the stack is (set by global-setup.ts), a run-time password (rule 15:
// no file holds one), the emails, an account of the seeded pool for each test that needs one but does not test sign-up (the housekeeping
// pull request of the projects step, N396 to N398), and the helpers that make every call that consumes a per-address rate-limit bucket,
// each declaring its call in the run's ledger first (rate-ledger.ts, D1 = A).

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

export interface Account {
  name: string;
  email: string;
  password: string;
}

/**
 * Claims one more account of the run's seeded pool for this test (projects stop 6: a journey of three people, each a pooled account, the
 * team set up through the API). The same exclusive claim as the `account` fixture; `who` names the claim in the evidence.
 */
export function claimPooledAccount(
  stack: Stack,
  testInfo: { titlePath: string[] },
  who?: string,
): Account {
  const runFolder = process.env[RUN_DIR_VARIABLE];
  if (runFolder === undefined || runFolder === "") {
    throw new Error(`${RUN_DIR_VARIABLE} is not set: run the suite with \`pnpm e2e\``);
  }
  const claimed = claimAccount(
    decodePool(process.env[POOL_VARIABLE]),
    path.join(runFolder, CLAIMS_FOLDER),
    [...testInfo.titlePath, ...(who === undefined ? [] : [who])].join(" > "),
  );
  // The pool's addresses carry the run's tag, so the teardown deletes their emails: one without it is not this run's pool.
  if (!claimed.email.startsWith(`e2e-${stack.runTag}-`)) {
    throw new Error("a pooled account's address does not carry this run's tag");
  }
  return { name: POOL_ACCOUNT_NAME, ...claimed };
}

export const test = base.extend<{ stack: Stack; account: Account }>({
  stack: async ({ baseURL }, use) => {
    await use(stackFromEnv(baseURL));
  },
  // One account of the seeded pool, verified, with its own password, claimed for this test alone (an exclusive file create in the run's
  // folder, account-pool.ts). Set up only for a test that asks for it; an empty pool fails the test with a message that says so.
  account: async ({ stack }, use, testInfo) => {
    await use(claimPooledAccount(stack, testInfo));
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

export { newPassword };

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

const writeHeaders = (stack: Stack) => ({ Origin: stack.origin });

// Every call of the suite that consumes a per-address bucket goes through one of the helpers below (or organizations.ts), which declares it
// in the run's ledger right before making it. A spec does not click these buttons itself (test/e2e-support.test.ts scans for it), and the
// teardown's comparison with the run's rate_limits rows catches a call that is declared nowhere.

/** Clicks a submit button whose request consumes `bucket`, after declaring it. */
async function submitSpending(page: Page, button: string, bucket: AddressBucket): Promise<void> {
  spend(bucket, `the "${button}" button`);
  await page.getByRole("button", { name: button, exact: true }).click();
}

/** The login form's submit: POST /auth/login (login-address). */
export const submitLogin = (page: Page) => submitSpending(page, "Log in", "login-address");
/** The sign-up form's submit: POST /auth/sign-up (sign-up-address). */
export const submitSignUp = (page: Page) =>
  submitSpending(page, "Create account", "sign-up-address");
/** The verify page's submit: POST /auth/verify (verify-address). */
export const submitVerify = (page: Page) => submitSpending(page, "Set password", "verify-address");
/** The forgot-password form's submit: POST /auth/forgot-password (forgot-address). */
export const submitForgot = (page: Page) =>
  submitSpending(page, "Send reset link", "forgot-address");
/** The reset page's submit: POST /auth/reset-password (reset-address). */
export const submitReset = (page: Page) =>
  submitSpending(page, "Set new password", "reset-address");
/** The invitation page's register submit: POST /invitations/register (invitation-link-address). */
export const submitInvitationRegister = (page: Page) =>
  submitSpending(page, "Create account and join", "invitation-link-address");

/** The pages that call a limited route as soon as they open: the accept page asks POST /invitations/preview with its token. */
const CALLS_ON_LOAD: Readonly<Record<string, AddressBucket>> = {
  "/invitations/accept": "invitation-link-address",
};

/** `page.goto`, declaring the call a page makes on load (CALLS_ON_LOAD) when it opens with a token in its fragment. */
export async function gotoSpending(page: Page, url: string): Promise<void> {
  const target = new URL(url, "http://origin.invalid");
  const bucket = CALLS_ON_LOAD[target.pathname];
  if (bucket !== undefined && target.hash.startsWith("#token=")) {
    spend(bucket, `opening ${target.pathname}`);
  }
  await page.goto(url);
}

/** POST /api/auth/login through the API, as the browser's form sends it (Origin set, JSON body), after declaring it. */
export async function logInThroughApi(
  stack: Stack,
  request: APIRequestContext,
  credentials: { email: string; password: string },
) {
  spend("login-address", "POST /api/auth/login");
  return request.post(`${stack.origin}/api/auth/login`, {
    data: credentials,
    headers: writeHeaders(stack),
  });
}

/**
 * POST /api/invitations/accept through the API with the session of `request` and its CSRF token, after declaring it
 * (invitation-link-address). The team setup of the projects journey (projects stop 6): only the steps under test are on screen.
 */
export async function acceptInvitationThroughApi(
  stack: Stack,
  request: APIRequestContext,
  token: string,
  csrfToken: string,
) {
  spend("invitation-link-address", "POST /api/invitations/accept");
  return request.post(`${stack.origin}/api/invitations/accept`, {
    data: { token },
    headers: { ...writeHeaders(stack), "x-csrf-token": csrfToken },
  });
}

/**
 * Logs in through the login screen and waits for the account page. Since orgs-and-invites stop 6a the page after login is the landing of
 * ADR 0011 (a fresh account has no organization: "Create an organization"), so the login asks for the account page as its returnTo.
 */
export async function logInThroughScreen(page: Page, account: Account): Promise<void> {
  await page.goto(`/login?returnTo=${encodeURIComponent("/account")}`);
  await page.getByLabel(/^Email/).fill(account.email);
  await page.getByLabel(/^Password/).fill(account.password);
  await submitLogin(page);
  await expect(page.getByRole("heading", { level: 1, name: "Your account" })).toBeVisible();
}

/** The session cookie of a context, or undefined. */
export async function sessionCookie(context: BrowserContext) {
  return (await context.cookies()).find((cookie) => cookie.name === "__Host-sid");
}
