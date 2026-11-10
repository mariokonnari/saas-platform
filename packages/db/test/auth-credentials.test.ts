import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withUnscoped, type Database } from "../src/index.js";
import {
  authError,
  everythingAbout,
  inProcessClock,
  phc,
  spellings,
  YEAR_MS,
} from "./support/auth.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { newUser, openDatabase } from "./support/seed.js";
import { waitFor } from "./support/worker-kit.js";

// The credentials repository (auth step, stop 1b; ADR 0013 D2; register row 28), through the PUBLIC API as the RUNTIME role.

const SLOW = { timeout: 120_000 };

const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;
let app: ReturnType<typeof openDatabase>;
let database: Database;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  app = openDatabase(clones, clone, 4);
  database = app.database;
}, SLOW.timeout);
afterAll(async () => {
  await app?.close();
  await owner?.end();
  await clones.finish();
}, 120_000);

const get = (userId: string) => withUnscoped(database, (scope) => scope.credentials.get(userId));
const set = (userId: string, hash: string) =>
  withUnscoped(database, (scope) => scope.credentials.set(userId, hash));
const changedAt = async (userId: string) =>
  (
    await owner.query(
      "SELECT password_changed_at, now() AS db_now FROM user_credentials WHERE user_id = $1",
      [userId],
    )
  ).rows[0] as { password_changed_at: Date; db_now: Date };

describe("credentials: one argon2id hash per user", SLOW, () => {
  it("a user with no password has none (null), a non-uuid names no user, and set creates it (the control)", async () => {
    const user = await newUser(owner);
    expect(await get(user.id)).toBeNull();
    expect(await get("not-a-uuid")).toBeNull();
    expect(await get(randomUUID())).toBeNull();
    const hash = phc();
    await set(user.id, hash);
    const found = await get(user.id);
    expect(found?.passwordHash).toBe(hash);
    expect(found?.passwordChangedAt).toBeInstanceOf(Date);
    const { password_changed_at, db_now } = await changedAt(user.id);
    expect(db_now.getTime() - password_changed_at.getTime()).toBeLessThan(60_000);
  });

  it("set REPLACES: the new hash is returned, one row remains, and password_changed_at moves to the database's now", async () => {
    const user = await newUser(owner);
    await set(user.id, phc());
    await owner.query(
      "UPDATE user_credentials SET password_changed_at = now() - interval '30 days' WHERE user_id = $1",
      [user.id],
    );
    const before = await changedAt(user.id);
    const next = phc();
    await set(user.id, next);
    expect((await get(user.id))?.passwordHash).toBe(next);
    const after = await changedAt(user.id);
    expect(after.password_changed_at.getTime()).toBeGreaterThan(
      before.password_changed_at.getTime(),
    );
    expect(after.db_now.getTime() - after.password_changed_at.getTime()).toBeLessThan(60_000);
    const count = await owner.query(
      "SELECT count(*)::int AS n FROM user_credentials WHERE user_id = $1",
      [user.id],
    );
    expect(count.rows[0].n).toBe(1);
  });

  it("set on an EXISTING row takes password_changed_at from the DATABASE clock: a process a year ahead or behind cannot move it (session revocation compares against it)", async () => {
    const user = await newUser(owner);
    await set(user.id, phc());
    for (const offset of [YEAR_MS, -YEAR_MS]) {
      // The row is a month old, so "moved to now" is visible; then the PROCESS clock is wrong by a year and the hash is replaced.
      await owner.query(
        "UPDATE user_credentials SET password_changed_at = now() - interval '30 days' WHERE user_id = $1",
        [user.id],
      );
      await inProcessClock(offset, () => set(user.id, phc()));
      const { password_changed_at, db_now } = await changedAt(user.id);
      expect(
        Math.abs(db_now.getTime() - password_changed_at.getTime()),
        `process clock offset ${offset}`,
      ).toBeLessThan(60_000);
    }
  });

  it("another user's credential is never touched (cross-user)", async () => {
    const a = await newUser(owner);
    const b = await newUser(owner);
    const bHash = phc();
    await set(b.id, bHash);
    await set(a.id, phc());
    await set(a.id, phc());
    expect((await get(b.id))?.passwordHash).toBe(bHash);
  });

  it("refuses what is not an argon2id string, or is too long, or is for no uuid, BEFORE any statement (INVALID_INPUT), with no value in the error", async () => {
    const user = await newUser(owner);
    const plaintext = randomBytes(12).toString("hex"); // a plaintext password handed over by a bug
    for (const bad of [
      plaintext,
      "",
      ` ${phc()}`,
      `$argon2i$${randomBytes(9).toString("base64url")}`,
      `$argon2id$${"a".repeat(246)}`,
    ]) {
      const error = await authError(() => set(user.id, bad));
      expect(error.code).toBe("INVALID_INPUT");
      expect(error.message).toBe("credentials.set failed (INVALID_INPUT)");
      for (const spelling of spellings(plaintext))
        expect(everythingAbout(error)).not.toContain(spelling);
    }
    expect((await authError(() => set("not-a-uuid", phc()))).code).toBe("INVALID_INPUT");
    expect(await get(user.id)).toBeNull(); // nothing was stored
    await set(user.id, `$argon2id$${"a".repeat(245)}`); // control: exactly 255 characters is accepted
  });

  it("a hash for a user that does not exist is refused by the database (23503) and the error holds neither the hash nor the id's row", async () => {
    const hash = phc();
    const error = await authError(() => set(randomUUID(), hash));
    expect(error.code).toBe("23503");
    for (const spelling of spellings(hash)) expect(everythingAbout(error)).not.toContain(spelling);
  });

  it("deleting a user as the owner takes its credential with it (the cascade), seen through the repository", async () => {
    const user = await newUser(owner);
    await set(user.id, phc());
    expect(await get(user.id)).not.toBeNull();
    await owner.query("DELETE FROM users WHERE id = $1", [user.id]);
    expect(await get(user.id)).toBeNull();
  });
});

// Auth stop 5b (the owner's decision (8), note N226): change password verifies the current password OUTSIDE any transaction, so the write must
// re-read the credential under the user's lock and refuse when it changed in between.
describe("credentials.replaceIfUnchanged: the compare-and-set of change password", SLOW, () => {
  const replace = (userId: string, expected: string, next: string) =>
    withUnscoped(database, (scope) => scope.credentials.replaceIfUnchanged(userId, expected, next));

  it("replaces when the stored hash is still the expected one, and moves password_changed_at (the control)", async () => {
    const user = await newUser(owner);
    const first = phc();
    await set(user.id, first);
    await owner.query(
      "UPDATE user_credentials SET password_changed_at = now() - interval '1 day' WHERE user_id = $1",
      [user.id],
    );
    const next = phc();
    expect(await replace(user.id, first, next)).toBe(true);
    expect((await get(user.id))?.passwordHash).toBe(next);
    const { password_changed_at, db_now } = await changedAt(user.id);
    expect(Math.abs(password_changed_at.getTime() - db_now.getTime())).toBeLessThan(5_000);
  });

  it("refuses and writes nothing when the hash changed since the check (a reset in between)", async () => {
    const user = await newUser(owner);
    const verifiedAgainst = phc();
    await set(user.id, verifiedAgainst);
    const byTheReset = phc();
    await set(user.id, byTheReset);
    expect(await replace(user.id, verifiedAgainst, phc())).toBe(false);
    expect((await get(user.id))?.passwordHash).toBe(byTheReset);
  });

  it("refuses a user with no credential, and never creates one", async () => {
    const user = await newUser(owner);
    expect(await replace(user.id, phc(), phc())).toBe(false);
    expect(await get(user.id)).toBeNull();
  });

  it("never touches another user's credential (cross-user)", async () => {
    const a = await newUser(owner);
    const b = await newUser(owner);
    const shared = phc();
    await set(a.id, shared);
    await set(b.id, shared);
    expect(await replace(a.id, shared, phc())).toBe(true);
    expect((await get(b.id))?.passwordHash).toBe(shared);
  });

  it("refuses a malformed input BEFORE any statement (INVALID_INPUT), with no value in the error", async () => {
    const user = await newUser(owner);
    const plaintext = randomBytes(12).toString("hex");
    for (const args of [
      [user.id, plaintext, phc()],
      [user.id, phc(), plaintext],
      ["not-a-uuid", phc(), phc()],
    ] as const) {
      const error = await authError(() => replace(args[0], args[1], args[2]));
      expect(error.code).toBe("INVALID_INPUT");
      for (const spelling of spellings(plaintext))
        expect(everythingAbout(error)).not.toContain(spelling);
    }
  });

  it("takes the user's row first: while another transaction holds it, the replace waits (the lock order, note N224)", async () => {
    const user = await newUser(owner);
    const current = phc();
    await set(user.id, current);
    const holder = await clone.connect("migration");
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE", [user.id]);
      let settled = false;
      const replacing = replace(user.id, current, phc()).finally(() => (settled = true));
      // The replace must be waiting on the users row: a lock request from this database that is not granted.
      await waitFor(async () => {
        const { rows } = await owner.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
           WHERE NOT l.granted AND a.datname = current_database()`,
        );
        return rows[0]!.n >= 1;
      }, "the replace to wait on the users row");
      expect(settled).toBe(false);
      await holder.query("COMMIT");
      expect(await replacing).toBe(true);
    } finally {
      await holder.end();
    }
  });
});
