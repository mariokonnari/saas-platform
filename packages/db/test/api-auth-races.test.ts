import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { withUnscoped, type Database } from "../src/index.js";
import { startApiServer, type ApiServer } from "./support/api-server.js";
import { phc } from "./support/auth.js";
import {
  emailToken,
  goodPassword,
  issueToken,
  loginAs,
  postAs,
  postJson,
  sessionRows,
  storedHash,
  tokenDigest,
  verifiedUser,
  PURPOSE,
} from "./support/auth-flows.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { newUser, openDatabase } from "./support/seed.js";
import { gate, waitFor } from "./support/worker-kit.js";

// The concurrency of the auth layer, on a real database (auth stop 5a; the owner's condition; note N224). The rule under test is ONE LOCK
// ORDER: the users row first, then auth_tokens, user_credentials and sessions. Before it, verification took the token's row and then the
// user's and `issue` the opposite, and the forced interleaving below was a deadlock (40P01) five times of five. No retry exists on purpose,
// so a path that breaks the order fails here, loudly.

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
  app = openDatabase(clones, clone, 4);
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

const INVALID_TOKEN = {
  error: { code: "invalid_or_expired_token", message: "Invalid or expired token" },
};
const verify = (token: string, password: string) =>
  postJson(api, "/auth/verify", { token, password });
const issue = (userId: string, tokenHash: Uint8Array = tokenDigest(emailToken())) =>
  withUnscoped(database, (scope) =>
    scope.authTokens.issue({
      userId,
      purpose: "email_verification",
      tokenHash,
      ttlSeconds: 3600,
    }),
  );
/** How many sessions of THIS database are waiting for a lock. pg_locks is readable by every role, and other test files use other databases. */
const waiters = async (): Promise<number> =>
  (
    await owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
       WHERE NOT l.granted AND a.datname = current_database()`,
    )
  ).rows[0]!.n;
const someoneIsWaiting = () => waitFor(async () => (await waiters()) >= 1, "a session to block");

describe("two verifications of one token", () => {
  it("exactly one success and one generic 400, one credential, verified once", SLOW, async () => {
    const user = await newUser(owner);
    const token = await issueToken(database, user.id);
    const passwords = [goodPassword(), goodPassword()] as const;

    const responses = await Promise.all(passwords.map((password) => verify(token, password)));

    expect(responses.map((response) => response.status).sort()).toEqual([200, 400]);
    const winner = responses.findIndex((response) => response.status === 200);
    const loser = 1 - winner;
    expect(responses[loser]?.comparable()).toEqual(INVALID_TOKEN);
    const credentials = await owner.query("SELECT 1 FROM user_credentials WHERE user_id = $1", [
      user.id,
    ]);
    expect(credentials.rows).toHaveLength(1);
    const { rows } = await owner.query<{ email_verified_at: Date | null }>(
      "SELECT email_verified_at FROM users WHERE id = $1",
      [user.id],
    );
    expect(rows[0]?.email_verified_at).toBeInstanceOf(Date);
    const login = (password: string) =>
      postJson(api, "/auth/login", { email: user.email, password });
    expect((await login(passwords[winner] as string)).status).toBe(200);
    expect((await login(passwords[loser] as string)).status).toBe(401);
    expect(await storedHash(owner, user.id)).toBeDefined();
  });
});

describe("the lock order: verification racing a resend, in either order", () => {
  it(
    "consume holds the user: the issuer waits, then both commit (the forced interleaving that used to deadlock)",
    SLOW,
    async () => {
      for (let round = 1; round <= 3; round += 1) {
        const user = await newUser(owner);
        const token = await issueToken(database, user.id);
        const consumed = gate();
        const proceed = gate();
        const verifying = withUnscoped(database, async (scope) => {
          const result = await scope.authTokens.consume("email_verification", tokenDigest(token));
          consumed.open();
          await proceed.opened;
          await scope.users.markEmailVerified(user.id);
          return result;
        });
        await consumed.opened;
        const newHash = tokenDigest(emailToken());
        const issuing = issue(user.id, newHash);
        await someoneIsWaiting();
        proceed.open();

        const [verified, issued] = await Promise.allSettled([verifying, issuing]);

        expect(verified.status, `round ${round}: verify`).toBe("fulfilled");
        expect(issued.status, `round ${round}: issue`).toBe("fulfilled");
        expect(verified.status === "fulfilled" && verified.value).toEqual({ userId: user.id });
        const live = await owner.query<{ token_hash: Buffer }>(
          "SELECT token_hash FROM auth_tokens WHERE user_id = $1 AND consumed_at IS NULL",
          [user.id],
        );
        expect(live.rows.map((row) => row.token_hash.toString("hex"))).toEqual([
          Buffer.from(newHash).toString("hex"),
        ]);
      }
    },
  );

  it(
    "the issuer holds the user and has replaced the token: consume waits, then finds nothing",
    SLOW,
    async () => {
      const user = await newUser(owner);
      const token = await issueToken(database, user.id);
      const issued = gate();
      const proceed = gate();
      const issuing = withUnscoped(database, async (scope) => {
        await scope.authTokens.issue({
          userId: user.id,
          purpose: "email_verification",
          tokenHash: tokenDigest(emailToken()),
          ttlSeconds: 3600,
        });
        issued.open();
        await proceed.opened;
      });
      await issued.opened;
      const consuming = withUnscoped(database, (scope) =>
        scope.authTokens.consume("email_verification", tokenDigest(token)),
      );
      await someoneIsWaiting();
      proceed.open();

      const [issueResult, consumeResult] = await Promise.allSettled([issuing, consuming]);

      expect(issueResult.status).toBe("fulfilled");
      expect(consumeResult).toEqual({ status: "fulfilled", value: null });
    },
  );

  it(
    "the real route against a resend, 30 rounds in random order: no deadlock, no 500",
    SLOW,
    async () => {
      const statuses = new Set<number>();
      for (let round = 0; round < 30; round += 1) {
        await owner.query("DELETE FROM rate_limits");
        const user = await newUser(owner);
        const token = await issueToken(database, user.id);
        const jitter = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 40));
        const [verified, issued] = await Promise.allSettled([
          jitter().then(() => verify(token, goodPassword())),
          jitter().then(() => issue(user.id)),
        ]);
        expect(issued.status, `round ${round}: issue`).toBe("fulfilled");
        expect(verified.status).toBe("fulfilled");
        const status = verified.status === "fulfilled" ? verified.value.status : 0;
        expect([200, 400], `round ${round}: verify answered ${status}`).toContain(status);
        statuses.add(status);
      }
      expect(statuses.size).toBeGreaterThan(0);
    },
  );

  it(
    "two consumes of two tokens of two users do not wait for each other (control: the lock is per user)",
    SLOW,
    async () => {
      const first = await newUser(owner);
      const second = await newUser(owner);
      const firstToken = await issueToken(database, first.id);
      const secondToken = await issueToken(database, second.id);
      const proceed = gate();
      const holding = withUnscoped(database, async (scope) => {
        await scope.authTokens.consume("email_verification", tokenDigest(firstToken));
        await proceed.opened;
      });
      await expect(
        withUnscoped(database, (scope) =>
          scope.authTokens.consume("email_verification", tokenDigest(secondToken)),
        ),
      ).resolves.toEqual({ userId: second.id });
      proceed.open();
      await holding;
    },
  );
});

// Auth stop 5b (the owner's decision (7), note N226). Reset and resend share no row through the routes (a reset token exists only for a
// verified account, resend issues one only for an unverified one), so the race on a token is reset against FORGOT: a second issue of the
// reset token. The other race that shares rows is reset against change password.

const resetIssue = (userId: string, tokenHash: Uint8Array = tokenDigest(emailToken())) =>
  withUnscoped(database, (scope) =>
    scope.authTokens.issue({ userId, purpose: "password_reset", tokenHash, ttlSeconds: 3600 }),
  );

describe("stop 5b: reset racing forgot (a second issue of the reset token)", () => {
  it(
    "the forced interleaving: the reset's consume holds the user, the issuer waits, then both commit and the new token is the live one",
    SLOW,
    async () => {
      const user = await newUser(owner);
      const token = await issueToken(database, user.id, PURPOSE.reset);
      const consumed = gate();
      const proceed = gate();
      const resetting = withUnscoped(database, async (scope) => {
        const result = await scope.authTokens.consume("password_reset", tokenDigest(token));
        consumed.open();
        await proceed.opened;
        await scope.credentials.set(user.id, phc());
        await scope.sessions.deleteAllForUser(user.id);
        return result;
      });
      await consumed.opened;
      const newHash = tokenDigest(emailToken());
      const issuing = resetIssue(user.id, newHash);
      await someoneIsWaiting();
      proceed.open();

      const [reset, issued] = await Promise.allSettled([resetting, issuing]);

      expect(reset).toEqual({ status: "fulfilled", value: { userId: user.id } });
      expect(issued.status).toBe("fulfilled");
      const live = await owner.query<{ token_hash: Buffer }>(
        "SELECT token_hash FROM auth_tokens WHERE user_id = $1 AND purpose = 'password_reset' AND consumed_at IS NULL",
        [user.id],
      );
      expect(live.rows.map((row) => row.token_hash.toString("hex"))).toEqual([
        Buffer.from(newHash).toString("hex"),
      ]);
    },
  );

  it(
    "the real reset route against an issue, 30 rounds in random order: no deadlock, no 500",
    SLOW,
    async () => {
      for (let round = 0; round < 30; round += 1) {
        await owner.query("DELETE FROM rate_limits");
        const user = await newUser(owner);
        const token = await issueToken(database, user.id, PURPOSE.reset);
        const jitter = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 40));
        const [reset, issued] = await Promise.allSettled([
          jitter().then(() =>
            postJson(api, "/auth/reset-password", { token, password: goodPassword() }),
          ),
          jitter().then(() => resetIssue(user.id)),
        ]);
        expect(issued.status, `round ${round}: issue`).toBe("fulfilled");
        const status = reset.status === "fulfilled" ? reset.value.status : 0;
        expect([200, 400], `round ${round}: reset answered ${status}`).toContain(status);
      }
      await api.flushLogs();
      expect(api.logs()).not.toContain("40P01");
    },
  );
});

describe("stop 5b: reset racing change password", () => {
  it(
    "20 rounds in random order: no deadlock and no 500, and at the end NO session survives and the reset's password is the one that logs in",
    SLOW,
    async () => {
      const changes = new Set<number>();
      for (let round = 0; round < 20; round += 1) {
        await owner.query("DELETE FROM rate_limits");
        const user = await verifiedUser(owner, api, database);
        const session = await loginAs(api, user.email, user.password);
        const token = await issueToken(database, user.id, PURPOSE.reset);
        const resetPassword = goodPassword();
        const jitter = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 40));
        const [reset, changed] = await Promise.all([
          jitter().then(() =>
            postJson(api, "/auth/reset-password", { token, password: resetPassword }),
          ),
          jitter().then(() =>
            postAs(api, "/auth/change-password", session, {
              currentPassword: user.password,
              newPassword: goodPassword(),
            }),
          ),
        ]);
        expect(reset.status, `round ${round}: reset`).toBe(200);
        expect([200, 400, 401], `round ${round}: change answered ${changed.status}`).toContain(
          changed.status,
        );
        changes.add(changed.status);
        // Either the change came first and the reset deleted its new session, or the reset came first and the change was refused.
        expect(await sessionRows(owner, user.id), `round ${round}: sessions`).toBe(0);
        const loginWith = (password: string) =>
          postJson(api, "/auth/login", { email: user.email, password });
        expect(
          (await loginWith(resetPassword)).status,
          `round ${round}: the reset's password`,
        ).toBe(200);
      }
      await api.flushLogs();
      expect(api.logs()).not.toContain("40P01");
      expect(api.logs()).not.toContain('"request failed"');
      expect(changes.size).toBeGreaterThan(0);
    },
  );
});

describe("stop 5b: reset and resend do not wait for each other (control: they share no row)", () => {
  it(
    "while a reset's transaction holds its user, a resend for an unverified user answers and its issue commits",
    SLOW,
    async () => {
      const verified = await newUser(owner);
      const unverified = await newUser(owner);
      const token = await issueToken(database, verified.id, PURPOSE.reset);
      const proceed = gate();
      const consumed = gate();
      const holding = withUnscoped(database, async (scope) => {
        await scope.authTokens.consume("password_reset", tokenDigest(token));
        consumed.open();
        await proceed.opened;
      });
      await consumed.opened;
      try {
        expect(
          (await postJson(api, "/auth/resend-verification", { email: unverified.email })).status,
        ).toBe(202);
        await expect(issue(unverified.id)).resolves.toBeUndefined();
        expect(await waiters()).toBe(0);
      } finally {
        proceed.open();
        await holding;
      }
    },
  );
});

describe("stop 5b: the users row comes FIRST on the reset and change-password paths (the lock order, read from the locks)", () => {
  /**
   * Holds the user's row from a connection of the test, sends the real request, waits until it blocks, and then probes each later row
   * with FOR UPDATE NOWAIT from a third connection. If the path took its users lock first, it holds nothing else while it waits, so every
   * probe succeeds; a path that locked a token, credential or session row before the users row makes a probe fail with 55P03.
   */
  async function probeWhileBlocked(
    userId: string,
    send: () => Promise<{ status: number }>,
    rows: readonly [table: string, where: string, value: unknown][],
  ): Promise<{ locked: string[]; status: number }> {
    const holder = await clone.connect("migration");
    const prober = await clone.connect("migration");
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE", [userId]);
      const pending = send();
      await someoneIsWaiting();
      const locked: string[] = [];
      for (const [table, where, value] of rows) {
        await prober.query("BEGIN");
        try {
          await prober.query(`SELECT 1 FROM ${table} WHERE ${where} FOR UPDATE NOWAIT`, [value]);
        } catch (error) {
          if ((error as { code?: string }).code !== "55P03") throw error;
          locked.push(table);
        } finally {
          await prober.query("ROLLBACK");
        }
      }
      await holder.query("COMMIT");
      return { locked, status: (await pending).status };
    } finally {
      await holder.end();
      await prober.end();
    }
  }

  it(
    "reset: while it waits for the users row it holds no token, credential or session row, then succeeds",
    SLOW,
    async () => {
      const user = await verifiedUser(owner, api, database);
      await loginAs(api, user.email, user.password);
      const token = await issueToken(database, user.id, PURPOSE.reset);
      const { locked, status } = await probeWhileBlocked(
        user.id,
        () => postJson(api, "/auth/reset-password", { token, password: goodPassword() }),
        [
          ["auth_tokens", "token_hash = $1", tokenDigest(token)],
          ["user_credentials", "user_id = $1", user.id],
          ["sessions", "user_id = $1", user.id],
        ],
      );
      expect(locked).toEqual([]);
      expect(status).toBe(200);
    },
  );

  it(
    "change password: while it waits for the users row it holds no credential or session row, then succeeds",
    SLOW,
    async () => {
      const user = await verifiedUser(owner, api, database);
      const session = await loginAs(api, user.email, user.password);
      const { locked, status } = await probeWhileBlocked(
        user.id,
        () =>
          postAs(api, "/auth/change-password", session, {
            currentPassword: user.password,
            newPassword: goodPassword(),
          }),
        [
          ["user_credentials", "user_id = $1", user.id],
          ["sessions", "user_id = $1", user.id],
        ],
      );
      expect(locked).toEqual([]);
      expect(status).toBe(200);
    },
  );

  it(
    "control: the probe does see a lock: a credential row locked by the holder is reported",
    SLOW,
    async () => {
      const user = await verifiedUser(owner, api, database);
      const holder = await clone.connect("migration");
      const prober = await clone.connect("migration");
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM user_credentials WHERE user_id = $1 FOR UPDATE", [
          user.id,
        ]);
        await prober.query("BEGIN");
        await expect(
          prober.query("SELECT 1 FROM user_credentials WHERE user_id = $1 FOR UPDATE NOWAIT", [
            user.id,
          ]),
        ).rejects.toMatchObject({ code: "55P03" });
        await prober.query("ROLLBACK");
        await holder.query("ROLLBACK");
      } finally {
        await holder.end();
        await prober.end();
      }
    },
  );
});
