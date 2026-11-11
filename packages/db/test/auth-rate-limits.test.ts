import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withUnscoped, type Database } from "../src/index.js";
import { authError, digest, hex, inProcessClock, YEAR_MS } from "./support/auth.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { openDatabase } from "./support/seed.js";

// The rate-limits repository (auth step, stop 1b; ADR 0013 D4; register row 27), through the PUBLIC API as the RUNTIME role.
// Windows are moved by the MIGRATION role (plain arithmetic on window_start): no sleeps, no application clock.

const SLOW = { timeout: 120_000 };
const WINDOW = 3600;

const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client;
let app: ReturnType<typeof openDatabase>;
let database: Database;

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  app = openDatabase(clones, clone, 12); // twenty hits at once over twelve connections: they still contend for one row
  database = app.database;
}, SLOW.timeout);
afterAll(async () => {
  await app?.close();
  await owner?.end();
  await clones.finish();
}, 120_000);

const hit = (bucket: string, keyHash: Uint8Array, windowSeconds = WINDOW) =>
  withUnscoped(database, (scope) => scope.rateLimits.hit({ bucket, keyHash, windowSeconds }));
const rowsFor = async (keyHash: Uint8Array) =>
  (
    await owner.query(
      "SELECT bucket, window_start, count, now() AS db_now FROM rate_limits WHERE key_hash = $1 ORDER BY window_start",
      [keyHash],
    )
  ).rows as { bucket: string; window_start: Date; count: number; db_now: Date }[];

describe("hit: one atomic increment that returns the new count", SLOW, () => {
  it("counts 1, 2, 3 in one window and says when the window ends (the control)", async () => {
    const key = digest();
    const results = [
      await hit("login-ip", key),
      await hit("login-ip", key),
      await hit("login-ip", key),
    ];
    expect(results.map((r) => r.count)).toEqual([1, 2, 3]);
    expect(new Set(results.map((r) => r.windowStart.getTime())).size).toBe(1);
    for (const r of results) {
      expect(r.resetsInSeconds).toBeGreaterThanOrEqual(1);
      expect(r.resetsInSeconds).toBeLessThanOrEqual(WINDOW);
    }
    // The window is a FIXED window aligned to the window length, computed by the database.
    expect((results[0]!.windowStart.getTime() / 1000) % WINDOW).toBe(0);
  });

  it("a bucket and a key are separate counters: another bucket and another key start from 1", async () => {
    const key = digest();
    expect((await hit("login-ip", key)).count).toBe(1);
    expect((await hit("login-ip", key)).count).toBe(2);
    expect((await hit("login-account", key)).count).toBe(1); // another bucket, same key
    expect((await hit("login-ip", digest())).count).toBe(1); // another key, same bucket
  });

  it("20 CONCURRENT hits count exactly 20: no increment is lost, every window's counts are 1..n, and the table agrees", async () => {
    const key = digest();
    const results = await Promise.all(Array.from({ length: 20 }, () => hit("sign-up-ip", key)));
    // A window boundary during the run would split the hits in two windows (3600 s, so rare, but a test must not depend on it):
    // so the check is per window, and the total is what is exact.
    const byWindow = new Map<number, number[]>();
    for (const r of results)
      byWindow.set(r.windowStart.getTime(), [
        ...(byWindow.get(r.windowStart.getTime()) ?? []),
        r.count,
      ]);
    for (const [, counts] of byWindow) {
      expect(counts.sort((a, b) => a - b)).toEqual(
        Array.from({ length: counts.length }, (_, i) => i + 1),
      );
    }
    expect([...byWindow.values()].reduce((sum, counts) => sum + counts.length, 0)).toBe(20);
    const stored = await rowsFor(key);
    expect(stored.reduce((sum, row) => sum + row.count, 0)).toBe(20);
    if (byWindow.size === 1) expect(Math.max(...results.map((r) => r.count))).toBe(20);
  });

  it("a window the owner moved into the past is a different row: the current window starts from 1 again (a rollover, with no sleep)", async () => {
    const key = digest();
    await hit("forgot-password-ip", key);
    await hit("forgot-password-ip", key);
    await owner.query(
      "UPDATE rate_limits SET window_start = window_start - interval '3600 seconds' WHERE key_hash = $1",
      [key],
    );
    expect((await hit("forgot-password-ip", key)).count).toBe(1);
    const rows = await rowsFor(key);
    expect(rows.map((row) => row.count)).toEqual([2, 1]);
  });

  it("the window is the DATABASE's: a process a year ahead or behind counts in the same window", async () => {
    const key = digest();
    const real = await hit("resend-ip", key);
    for (const offset of [YEAR_MS, -YEAR_MS]) {
      const skewed = await inProcessClock(offset, () => hit("resend-ip", key));
      expect(skewed.windowStart.getTime(), `offset ${offset}`).toBe(real.windowStart.getTime());
    }
    expect((await rowsFor(key))[0]!.count).toBe(3);
  });

  it("refuses a bad bucket, key or window before any statement (INVALID_INPUT), and writes nothing", async () => {
    const key = digest();
    const bad = [
      { bucket: "", keyHash: key, windowSeconds: WINDOW },
      { bucket: "Login", keyHash: key, windowSeconds: WINDOW },
      { bucket: "login_ip", keyHash: key, windowSeconds: WINDOW },
      { bucket: "a".repeat(41), keyHash: key, windowSeconds: WINDOW },
      { bucket: "login-ip", keyHash: Buffer.from("203.0.113.9"), windowSeconds: WINDOW }, // a raw IP is not a digest
      { bucket: "login-ip", keyHash: Buffer.alloc(31), windowSeconds: WINDOW },
      { bucket: "login-ip", keyHash: key, windowSeconds: 0 },
      { bucket: "login-ip", keyHash: key, windowSeconds: 1.5 },
      { bucket: "login-ip", keyHash: key, windowSeconds: 32 * 24 * 3600 },
    ];
    for (const input of bad) {
      const error = await authError(() =>
        withUnscoped(database, (scope) => scope.rateLimits.hit(input)),
      );
      expect(error.code).toBe("INVALID_INPUT");
      expect(error.message).toBe("rateLimits.hit failed (INVALID_INPUT)");
    }
    expect(await rowsFor(key)).toHaveLength(0);
    expect((await hit("login-ip", key)).count).toBe(1); // control: a valid hit
  });

  it("the table holds the digest and the bucket, nothing that was hashed", async () => {
    const key = digest();
    await hit("login-account", key);
    const [row] = await rowsFor(key);
    expect(row!.bucket).toBe("login-account");
    const raw = await owner.query(
      "SELECT (rate_limits::text) AS text FROM rate_limits WHERE key_hash = $1",
      [key],
    );
    expect(raw.rows[0].text).toContain(hex(key)); // the bytea hex form of the digest
  });
});

describe("deleteExpired: hygiene that removes only old windows", SLOW, () => {
  it("removes windows that started more than the retention ago and keeps the current one, in a clone of its own", async () => {
    const own = await clones.create();
    const ownOwner = await own.connect("migration");
    const ownApp = openDatabase(clones, own, 3);
    try {
      const key = digest();
      await withUnscoped(ownApp.database, (scope) =>
        scope.rateLimits.hit({ bucket: "login-ip", keyHash: key, windowSeconds: WINDOW }),
      );
      await ownOwner.query(
        "INSERT INTO rate_limits (bucket, key_hash, window_start, count) VALUES ('login-ip', $1, now() - interval '2 days', 9), ('login-ip', $1, now() - interval '2 hours', 4)",
        [key],
      );
      const removed = await withUnscoped(ownApp.database, (scope) =>
        scope.rateLimits.deleteExpired(24 * 3600, 100),
      );
      expect(removed).toBe(1); // only the two-day-old window
      const left = await ownOwner.query(
        "SELECT count FROM rate_limits WHERE key_hash = $1 ORDER BY count",
        [key],
      );
      expect(left.rows.map((r) => r.count)).toEqual([1, 4]);
      for (const bad of [0, -1, 1.5, Number.NaN]) {
        const error = await authError(() =>
          withUnscoped(ownApp.database, (scope) => scope.rateLimits.deleteExpired(bad, 100)),
        );
        expect(error.code).toBe("INVALID_INPUT");
      }
      // Stop 6: a batch size that is not a whole number from 1 to 10,000 is refused too, never read as "all".
      for (const bad of [0, -1, 1.5, Number.NaN, 10_001]) {
        const error = await authError(() =>
          withUnscoped(ownApp.database, (scope) => scope.rateLimits.deleteExpired(3600, bad)),
        );
        expect(error.code).toBe("INVALID_INPUT");
      }
    } finally {
      await ownApp.close();
      await ownOwner.end();
    }
  });
});
