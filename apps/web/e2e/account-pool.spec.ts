import { expect, logInThroughApi, newPassword, sessionCookie, test } from "./support/fixtures.js";

// The seeded account pool, end to end (the owner's condition (2), N400): the global setup stores each pooled account's hash through the
// data layer, with the API's hasher run as a child of the seed command. A hash that is merely well-formed would pass every test of the seed
// itself; this one proves it is the RIGHT hash, through the real login route of the real API, as a browser's form sends it. The wrong
// password is the control: it shows that the 200 comes from checking the password, not from the account merely existing.

test("a pooled account logs in through the real login route with its own password, and a wrong password is refused", async ({
  page,
  stack,
  account,
}) => {
  const request = page.context().request;

  const wrong = await logInThroughApi(stack, request, {
    email: account.email,
    password: newPassword(),
  });
  expect(wrong.status()).toBe(401);
  expect(await sessionCookie(page.context())).toBeUndefined();

  const right = await logInThroughApi(stack, request, {
    email: account.email,
    password: account.password,
  });
  expect(right.status()).toBe(200);
  expect(await sessionCookie(page.context()), "the session cookie of a real login").toBeDefined();

  // The session is the account's: /auth/me names its address, and it is verified (the seed went through the verify path).
  const me = await request.get(`${stack.origin}/api/auth/me`);
  expect(me.status()).toBe(200);
  const body = (await me.json()) as { user: { email: string; emailVerifiedAt: string | null } };
  expect(body.user.email).toBe(account.email);
  expect(body.user.emailVerifiedAt).not.toBeNull();
});
