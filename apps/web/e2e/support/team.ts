import type { APIRequestContext, Browser, BrowserContext, Page } from "@playwright/test";
import {
  acceptInvitationThroughApi,
  emailedLink,
  expect,
  logInThroughApi,
  type Account,
  type Stack,
} from "./fixtures.js";

// A team for a journey, set up THROUGH THE API (projects stop 6): only the steps under test are on screen. Each person is a pooled account in
// a browser context of their own, logged in through the real login route with that context's request, so the session cookie is the
// browser's (account-pool.spec.ts proves a request-context login sets it). Every write sends the Origin and the CSRF token, as the web client
// does. The calls that consume a per-address bucket (login, invitation accept) go through the declared helpers of fixtures.ts.

const INVITATION_SUBJECT = "You have been invited to a workspace";

export interface Person {
  account: Account;
  context: BrowserContext;
  page: Page;
  request: APIRequestContext;
  csrfToken: string;
}

/** A browser of its own for `account`, logged in through the API. */
export async function signedInPerson(
  browser: Browser,
  stack: Stack,
  account: Account,
  viewport?: { width: number; height: number },
): Promise<Person> {
  const context = await browser.newContext(viewport === undefined ? {} : { viewport });
  // The login body is the address and the password only: the route's schema is strict, and an extra key (the name) is a 400.
  const answer = await logInThroughApi(stack, context.request, {
    email: account.email,
    password: account.password,
  });
  expect(answer.status(), `the login of ${account.email}`).toBe(200);
  const { csrfToken } = (await answer.json()) as { csrfToken: string };
  return { account, context, page: await context.newPage(), request: context.request, csrfToken };
}

/** A write of the person's session, as the web client sends it; the answer's status must be `expected`. */
export async function writeAs(
  stack: Stack,
  person: Person,
  method: "POST" | "PATCH" | "DELETE",
  path: string,
  data: unknown,
  expected: number,
): Promise<unknown> {
  const answer = await person.request.fetch(`${stack.origin}/api${path}`, {
    method,
    data,
    headers: { Origin: stack.origin, "x-csrf-token": person.csrfToken },
  });
  expect(answer.status(), `${method} ${path}`).toBe(expected);
  return answer.status() === 204 ? null : answer.json();
}

/** The owner creates an organization; its id. */
export async function organizationThroughApi(
  stack: Stack,
  owner: Person,
  name: string,
): Promise<string> {
  const created = (await writeAs(stack, owner, "POST", "/organizations", { name }, 201)) as {
    id: string;
  };
  return created.id;
}

/** The owner invites the person with `role`; the person opens the emailed token and accepts it through the API. */
export async function joinThroughApi(
  stack: Stack,
  owner: Person,
  organizationId: string,
  person: Person,
  role: "admin" | "member" | "viewer",
): Promise<void> {
  await writeAs(
    stack,
    owner,
    "POST",
    `/organizations/${organizationId}/invitations`,
    { email: person.account.email, role },
    201,
  );
  const { token } = await emailedLink(
    stack,
    person.account.email,
    INVITATION_SUBJECT,
    "/invitations/accept",
  );
  const accepted = await acceptInvitationThroughApi(stack, person.request, token, person.csrfToken);
  expect(accepted.status(), `${person.account.email} accepts`).toBe(200);
}

/** A project created by the person; its id. */
export async function projectThroughApi(
  stack: Stack,
  person: Person,
  organizationId: string,
  name: string,
): Promise<string> {
  const created = (await writeAs(
    stack,
    person,
    "POST",
    `/organizations/${organizationId}/projects`,
    { name },
    201,
  )) as { id: string };
  return created.id;
}
