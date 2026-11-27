import { randomUUID } from "node:crypto";
import type { AuthTokenPurpose } from "@saas/shared";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withUnscoped, type Database } from "../src/index.js";
import { ROLE_NAMES } from "../src/roles/names.js";
import {
  authError,
  digest,
  everythingAbout,
  hex,
  inProcessClock,
  spellings,
  YEAR_MS,
} from "./support/auth.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { newUser, openDatabase } from "./support/seed.js";

// The auth-tokens repository (auth step, stop 1b; ADR 0013 D1; register row 26), through the PUBLIC API as the RUNTIME role.
// Rows are backdated through the MIGRATION role's connection; the process clock is moved to show nothing reads it.

const SLOW = { timeout: 120_000 };
const HOUR = 3600;
const VERIFY: AuthTokenPurpose = "email_verification";
const RESET: AuthTokenPurpose = "password_reset";

const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;
let app: ReturnType<typeof openDatabase>;
let database: Database;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  app = openDatabase(clones, clone, 12); // ten concurrent consumers need ten connections
  database = app.database;
}, SLOW.timeout);
afterAll(async () => {
  await app?.close();
  await owner?.end();
  await clones.finish();
}, 120_000);

const issue = (
  userId: string,
  purpose: AuthTokenPurpose,
  tokenHash = digest(),
  ttlSeconds = HOUR,
) =>
  withUnscoped(database, (scope) =>
    scope.authTokens.issue({ userId, purpose, tokenHash, ttlSeconds }),
  ).then(() => tokenHash);
const consume = (purpose: AuthTokenPurpose, tokenHash: Uint8Array) =>
  withUnscoped(database, (scope) => scope.authTokens.consume(purpose, tokenHash));
const rowsFor = async (userId: string, purpose?: string) =>
  (
    await owner.query(
      `SELECT token_hash, purpose, consumed_at, expires_at, now() AS db_now FROM auth_tokens
        WHERE user_id = $1 AND ($2::text IS NULL OR purpose = $2) ORDER BY created_at, token_hash`,
      [userId, purpose ?? null],
    )
  ).rows as {
    token_hash: Buffer;
    purpose: string;
    consumed_at: Date | null;
    expires_at: Date;
    db_now: Date;
  }[];

describe("issue and consume: a token is its hash, and it works once", SLOW, () => {
  it("an issued token is consumed once and says whose it was (the control), and the table holds its hash", async () => {
    const user = await newUser(owner);
    const tokenHash = await issue(user.id, VERIFY);
    const rows = await rowsFor(user.id);
    expect(rows).toHaveLength(1);
    expect(hex(rows[0]!.token_hash)).toBe(hex(tokenHash));
    expect(rows[0]!.consumed_at).toBeNull();
    expect(
      Math.round((rows[0]!.expires_at.getTime() - rows[0]!.db_now.getTime()) / 1000 / 60),
    ).toBe(60); // an hour from the database's now
    expect(await consume(VERIFY, tokenHash)).toEqual({ userId: user.id });
    expect((await rowsFor(user.id))[0]!.consumed_at).toBeInstanceOf(Date);
  });

  it("REPLAY: a second use of the same token finds nothing, however often it is tried", async () => {
    const user = await newUser(owner);
    const tokenHash = await issue(user.id, RESET);
    expect(await consume(RESET, tokenHash)).toEqual({ userId: user.id });
    for (let i = 0; i < 3; i++) expect(await consume(RESET, tokenHash)).toBeNull();
  });

  it("every way of being wrong is the same answer, null: unknown, malformed, another purpose, and an unknown purpose", async () => {
    const user = await newUser(owner);
    const tokenHash = await issue(user.id, VERIFY);
    expect(await consume(VERIFY, digest())).toBeNull();
    for (const bad of [
      Buffer.alloc(0),
      Buffer.alloc(31),
      Buffer.alloc(33),
      "text",
      null,
      undefined,
      7,
    ]) {
      expect(await consume(VERIFY, bad as Uint8Array), String(bad)).toBeNull();
    }
    expect(await consume(RESET, tokenHash)).toBeNull(); // the WRONG PURPOSE
    expect(await consume("invite" as AuthTokenPurpose, tokenHash)).toBeNull(); // not a purpose at all
    expect((await rowsFor(user.id))[0]!.consumed_at).toBeNull(); // none of those burned the token
    expect(await consume(VERIFY, tokenHash)).toEqual({ userId: user.id }); // and the right use still works
  });

  it("EXPIRY is the database clock: an expired token is refused although its row is there, and the right purpose cannot revive it", async () => {
    const user = await newUser(owner);
    const tokenHash = await issue(user.id, VERIFY);
    await owner.query(
      "UPDATE auth_tokens SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second' WHERE token_hash = $1",
      [tokenHash],
    );
    expect(await consume(VERIFY, tokenHash)).toBeNull();
    const [row] = await rowsFor(user.id);
    expect(row!.consumed_at).toBeNull(); // refused, and not marked used
  });

  it("the answer follows the DATABASE clock: a process a year ahead or behind consumes a live token and refuses an expired one", async () => {
    const user = await newUser(owner);
    const stale = await issue(user.id, VERIFY);
    await owner.query(
      "UPDATE auth_tokens SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second' WHERE token_hash = $1",
      [stale],
    );
    for (const offset of [YEAR_MS, -YEAR_MS]) {
      const live = await issue(user.id, RESET);
      await inProcessClock(offset, async () => {
        expect(await consume(VERIFY, stale), `stale, offset ${offset}`).toBeNull();
        expect(await consume(RESET, live), `live, offset ${offset}`).toEqual({ userId: user.id });
      });
    }
    // A token ISSUED by a process with a wrong clock still expires `ttl` after the database's now.
    const issued = await inProcessClock(YEAR_MS, () => issue(user.id, RESET, digest(), HOUR));
    const row = (await rowsFor(user.id, RESET)).find((r) => hex(r.token_hash) === hex(issued))!;
    expect(Math.abs(row.expires_at.getTime() - (row.db_now.getTime() + HOUR * 1000))).toBeLessThan(
      60_000,
    );
  });

  it("a rollback of the caller's transaction un-uses the token: the consume is part of it", async () => {
    const user = await newUser(owner);
    const tokenHash = await issue(user.id, VERIFY);
    await expect(
      withUnscoped(database, async (scope) => {
        expect(await scope.authTokens.consume(VERIFY, tokenHash)).toEqual({ userId: user.id });
        throw new Error("the rest of the flow failed");
      }),
    ).rejects.toThrow("the rest of the flow failed");
    expect(await consume(VERIFY, tokenHash)).toEqual({ userId: user.id }); // still live, and now used
  });
});

describe("single use under concurrency: exactly one winner", SLOW, () => {
  it("10 concurrent consumers of ONE token: exactly one gets the user, nine get null, and the row is consumed once", async () => {
    const user = await newUser(owner);
    const tokenHash = await issue(user.id, VERIFY);
    const results = await Promise.all(Array.from({ length: 10 }, () => consume(VERIFY, tokenHash)));
    expect(results.filter((r) => r !== null)).toEqual([{ userId: user.id }]);
    expect(results.filter((r) => r === null)).toHaveLength(9);
    expect((await rowsFor(user.id))[0]!.consumed_at).toBeInstanceOf(Date);
  });

  it("repeated, to be sure it is not luck: 5 rounds of 10 concurrent consumers, each with exactly one winner", async () => {
    for (let round = 0; round < 5; round++) {
      const user = await newUser(owner);
      const tokenHash = await issue(user.id, RESET);
      const results = await Promise.all(
        Array.from({ length: 10 }, () => consume(RESET, tokenHash)),
      );
      expect(
        results.filter((r) => r !== null),
        `round ${round}`,
      ).toHaveLength(1);
    }
  });
});

describe("issue: one live token per user and purpose", SLOW, () => {
  it("a second issue REPLACES the first: the first link stops working, the second works (a resend)", async () => {
    const user = await newUser(owner);
    const first = await issue(user.id, VERIFY);
    const second = await issue(user.id, VERIFY);
    expect((await rowsFor(user.id, VERIFY)).filter((r) => r.consumed_at === null)).toHaveLength(1);
    expect(await consume(VERIFY, first)).toBeNull();
    expect(await consume(VERIFY, second)).toEqual({ userId: user.id });
  });

  it("the purposes do not replace each other, and another user's token is never touched (cross-user)", async () => {
    const a = await newUser(owner);
    const b = await newUser(owner);
    const aVerify = await issue(a.id, VERIFY);
    const aReset = await issue(a.id, RESET);
    const bVerify = await issue(b.id, VERIFY);
    await issue(a.id, VERIFY); // replaces a's verification token only
    expect(await consume(VERIFY, aVerify)).toBeNull();
    expect(await consume(RESET, aReset)).toEqual({ userId: a.id });
    expect(await consume(VERIFY, bVerify)).toEqual({ userId: b.id }); // user B's token is untouched
  });

  it("a consumed token does not block the next issue, and the consumed row stays until it expires", async () => {
    const user = await newUser(owner);
    const first = await issue(user.id, RESET);
    expect(await consume(RESET, first)).toEqual({ userId: user.id });
    const second = await issue(user.id, RESET);
    const rows = await rowsFor(user.id, RESET);
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.consumed_at === null).map((r) => hex(r.token_hash))).toEqual([
      hex(second),
    ]);
  });

  it("concurrent issues for ONE user and purpose all succeed and leave exactly one live token (no unique violation reaches the caller)", async () => {
    const user = await newUser(owner);
    const hashes = Array.from({ length: 6 }, () => digest());
    await Promise.all(hashes.map((tokenHash) => issue(user.id, VERIFY, tokenHash)));
    const live = (await rowsFor(user.id, VERIFY)).filter((r) => r.consumed_at === null);
    expect(live).toHaveLength(1);
    expect(hashes.map(hex)).toContain(hex(live[0]!.token_hash));
  });

  it("refuses bad input before any statement (INVALID_INPUT) and an unknown user (NO_SUCH_USER), with no value in the error", async () => {
    const user = await newUser(owner);
    const tokenHash = digest();
    for (const input of [
      { userId: user.id, purpose: VERIFY, tokenHash: Buffer.alloc(31), ttlSeconds: HOUR },
      { userId: "not-a-uuid", purpose: VERIFY, tokenHash, ttlSeconds: HOUR },
      { userId: user.id, purpose: "invite" as AuthTokenPurpose, tokenHash, ttlSeconds: HOUR },
      { userId: user.id, purpose: VERIFY, tokenHash, ttlSeconds: 0 },
      { userId: user.id, purpose: VERIFY, tokenHash, ttlSeconds: 1.5 },
      { userId: user.id, purpose: VERIFY, tokenHash, ttlSeconds: 1e12 },
    ]) {
      const error = await authError(() =>
        withUnscoped(database, (scope) => scope.authTokens.issue(input)),
      );
      expect(error.code).toBe("INVALID_INPUT");
    }
    expect(await rowsFor(user.id)).toHaveLength(0);
    const stranger = await authError(() => issue(randomUUID(), VERIFY, tokenHash));
    expect(stranger.code).toBe("NO_SUCH_USER");
    for (const secret of spellings(tokenHash))
      expect(everythingAbout(stranger)).not.toContain(secret);
    await issue(user.id, VERIFY, tokenHash); // control: the same hash for a real user
  });

  it("a repeated hash (23505) is refused with the SQLSTATE and no value", async () => {
    const a = await newUser(owner);
    const b = await newUser(owner);
    const tokenHash = await issue(a.id, VERIFY);
    const error = await authError(() => issue(b.id, VERIFY, tokenHash));
    expect(error.code).toBe("23505");
    for (const secret of spellings(tokenHash)) expect(everythingAbout(error)).not.toContain(secret);
  });
});

describe("deleteExpired: hygiene that removes only expired tokens", SLOW, () => {
  it("removes expired tokens (consumed or not) and leaves the live ones, in a clone of its own", async () => {
    const own = await clones.create();
    const ownOwner = await own.connect("migration");
    const ownApp = openDatabase(clones, own, 3);
    try {
      const user = await newUser(ownOwner);
      const mk = async (purpose: AuthTokenPurpose) => {
        const tokenHash = digest();
        await withUnscoped(ownApp.database, (scope) =>
          scope.authTokens.issue({ userId: user.id, purpose, tokenHash, ttlSeconds: HOUR }),
        );
        return tokenHash;
      };
      const live = await mk(VERIFY);
      const expired = await mk(RESET);
      await ownOwner.query(
        "UPDATE auth_tokens SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second' WHERE token_hash = $1",
        [expired],
      );
      expect(
        await withUnscoped(ownApp.database, (scope) => scope.authTokens.deleteExpired(100)),
      ).toBe(1);
      const left = await ownOwner.query<{ token_hash: Buffer }>(
        "SELECT token_hash FROM auth_tokens",
      );
      expect(left.rows.map((row) => hex(row.token_hash))).toEqual([hex(live)]);
    } finally {
      await ownApp.close();
      await ownOwner.end();
    }
  });

  it("deleting a user as the owner takes its tokens with it (the cascade), seen through the repository", async () => {
    const user = await newUser(owner);
    const tokenHash = await issue(user.id, VERIFY);
    await owner.query("DELETE FROM users WHERE id = $1", [user.id]);
    expect(await consume(VERIFY, tokenHash)).toBeNull();
  });
});

describe(
  "issue depends on the runtime role's UPDATE on users.email_verified_at (note N199)",
  SLOW,
  () => {
    // `issue` locks the user's row with SELECT ... FOR NO KEY UPDATE, and PostgreSQL requires UPDATE on at least one column of the
    // table for that. The runtime role had exactly one such column (migration 0004); migration 0009 (orgs-and-invites stop 4b) adds
    // name and updated_at, so narrowing means revoking all three. If a later migration narrows them, `issue` does not misbehave
    // quietly: it fails as a whole with SQLSTATE 42501, inside the caller's transaction, so nothing is written.
    it("with the grant narrowed (as the owner, in a clone of its own) issue and consume fail with 42501 and change nothing; an unknown token is still nothing; with the grant back both work", async () => {
      const own = await clones.create();
      const ownOwner = await own.connect("migration");
      const ownApp = openDatabase(clones, own, 3);
      try {
        const user = await newUser(ownOwner);
        const issueOwn = (tokenHash: Uint8Array) =>
          withUnscoped(ownApp.database, (scope) =>
            scope.authTokens.issue({
              userId: user.id,
              purpose: VERIFY,
              tokenHash,
              ttlSeconds: HOUR,
            }),
          );
        const first = digest();
        await issueOwn(first); // the control: with the grant, it works

        await ownOwner.query(
          `REVOKE UPDATE (email_verified_at, name, updated_at) ON users FROM ${ROLE_NAMES.runtime}`,
        );
        const refused = await authError(() => issueOwn(digest()));
        expect(refused.code).toBe("42501");
        expect(refused.operation).toBe("authTokens.issue");
        expect(refused.message).toBe("authTokens.issue failed (42501)");
        // Nothing was written, and the earlier live token is still the live one (the replacement is all-or-nothing).
        const rows = await ownOwner.query<{ token_hash: Buffer }>(
          "SELECT token_hash FROM auth_tokens WHERE user_id = $1 AND consumed_at IS NULL",
          [user.id],
        );
        expect(rows.rows.map((r) => hex(r.token_hash))).toEqual([hex(first)]);
        // consume locks the users row too (the lock order, note N224), so it needs the same grant and fails the same way.
        const consumeOwn = (tokenHash: Uint8Array) =>
          withUnscoped(ownApp.database, (scope) => scope.authTokens.consume(VERIFY, tokenHash));
        const refusedConsume = await authError(() => consumeOwn(first));
        expect(refusedConsume.code).toBe("42501");
        expect(refusedConsume.operation).toBe("authTokens.consume");
        expect(refusedConsume.message).toBe("authTokens.consume failed (42501)");
        const stillLive = await ownOwner.query(
          "SELECT 1 FROM auth_tokens WHERE token_hash = $1 AND consumed_at IS NULL",
          [first],
        );
        expect(stillLive.rows).toHaveLength(1);
        // An unknown token stops before the lock, so it is still "nothing" and not an error.
        expect(await consumeOwn(digest())).toBeNull();

        await ownOwner.query(
          `GRANT UPDATE (email_verified_at, name, updated_at) ON users TO ${ROLE_NAMES.runtime}`,
        );
        expect(await consumeOwn(first)).toEqual({ userId: user.id }); // the control: with the grant back, consume works
        await issueOwn(digest()); // and so does issue
      } finally {
        await ownApp.close();
        await ownOwner.end();
      }
    });
  },
);
