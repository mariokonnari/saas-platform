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
