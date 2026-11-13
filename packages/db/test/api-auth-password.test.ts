import { createHmac, randomBytes } from "node:crypto";
import { RATE_LIMIT_BUCKETS } from "@saas/shared";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import type { Database } from "../src/index.js";
import { phc } from "./support/auth.js";
import {
  API_ORIGIN,
  sessionFor,
  startApiServer,
  withinOneWindow,
  type ApiResponse,
  type ApiServer,
} from "./support/api-server.js";
import {
  derivationGate,
  goodPassword,
  hasSetCookie,
  INVALID_CURRENT_PASSWORD_BODY,
  issueToken,
  jobTemplates,
  loginAs,
  postAs,
  postJson,
  sessionCookieOf,
  sessionRows,
  storedHash,
  verifiedUser,
  type LoggedIn,
  PURPOSE,
} from "./support/auth-flows.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { openDatabase } from "./support/seed.js";
import { waitFor } from "./support/worker-kit.js";

// Change password and log out everywhere through the real API on a real database (auth stop 5b; ADR 0013, ADR 0003 "a password change
// revokes the user's other sessions and rotates the current session id"; the owner's decisions (6) and (8), note N226). The forced
// interleavings hold the change's check of the current password in the child's password gate, run a competing write, and then let the check
// go: the competing write is then committed between the check and the change's transaction, which is the window decision (8) closes.

const SLOW = { timeout: 120_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;
let app: ReturnType<typeof openDatabase>;
let database: Database;
let api: ApiServer;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  app = openDatabase(clones, clone, 2);
  database = app.database;
  api = await startApiServer(clones, clone);
}, SLOW.timeout);
afterAll(async () => {
  await api?.stop();
  await app?.close();
  await owner?.end();
  await clones.finish();
}, 120_000);
beforeEach(async (context) => {
  context.onTestFailed(() => {
    console.error(`--- the API child's log ---\n${api.logs()}`);
  });
  await owner.query("DELETE FROM rate_limits");
});

const change = (session: LoggedIn, currentPassword: string, newPassword: string) =>
  postAs(api, "/auth/change-password", session, { currentPassword, newPassword });
const me = (session: Pick<LoggedIn, "cookie">) =>
  api.request("GET", "/auth/me", { headers: { cookie: session.cookie } });
const login = (email: string, password: string) =>
  postJson(api, "/auth/login", { email, password });
const REJECTED = (code: string) => ({
  error: { code, message: "The password does not meet the requirements" },
});
const UNAUTHORIZED = { error: { code: "unauthorized", message: "Authentication required" } };
const clearsCookie = (response: ApiResponse) =>
  (response.headers["set-cookie"] ?? []).some(
    (line) => /^__Host-sid=;/.test(line) && /Max-Age=0|Expires=/i.test(line),
  );

describe("POST /auth/change-password: success", () => {
  it(
    "rotates the current session (a new id and CSRF token), kills every other session and the old cookie, and the new pair works",
    SLOW,
    async () => {
      const user = await verifiedUser(owner, api, database);
      const current = await loginAs(api, user.email, user.password);
      const other = await loginAs(api, user.email, user.password);
      const next = goodPassword();

      const response = await change(current, user.password, next);

      expect(response.status).toBe(200);
      const { csrfToken } = JSON.parse(response.body) as { csrfToken: string };
      expect(Object.keys(JSON.parse(response.body))).toEqual(["csrfToken"]);
      expect(csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(csrfToken).not.toBe(current.csrfToken);
      const rawId = sessionCookieOf(response) as string;
      expect(rawId).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(rawId).not.toBe(current.rawId);
      const rotated: LoggedIn = { rawId, cookie: `__Host-sid=${rawId}`, csrfToken };

      // The old cookie and the other session are dead; exactly one session remains: the new one.
      expect((await me(current)).status).toBe(401);
      expect((await me(other)).status).toBe(401);
      expect(await sessionRows(owner, user.id)).toBe(1);
      // The new cookie reads, and the new CSRF token is the one that writes: the old token with the new cookie is refused.
      expect((await me(rotated)).status).toBe(200);
      expect(JSON.parse((await me(rotated)).body).csrfToken).toBe(csrfToken);
      expect(
        (await postAs(api, "/auth/logout", { ...rotated, csrfToken: current.csrfToken })).status,
      ).toBe(403);
      expect((await postAs(api, "/auth/logout", rotated)).status).toBe(204);
      // The new password logs in, the old one does not; and the password-changed email was enqueued.
      expect((await login(user.email, next)).status).toBe(200);
      expect((await login(user.email, user.password)).status).toBe(401);
      expect(await jobTemplates(owner, user.id)).toEqual(["password-changed"]);
    },
  );

  it("another user's sessions are untouched (cross-user)", SLOW, async () => {
    const user = await verifiedUser(owner, api, database);
    const bystander = await verifiedUser(owner, api, database);
    const theirs = await loginAs(api, bystander.email, bystander.password);
    const mine = await loginAs(api, user.email, user.password);
    expect((await change(mine, user.password, goodPassword())).status).toBe(200);
    expect((await me(theirs)).status).toBe(200);
  });
});

describe("POST /auth/change-password: each refusal has one answer", () => {
  it(
    "a wrong current password: one 400 invalid_current_password, the cookie kept, nothing changed",
    SLOW,
    async () => {
      const user = await verifiedUser(owner, api, database);
      const session = await loginAs(api, user.email, user.password);
      const other = await loginAs(api, user.email, user.password);
      const hash = await storedHash(owner, user.id);

      const responses = [
        await change(session, goodPassword(), goodPassword()),
        await change(session, "", goodPassword()),
      ];
      for (const response of responses) {
        expect(response.status).toBe(400);
        expect(response.comparable()).toEqual(INVALID_CURRENT_PASSWORD_BODY);
        expect(hasSetCookie(response)).toBe(false);
      }
      expect(responses[0]?.comparable()).toEqual(responses[1]?.comparable());
      expect(await storedHash(owner, user.id)).toBe(hash);
      expect((await me(session)).status).toBe(200);
      expect((await me(other)).status).toBe(200);
      expect(await jobTemplates(owner, user.id)).toEqual([]);
    },
  );

  it.each([
    ["too short", () => randomBytes(3).toString("hex"), "password_too_short"],
    ["too long", () => "a".repeat(129), "password_too_long"],
  ])(
    "a new password %s: its code before any hash, nothing changed",
    SLOW,
    async (_name, password, code) => {
      const user = await verifiedUser(owner, api, database);
      const session = await loginAs(api, user.email, user.password);
      const hash = await storedHash(owner, user.id);
      const response = await change(session, user.password, password());
      expect(response.status).toBe(400);
      expect(response.comparable()).toEqual(REJECTED(code));
      expect(await storedHash(owner, user.id)).toBe(hash);
      expect((await me(session)).status).toBe(200);
    },
  );

  it("a new password equal to the address: the generic code, nothing changed", SLOW, async () => {
    const user = await verifiedUser(owner, api, database);
    const session = await loginAs(api, user.email, user.password);
    const response = await change(session, user.password, user.email);
    expect(response.status).toBe(400);
    expect(response.comparable()).toEqual(REJECTED("password_rejected"));
  });

  it(
    "no CSRF token: 403, and no cookie at all: the one 401 (the guards, before any password work)",
    SLOW,
    async () => {
      const user = await verifiedUser(owner, api, database);
      const session = await loginAs(api, user.email, user.password);
      const body = JSON.stringify({ currentPassword: user.password, newPassword: goodPassword() });
      const noToken = await api.request("POST", "/auth/change-password", {
        headers: { origin: API_ORIGIN, cookie: session.cookie, "content-type": "application/json" },
        body,
      });
      expect(noToken.status).toBe(403);
      const noCookie = await api.request("POST", "/auth/change-password", {
        headers: { origin: API_ORIGIN, "content-type": "application/json" },
        body,
      });
      expect(noCookie.status).toBe(401);
      expect(noCookie.comparable()).toEqual(UNAUTHORIZED);
      expect((await login(user.email, user.password)).status).toBe(200);
    },
  );

  it("an extra field or the flow table's short names are the shape 400", SLOW, async () => {
    const user = await verifiedUser(owner, api, database);
    const session = await loginAs(api, user.email, user.password);
    for (const body of [
      { current: user.password, new: goodPassword() },
      { currentPassword: user.password },
    ]) {
      const response = await postAs(api, "/auth/change-password", session, body);
      expect(response.status).toBe(400);
      expect(response.comparable()).toEqual({
        error: { code: "bad_request", message: "Bad request" },
      });
    }
  });
});

describe("POST /auth/change-password: the per-user limit (the owner's decision (6), note N226)", () => {
  const MAX = RATE_LIMIT_BUCKETS["change-password-account"].max;

  it(
    `${MAX} attempts an hour per USER: the next is 429 even with the right password, and it derives nothing`,
    SLOW,
    async () => {
      await withinOneWindow(owner, async () => {
        const user = await verifiedUser(owner, api, database);
        const session = await loginAs(api, user.email, user.password);
        for (let i = 0; i < MAX; i += 1) {
          expect((await change(session, goodPassword(), goodPassword())).status).toBe(400);
        }
        const derivations = JSON.parse(
          (await api.request("GET", "/test/derivations")).body,
        ).derivations;
        const over = await change(session, user.password, goodPassword());
        expect(over.status).toBe(429);
        expect(over.comparable()).toEqual({
          error: { code: "rate_limited", message: "Too many requests" },
        });
        expect(JSON.parse((await api.request("GET", "/test/derivations")).body).derivations).toBe(
          derivations,
        );
        expect((await login(user.email, user.password)).status).toBe(200);
      });
    },
  );

  it(
    "the limit follows the user, not the session: a second session of the same user is limited too",
    SLOW,
    async () => {
      await withinOneWindow(owner, async () => {
        const user = await verifiedUser(owner, api, database);
        const first = await loginAs(api, user.email, user.password);
        const second = await loginAs(api, user.email, user.password);
        for (let i = 0; i < MAX; i += 1) await change(first, goodPassword(), goodPassword());
        expect((await change(second, goodPassword(), goodPassword())).status).toBe(429);
      });
    },
  );

  it("another user is not limited by it (control)", SLOW, async () => {
    await withinOneWindow(owner, async () => {
      const user = await verifiedUser(owner, api, database);
      const bystander = await verifiedUser(owner, api, database);
      const session = await loginAs(api, user.email, user.password);
      const theirs = await loginAs(api, bystander.email, bystander.password);
      for (let i = 0; i < MAX + 1; i += 1) await change(session, goodPassword(), goodPassword());
      expect((await change(theirs, bystander.password, goodPassword())).status).toBe(200);
    });
  });

  it(
    "the table holds the HMAC of `user|<id>` under the bucket, and no key of another kind for the same value",
    SLOW,
    async () => {
      await withinOneWindow(owner, async () => {
        const user = await verifiedUser(owner, api, database);
        const session = await loginAs(api, user.email, user.password);
        await change(session, goodPassword(), goodPassword());
        const keyed = (material: string) =>
          createHmac("sha256", api.rateLimitKey).update(material).digest();
        const { rows } = await owner.query<{ bucket: string; key_hash: Buffer }>(
          "SELECT bucket, key_hash FROM rate_limits WHERE bucket = 'change-password-account'",
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]!.key_hash.equals(keyed(`user|${user.id}`))).toBe(true);
        for (const other of [
          `account|${user.id}`,
          `account|${user.email.toLowerCase()}`,
          user.id,
        ]) {
          expect(rows[0]!.key_hash.equals(keyed(other))).toBe(false);
        }
      });
    },
  );

  it("logout-all is not limited: it is a session route with no buckets", SLOW, async () => {
    const routes = JSON.parse((await api.request("GET", "/test/routes")).body) as {
      url: string;
      rateLimit: string[];
    }[];
    expect(routes.find((route) => route.url === "/auth/logout-all")?.rateLimit).toEqual([]);
    expect(routes.find((route) => route.url === "/auth/change-password")?.rateLimit).toEqual([
      "change-password-account",
    ]);
  });
});

describe("POST /auth/change-password: a write between the check and the update (the owner's decision (8), note N226)", () => {
  /**
   * Starts a change and waits until its check of the current password is held in the gate (the credential was already read). Returns the
   * pending response. The caller then makes a competing write, and finally lets everything go.
   */
  async function changeHeldInItsCheck(
    session: LoggedIn,
    currentPassword: string,
    newPassword: string,
  ) {
    const gate = derivationGate(api);
    await gate.hold();
    const pending = change(session, currentPassword, newPassword);
    await waitFor(async () => (await gate.held()) === 1, "the change's check to be held");
    return { pending, gate };
  }

  it(
    "a RESET commits in between: the change is refused (400 invalid_current_password), no session is created, and the reset's password stands",
    SLOW,
    async () => {
      const user = await verifiedUser(owner, api, database);
      const session = await loginAs(api, user.email, user.password);
      const { pending, gate } = await changeHeldInItsCheck(session, user.password, goodPassword());

      // The reset's own hash is the second derivation; let only that one run, so the reset commits while the change still waits.
      const token = await issueToken(database, user.id, PURPOSE.reset);
      const resetPassword = goodPassword();
      const resetting = postJson(api, "/auth/reset-password", { token, password: resetPassword });
      await waitFor(async () => (await gate.held()) === 2, "the reset's hash to be held");
      await gate.releaseLast();
      expect((await resetting).status).toBe(200);
      const afterReset = await storedHash(owner, user.id);
      await gate.releaseAll();

      const response = await pending;

      expect(response.status).toBe(400);
      expect(response.comparable()).toEqual(INVALID_CURRENT_PASSWORD_BODY);
      expect(hasSetCookie(response)).toBe(false);
      expect(await sessionRows(owner, user.id)).toBe(0);
      expect(await storedHash(owner, user.id)).toBe(afterReset);
      expect((await login(user.email, resetPassword)).status).toBe(200);
      expect((await login(user.email, user.password)).status).toBe(401);
      expect(await jobTemplates(owner, user.id)).toEqual(["password-changed"]);
    },
  );

  it(
    "a LOGOUT-ALL commits in between: the one 401 that clears the cookie, the credential rolls back, no session is created",
    SLOW,
    async () => {
      const user = await verifiedUser(owner, api, database);
      const session = await loginAs(api, user.email, user.password);
      const elsewhere = await loginAs(api, user.email, user.password);
      const hash = await storedHash(owner, user.id);
      const { pending, gate } = await changeHeldInItsCheck(session, user.password, goodPassword());

      expect((await postAs(api, "/auth/logout-all", elsewhere)).status).toBe(204);
      await gate.releaseAll();
      const response = await pending;

      expect(response.status).toBe(401);
      expect(response.comparable()).toEqual(UNAUTHORIZED);
      expect(clearsCookie(response)).toBe(true);
      expect(await sessionRows(owner, user.id)).toBe(0);
      expect(await storedHash(owner, user.id)).toBe(hash);
      expect((await login(user.email, user.password)).status).toBe(200);
      expect(await jobTemplates(owner, user.id)).toEqual([]);
    },
  );

  it(
    "the credential alone changes in between (another writer, the session kept): the same 400, and the other hash is not overwritten",
    SLOW,
    async () => {
      const user = await verifiedUser(owner, api, database);
      const session = await loginAs(api, user.email, user.password);
      const { pending, gate } = await changeHeldInItsCheck(session, user.password, goodPassword());

      const written = phc();
      await owner.query("UPDATE user_credentials SET password_hash = $2 WHERE user_id = $1", [
        user.id,
        written,
      ]);
      await gate.releaseAll();
      const response = await pending;

      expect(response.status).toBe(400);
      expect(response.comparable()).toEqual(INVALID_CURRENT_PASSWORD_BODY);
      expect(await storedHash(owner, user.id)).toBe(written);
      // This one has no reset to end the session, so only the re-read refused the change: the session is still the one it was.
      expect((await me(session)).status).toBe(200);
      expect(await sessionRows(owner, user.id)).toBe(1);
    },
  );

  it("control: with nothing in between, the held change succeeds", SLOW, async () => {
    const user = await verifiedUser(owner, api, database);
    const session = await loginAs(api, user.email, user.password);
    const { pending, gate } = await changeHeldInItsCheck(session, user.password, goodPassword());
    await gate.releaseAll();
    expect((await pending).status).toBe(200);
  });
});

describe("POST /auth/logout-all", () => {
  it(
    "deletes every session of the user, this one included, clears the cookie, 204; another user's survives",
    SLOW,
    async () => {
      const user = await verifiedUser(owner, api, database);
      const sessions = [
        await loginAs(api, user.email, user.password),
        await loginAs(api, user.email, user.password),
        await loginAs(api, user.email, user.password),
      ];
      const bystander = await verifiedUser(owner, api, database);
      const theirs = await sessionFor(database, bystander.id);

      const response = await postAs(api, "/auth/logout-all", sessions[0]!);

      expect(response.status).toBe(204);
      expect(response.body).toBe("");
      expect(clearsCookie(response)).toBe(true);
      expect(await sessionRows(owner, user.id)).toBe(0);
      for (const dead of sessions) expect((await me(dead)).status).toBe(401);
      expect((await me({ cookie: theirs.cookie })).status).toBe(200);
      // The password is unchanged: logging in again works.
      expect((await login(user.email, user.password)).status).toBe(200);
    },
  );

  it(
    "a repeat with the dead cookie gets the guard's 401, which clears the cookie too (as logout, note N221)",
    SLOW,
    async () => {
      const user = await verifiedUser(owner, api, database);
      const session = await loginAs(api, user.email, user.password);
      expect((await postAs(api, "/auth/logout-all", session)).status).toBe(204);
      const again = await postAs(api, "/auth/logout-all", session);
      expect(again.status).toBe(401);
      expect(clearsCookie(again)).toBe(true);
    },
  );

  it("needs the CSRF token: without it 403 and nothing is deleted", SLOW, async () => {
    const user = await verifiedUser(owner, api, database);
    const session = await loginAs(api, user.email, user.password);
    const response = await api.request("POST", "/auth/logout-all", {
      headers: { origin: API_ORIGIN, cookie: session.cookie },
    });
    expect(response.status).toBe(403);
    expect(await sessionRows(owner, user.id)).toBe(1);
    expect(
      (
        await postAs(api, "/auth/logout-all", {
          ...session,
          csrfToken: randomBytes(32).toString("base64url"),
        })
      ).status,
    ).toBe(403);
    expect(await sessionRows(owner, user.id)).toBe(1);
  });

  it(
    "success and refusal carry no-store and nosniff, and so does change password",
    SLOW,
    async () => {
      const user = await verifiedUser(owner, api, database);
      const session = await loginAs(api, user.email, user.password);
      const responses = [
        await change(session, goodPassword(), goodPassword()),
        await change(session, user.password, goodPassword()),
      ];
      const rawId = sessionCookieOf(responses[1]!) as string;
      const rotated = {
        rawId,
        cookie: `__Host-sid=${rawId}`,
        csrfToken: JSON.parse(responses[1]!.body).csrfToken as string,
      };
      responses.push(
        await postAs(api, "/auth/logout-all", rotated),
        await postAs(api, "/auth/logout-all", rotated),
      );
      expect(responses.map((response) => response.status)).toEqual([400, 200, 204, 401]);
      for (const response of responses) {
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(response.headers["x-content-type-options"]).toBe("nosniff");
      }
    },
  );
});
