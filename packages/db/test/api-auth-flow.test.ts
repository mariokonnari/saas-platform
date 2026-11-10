import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { API_ORIGIN, cookieFor, startApiServer, type ApiServer } from "./support/api-server.js";
import { spellings } from "./support/auth.js";
import {
  goodPassword,
  postJson,
  sessionCookieOf,
  tokenDigest,
  uniqueAddress,
} from "./support/auth-flows.js";
import { startEmailWorker, tokenFrom, type EmailWorker } from "./support/email-worker.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { waitFor } from "./support/worker-kit.js";

// The whole path of stop 5a on a real database: the real API and the real worker (with the memory mailer), each a child process, on one clone
// (ADR 0013, ADR 0005; note N221). This also closes the landing row of sub-step 6: the real `email.send` handler under the real job layer,
// with a retry after a transient failure and the dead-letter entry after a permanent one. Every secret is made at run time.

const SLOW = { timeout: 120_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;
let api: ApiServer;
let worker: EmailWorker;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  api = await startApiServer(clones, clone);
  worker = await startEmailWorker(clones, clone, API_ORIGIN);
}, SLOW.timeout);
afterAll(async () => {
  await worker?.stop();
  await api?.stop();
  await owner?.end();
  await clones.finish();
}, 120_000);
beforeEach(async (context) => {
  context.onTestFailed(() => {
    console.error(`--- the API child's log ---\n${api.logs()}`);
    console.error(`--- the worker child's log ---\n${worker.logs()}`);
  });
  await owner.query("DELETE FROM rate_limits");
});

const signUp = (email: string, name = "A person") =>
  postJson(api, "/auth/sign-up", { name, email });
const verify = (token: string, password: string) =>
  postJson(api, "/auth/verify", { token, password });
const login = (email: string, password: string) =>
  postJson(api, "/auth/login", { email, password });

const CHECK_EMAIL = { status: 202, body: { status: "check_email" } };
const expectCheckEmail = (response: Awaited<ReturnType<typeof signUp>>) => {
  expect(response.status).toBe(CHECK_EMAIL.status);
  expect(JSON.parse(response.body)).toEqual(CHECK_EMAIL.body);
};

/** Signs up, reads the link from the email and sets a password: a verified account. */
async function verifiedAccount() {
  const email = uniqueAddress();
  expectCheckEmail(await signUp(email));
  const mail = await worker.waitForMail(email);
  const password = goodPassword();
  expect((await verify(tokenFrom(mail) as string, password)).status).toBe(200);
  return { email, password };
}

describe("the whole path", () => {
  it("sign-up, email, verify, login, a session route, logout", SLOW, async () => {
    const email = uniqueAddress();
    expectCheckEmail(await signUp(email));
    const mail = await worker.waitForMail(email);

    // Fragment, not query: the token is sent to no server when the link is opened (ADR 0013 D1 rule 1).
    expect(mail.subject).toBe("Confirm your email address");
    const url = new URL(/https?:\/\/\S+/.exec(mail.text)?.[0] as string);
    expect(url.origin).toBe(API_ORIGIN);
    expect(url.pathname).toBe("/verify");
    expect(url.search).toBe("");
    const token = new URLSearchParams(url.hash.slice(1)).get("token") as string;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(mail.html).toContain(`href="${url.href}"`);

    const password = goodPassword();
    expect((await verify(token, password)).status).toBe(200);

    const loggedIn = await login(email, password);
    expect(loggedIn.status).toBe(200);
    const cookie = cookieFor(sessionCookieOf(loggedIn) as string);
    const { csrfToken } = JSON.parse(loggedIn.body) as { csrfToken: string };

    const me = await api.request("GET", "/auth/me", { headers: { cookie } });
    expect(me.status).toBe(200);
    expect((JSON.parse(me.body) as { user: { email: string } }).user.email).toBe(email);

    const out = await api.request("POST", "/auth/logout", {
      headers: { origin: API_ORIGIN, cookie, "x-csrf-token": csrfToken },
    });
    expect(out.status).toBe(204);
    expect((await api.request("GET", "/auth/me", { headers: { cookie } })).status).toBe(401);
  });
});

describe("what sign-up does for each case", () => {
  it(
    "a verified account gets the identical 202 and an account-exists email with no token",
    SLOW,
    async () => {
      const { email } = await verifiedAccount();
      const tokensBefore = await owner.query("SELECT count(*)::int AS n FROM auth_tokens");

      expectCheckEmail(await signUp(email));
      const mail = await worker.waitForMail(email, 2);

      expect(mail.subject).toBe("You already have an account");
      expect(mail.text).toContain(`${API_ORIGIN}/login`);
      expect(mail.text).toContain(`${API_ORIGIN}/forgot-password`);
      expect(mail.text).not.toContain("#token=");
      expect(mail.html).not.toContain("token");
      expect(tokenFrom(mail)).toBeUndefined();
      const tokensAfter = await owner.query("SELECT count(*)::int AS n FROM auth_tokens");
      expect(tokensAfter.rows[0].n).toBe(tokensBefore.rows[0].n);
    },
  );

  it("new, unverified and verified answer identically", SLOW, async () => {
    const fresh = uniqueAddress();
    const unverified = uniqueAddress();
    await signUp(unverified);
    await worker.waitForMail(unverified);
    const { email: verified } = await verifiedAccount();

    const responses = [await signUp(fresh), await signUp(unverified), await signUp(verified)];
    for (const response of responses) expectCheckEmail(response);
    expect(responses[0]?.comparable()).toEqual(responses[1]?.comparable());
    expect(responses[1]?.comparable()).toEqual(responses[2]?.comparable());
  });

  it(
    "an unverified address gets a new verification email and the name is not overwritten",
    SLOW,
    async () => {
      const email = uniqueAddress();
      await signUp(email, "First name");
      await worker.waitForMail(email);
      await signUp(email, "Second name");
      const second = await worker.waitForMail(email, 2);

      expect(second.subject).toBe("Confirm your email address");
      expect(tokenFrom(second)).toBeDefined();
      const { rows } = await owner.query<{ name: string }>(
        "SELECT name FROM users WHERE lower(email) = lower($1)",
        [email],
      );
      expect(rows[0]?.name).toBe("First name");
    },
  );

  it.each([
    [
      "a password",
      { name: "A person", email: "a@example.test", password: randomBytes(12).toString("hex") },
    ],
    ["no name", { email: "a@example.test" }],
    ["a blank name", { name: "   ", email: "a@example.test" }],
    ["no email", { name: "A person" }],
    ["an address the mailer refuses", { name: "A person", email: "Bob <a@example.test>" }],
    ["a control character in the name", { name: "A\nperson", email: "a@example.test" }],
  ])("%s is a 400 and creates nothing", SLOW, async (_name, body) => {
    const usersBefore = await owner.query("SELECT count(*)::int AS n FROM users");
    const response = await postJson(api, "/auth/sign-up", body);
    expect(response.status).toBe(400);
    expect(response.comparable()).toEqual({
      error: { code: "bad_request", message: "Bad request" },
    });
    const usersAfter = await owner.query("SELECT count(*)::int AS n FROM users");
    expect(usersAfter.rows[0].n).toBe(usersBefore.rows[0].n);
  });

  it("the job holds ids and a template name and nothing else", SLOW, async () => {
    const email = uniqueAddress();
    await signUp(email);
    await worker.waitForMail(email);
    const { rows } = await owner.query<{ data: Record<string, unknown> }>(
      "SELECT data FROM pgboss.job WHERE name = 'email.send' ORDER BY created_on DESC LIMIT 1",
    );
    expect(Object.keys(rows[0]?.data ?? {}).sort()).toEqual([
      "correlationId",
      "template",
      "userId",
      "v",
    ]);
    expect(JSON.stringify(rows[0]?.data)).not.toContain(email);
  });

  it(
    "a job's correlation id is the request's id: a log line can be followed across processes",
    SLOW,
    async () => {
      const email = uniqueAddress();
      await signUp(email);
      await worker.waitForMail(email);
      await api.flushLogs();
      const { rows } = await owner.query<{ data: { correlationId: string } }>(
        "SELECT data FROM pgboss.job WHERE name = 'email.send' AND data->>'userId' = (SELECT id::text FROM users WHERE email = $1)",
        [email],
      );
      const correlationId = rows[0]?.data.correlationId as string;
      expect(correlationId).toMatch(/^[0-9a-f-]{36}$/);
      expect(api.logs()).toContain(`"reqId":"${correlationId}"`);
    },
  );
});

describe("the worker on a real database", () => {
  it(
    "stores only the hash of the token, and the raw token is not in the job or the database",
    SLOW,
    async () => {
      const email = uniqueAddress();
      await signUp(email);
      const mail = await worker.waitForMail(email);
      const token = tokenFrom(mail) as string;

      const stored = await owner.query("SELECT 1 FROM auth_tokens WHERE token_hash = $1", [
        tokenDigest(token),
      ]);
      expect(stored.rows).toHaveLength(1);
      for (const query of [
        "SELECT t::text AS text FROM auth_tokens t",
        "SELECT t::text AS text FROM pgboss.job t",
      ]) {
        const { rows } = await owner.query<{ text: string }>(query);
        const dump = rows.map((row) => row.text).join("\n");
        for (const spelling of spellings(token)) expect(dump).not.toContain(spelling);
      }
    },
  );

  it("the token lasts 24 hours by the database's clock", SLOW, async () => {
    const email = uniqueAddress();
    await signUp(email);
    const mail = await worker.waitForMail(email);
    const { rows } = await owner.query<{ seconds: number }>(
      "SELECT extract(epoch FROM expires_at - created_at)::int AS seconds FROM auth_tokens WHERE token_hash = $1",
      [tokenDigest(tokenFrom(mail) as string)],
    );
    expect(rows[0]?.seconds).toBe(24 * 60 * 60);
  });

  it(
    "a retry replaces the first link: the first is refused and the second works",
    SLOW,
    async () => {
      const email = uniqueAddress();
      await worker.failNext("after-send");
      await signUp(email);
      const first = await worker.waitForMail(email, 1);

      // The first send "failed" after the message arrived, so the job retries. pg-boss would wait 30 s; the test moves the retry to now.
      await waitFor(async () => {
        const { rowCount } = await owner.query(
          "UPDATE pgboss.job SET start_after = now() WHERE name = 'email.send' AND state = 'retry'",
        );
        return (rowCount ?? 0) > 0;
      }, "the job to be scheduled for a retry");
      const second = await worker.waitForMail(email, 2);

      const firstToken = tokenFrom(first) as string;
      const secondToken = tokenFrom(second) as string;
      expect(firstToken).not.toBe(secondToken);
      expect((await verify(firstToken, goodPassword())).status).toBe(400);
      expect((await verify(secondToken, goodPassword())).status).toBe(200);
    },
  );

  it("a permanent failure goes to the dead-letter queue, and no retry runs", SLOW, async () => {
    const email = uniqueAddress();
    await worker.failNext("permanent");
    await signUp(email);
    await waitFor(async () => {
      const { rows } = await owner.query(
        "SELECT 1 FROM pgboss.job WHERE name = 'email.send.dead' AND data->>'userId' = (SELECT id::text FROM users WHERE email = $1)",
        [email],
      );
      return rows.length > 0;
    }, "the dead-letter entry");
    expect(worker.mails().filter((mail) => mail.to === email)).toHaveLength(0);
  });
});

describe("nothing secret reaches a log line, in either process", () => {
  /** Waits until the worker's log has the line of this send, so the check below cannot pass by reading too early. */
  const emailSentLines = () =>
    worker
      .logs()
      .split("\n")
      .filter((line) => line.includes('"email sent"')).length;

  it("the password, the token, the cookie, the CSRF token and the address", SLOW, async () => {
    const sentBefore = emailSentLines();
    const email = uniqueAddress();
    await signUp(email);
    const mail = await worker.waitForMail(email);
    await waitFor(() => emailSentLines() > sentBefore, "the worker's log line of the send");
    const token = tokenFrom(mail) as string;
    const password = goodPassword();
    expect((await verify(token, password)).status).toBe(200);
    const loggedIn = await login(email, password);
    const rawCookie = sessionCookieOf(loggedIn) as string;
    const { csrfToken } = JSON.parse(loggedIn.body) as { csrfToken: string };
    const cookie = cookieFor(rawCookie);
    await api.request("GET", "/auth/me", { headers: { cookie } });
    await login(email, goodPassword()); // a wrong password, which is logged as a failure
    await postJson(api, "/auth/login", { email }, {}); // a shape error
    await api.request("POST", "/auth/logout", {
      headers: { origin: API_ORIGIN, cookie, "x-csrf-token": csrfToken },
    });
    await api.flushLogs();

    const logs = `${api.logs()}\n${worker.logs()}`;
    for (const secret of [password, token, rawCookie, csrfToken, email]) {
      for (const spelling of spellings(secret)) expect(logs).not.toContain(spelling);
    }
    // The control: the check is reading the right stream. The worker's line and the API's request lines are there.
    expect(logs).toContain("email sent");
    expect(logs).toContain("/auth/login");
  });

  it("a broken JSON body holding a sentinel does not put it in the log", SLOW, async () => {
    const sentinel = randomBytes(24).toString("base64url");
    const response = await api.request("POST", "/auth/login", {
      headers: { origin: API_ORIGIN, "content-type": "application/json" },
      body: `{"email":"a@example.test","password":"${sentinel}"`,
    });
    expect(response.status).toBe(400);
    await api.flushLogs();
    expect(api.logs()).not.toContain(sentinel);
    expect(api.logs()).not.toContain(sentinel.slice(0, 12));
  });

  it("a submitted address that fails the shape check stays out of the log", SLOW, async () => {
    const sentinel = `s${randomBytes(12).toString("hex")}@example.test`;
    await postJson(api, "/auth/sign-up", { name: "A\nperson", email: sentinel });
    await api.flushLogs();
    expect(api.logs()).not.toContain(sentinel);
  });
});

// Auth stop 5b (notes N226 and N227): forgot, reset, resend, change password and logout-all with the real worker.

const forgot = (email: string) => postJson(api, "/auth/forgot-password", { email });
const resend = (email: string) => postJson(api, "/auth/resend-verification", { email });
const reset = (token: string, password: string) =>
  postJson(api, "/auth/reset-password", { token, password });
const sessionOf = (response: Awaited<ReturnType<typeof login>>) => ({
  cookie: cookieFor(sessionCookieOf(response) as string),
  csrfToken: (JSON.parse(response.body) as { csrfToken: string }).csrfToken,
});
const linksOf = (mail: { text: string }) =>
  [...mail.text.matchAll(/https?:\/\/\S+/g)].map((match) => match[0]);
const mailCount = (email: string) => worker.mails().filter((mail) => mail.to === email).length;
const emailJobs = async () =>
  (
    await owner.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pgboss.job WHERE name = 'email.send'",
    )
  ).rows[0]!.n;

describe("stop 5b: the whole reset path", () => {
  it(
    "forgot, the email with /reset#token, reset, every old session rejected, login with the new password, and the password-changed email",
    SLOW,
    async () => {
      const { email, password } = await verifiedAccount();
      const first = sessionOf(await login(email, password));
      const second = sessionOf(await login(email, password));
      const before = mailCount(email);

      expectCheckEmail(await forgot(email));
      const mail = await worker.waitForMail(email, before + 1);
      expect(mail.subject).toBe("Reset your password");
      const url = new URL(linksOf(mail)[0] as string);
      expect(url.origin).toBe(API_ORIGIN);
      expect(url.pathname).toBe("/reset");
      expect(url.search).toBe("");
      const token = new URLSearchParams(url.hash.slice(1)).get("token") as string;
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

      const next = goodPassword();
      const done = await reset(token, next);
      expect(done.status).toBe(200);
      expect(sessionCookieOf(done)).toBeUndefined();
      for (const dead of [first, second]) {
        const me = await api.request("GET", "/auth/me", { headers: { cookie: dead.cookie } });
        expect(me.status).toBe(401);
      }
      expect((await login(email, password)).status).toBe(401);
      expect((await login(email, next)).status).toBe(200);
      expect((await reset(token, goodPassword())).status).toBe(400); // a replay

      const changed = await worker.waitForMail(email, before + 2);
      expect(changed.subject).toBe("Your password was changed");
      expect(linksOf(changed)).toEqual([`${API_ORIGIN}/login`, `${API_ORIGIN}/forgot-password`]);
      expect(changed.text).not.toContain("#");
      expect(changed.html).not.toContain("token");
      expect(tokenFrom(changed)).toBeUndefined();
    },
  );

  it(
    "the reset token lasts 1 hour by the database's clock, and only its hash is stored",
    SLOW,
    async () => {
      const { email } = await verifiedAccount();
      const before = mailCount(email);
      await forgot(email);
      const token = tokenFrom(await worker.waitForMail(email, before + 1)) as string;
      const { rows } = await owner.query<{ seconds: number; purpose: string }>(
        "SELECT extract(epoch FROM expires_at - created_at)::int AS seconds, purpose FROM auth_tokens WHERE token_hash = $1",
        [tokenDigest(token)],
      );
      expect(rows).toEqual([{ seconds: 3600, purpose: "password_reset" }]);
      const dump = await owner.query<{ text: string }>("SELECT t::text AS text FROM auth_tokens t");
      const text = dump.rows.map((row) => row.text).join("\n");
      for (const spelling of spellings(token)) expect(text).not.toContain(spelling);
    },
  );

  it(
    "a second forgot replaces the first link: the first is refused and the second works",
    SLOW,
    async () => {
      const { email } = await verifiedAccount();
      const before = mailCount(email);
      await forgot(email);
      const firstToken = tokenFrom(await worker.waitForMail(email, before + 1)) as string;
      await forgot(email);
      const secondToken = tokenFrom(await worker.waitForMail(email, before + 2)) as string;
      expect(firstToken).not.toBe(secondToken);
      expect((await reset(firstToken, goodPassword())).status).toBe(400);
      expect((await reset(secondToken, goodPassword())).status).toBe(200);
    },
  );

  it(
    "forgot for an unverified address sends a verification link, which reset refuses and verify accepts",
    SLOW,
    async () => {
      const email = uniqueAddress();
      await signUp(email);
      await worker.waitForMail(email);
      await forgot(email);
      const mail = await worker.waitForMail(email, 2);
      expect(mail.subject).toBe("Confirm your email address");
      expect(new URL(linksOf(mail)[0] as string).pathname).toBe("/verify");
      expect((await reset(tokenFrom(mail) as string, goodPassword())).status).toBe(400);
      expect((await verify(tokenFrom(mail) as string, goodPassword())).status).toBe(200);
    },
  );
});

describe("stop 5b: resend", () => {
  it(
    "invalidates the earlier link: the first verification token is refused and the resent one works",
    SLOW,
    async () => {
      const email = uniqueAddress();
      await signUp(email);
      const firstToken = tokenFrom(await worker.waitForMail(email, 1)) as string;
      expectCheckEmail(await resend(email));
      const secondToken = tokenFrom(await worker.waitForMail(email, 2)) as string;
      expect(firstToken).not.toBe(secondToken);
      expect((await verify(firstToken, goodPassword())).status).toBe(400);
      expect((await verify(secondToken, goodPassword())).status).toBe(200);
    },
  );

  it(
    "a verified address gets the account-exists email with no token (the owner's decision (2), note N226)",
    SLOW,
    async () => {
      const { email } = await verifiedAccount();
      const before = mailCount(email);
      const tokens = await owner.query<{ n: number }>("SELECT count(*)::int AS n FROM auth_tokens");
      expectCheckEmail(await resend(email));
      const mail = await worker.waitForMail(email, before + 1);
      expect(mail.subject).toBe("You already have an account");
      expect(tokenFrom(mail)).toBeUndefined();
      const after = await owner.query<{ n: number }>("SELECT count(*)::int AS n FROM auth_tokens");
      expect(after.rows[0]!.n).toBe(tokens.rows[0]!.n);
    },
  );

  it("an unknown address gets no email and no job, from resend or forgot", SLOW, async () => {
    const email = uniqueAddress();
    const jobs = await emailJobs();
    expectCheckEmail(await resend(email));
    expectCheckEmail(await forgot(email));
    expect(await emailJobs()).toBe(jobs);
    expect(mailCount(email)).toBe(0);
  });
});

describe("stop 5b: change password with the real worker", () => {
  it("sends the password-changed email, with only the login and reset links", SLOW, async () => {
    const { email, password } = await verifiedAccount();
    const session = sessionOf(await login(email, password));
    const before = mailCount(email);
    const response = await api.request("POST", "/auth/change-password", {
      headers: {
        origin: API_ORIGIN,
        cookie: session.cookie,
        "x-csrf-token": session.csrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ currentPassword: password, newPassword: goodPassword() }),
    });
    expect(response.status).toBe(200);
    const mail = await worker.waitForMail(email, before + 1);
    expect(mail.subject).toBe("Your password was changed");
    expect(linksOf(mail)).toEqual([`${API_ORIGIN}/login`, `${API_ORIGIN}/forgot-password`]);
  });
});

describe("stop 5b: nothing secret reaches a log line, in either process", () => {
  it(
    "the passwords (first, reset, wrong current, changed), the three tokens, the cookies, the CSRF tokens and the address, through every new route",
    SLOW,
    async () => {
      const email = uniqueAddress();
      await signUp(email);
      const verifyToken = tokenFrom(await worker.waitForMail(email, 1)) as string;
      await resend(email);
      const resentToken = tokenFrom(await worker.waitForMail(email, 2)) as string;
      const firstPassword = goodPassword();
      expect((await verify(resentToken, firstPassword)).status).toBe(200);
      await forgot(email);
      const resetToken = tokenFrom(await worker.waitForMail(email, 3)) as string;
      const resetPassword = goodPassword();
      expect((await reset(resetToken, resetPassword)).status).toBe(200);
      await worker.waitForMail(email, 4); // password-changed
      const loggedIn = await login(email, resetPassword);
      const first = sessionOf(loggedIn);
      const firstRaw = sessionCookieOf(loggedIn) as string;
      const changeHeaders = {
        origin: API_ORIGIN,
        cookie: first.cookie,
        "x-csrf-token": first.csrfToken,
        "content-type": "application/json",
      };
      const wrongCurrent = goodPassword();
      await api.request("POST", "/auth/change-password", {
        headers: changeHeaders,
        body: JSON.stringify({ currentPassword: wrongCurrent, newPassword: goodPassword() }),
      });
      const changedPassword = goodPassword();
      const changed = await api.request("POST", "/auth/change-password", {
        headers: changeHeaders,
        body: JSON.stringify({ currentPassword: resetPassword, newPassword: changedPassword }),
      });
      expect(changed.status).toBe(200);
      await worker.waitForMail(email, 5); // password-changed
      const rotatedRaw = sessionCookieOf(changed) as string;
      const rotatedCsrf = (JSON.parse(changed.body) as { csrfToken: string }).csrfToken;
      const out = await api.request("POST", "/auth/logout-all", {
        headers: { origin: API_ORIGIN, cookie: cookieFor(rotatedRaw), "x-csrf-token": rotatedCsrf },
      });
      expect(out.status).toBe(204);
      await reset(resetToken, goodPassword()); // a replay, answered as a refusal
      await api.flushLogs();

      const logs = `${api.logs()}\n${worker.logs()}`;
      for (const secret of [
        verifyToken,
        resentToken,
        resetToken,
        firstPassword,
        resetPassword,
        wrongCurrent,
        changedPassword,
        firstRaw,
        first.csrfToken,
        rotatedRaw,
        rotatedCsrf,
        email,
      ]) {
        for (const spelling of spellings(secret)) expect(logs).not.toContain(spelling);
      }
      // The control: the check reads the right streams.
      expect(logs).toContain("/auth/reset-password");
      expect(logs).toContain("/auth/change-password");
      expect(logs).toContain("/auth/logout-all");
      expect(logs).toContain("email sent");
    },
  );
});
