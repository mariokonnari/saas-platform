import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withUnscoped, type Database } from "../src/index.js";
import {
  authError,
  csrf,
  digest,
  everythingAbout,
  hex,
  inProcessClock,
  spellings,
  YEAR_MS,
} from "./support/auth.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { newUser, openDatabase } from "./support/seed.js";

// The sessions repository (auth step, stop 1b; ADR 0003 and ADR 0013; register row 25), through the PUBLIC API as the RUNTIME
// role. Rows are backdated through the MIGRATION role's connection, and the process's own clock is moved to prove that
// nothing reads it: there are no sleeps and no application clock anywhere in this file.

const SLOW = { timeout: 120_000 };
const IDLE = 7 * 24 * 3600;
const ABSOLUTE = 30 * 24 * 3600;
const TOUCH = 300;
const OPTIONS = { touchEverySeconds: TOUCH, idleSeconds: IDLE };

const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client; // the migration role: seeds, backdates and reads rows back without the layer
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

const create = (
  userId: string,
  idHash = digest(),
  token = csrf(),
  idle = IDLE,
  absolute = ABSOLUTE,
) =>
  withUnscoped(database, (scope) =>
    scope.sessions.create({
      idHash,
      userId,
      csrfToken: token,
      idleSeconds: idle,
      absoluteSeconds: absolute,
    }),
  ).then(() => ({ idHash, token }));
const find = (idHash: Uint8Array) =>
  withUnscoped(database, (scope) => scope.sessions.findValid(idHash, OPTIONS));
const rowOf = async (idHash: Uint8Array) =>
  (
    await owner.query(
      `SELECT xmin::text AS xmin, last_seen_at, idle_expires_at, absolute_expires_at, created_at,
              now() AS db_now FROM sessions WHERE id_hash = $1`,
      [idHash],
    )
  ).rows[0] as
    | {
        xmin: string;
        last_seen_at: Date;
        idle_expires_at: Date;
        absolute_expires_at: Date;
        created_at: Date;
        db_now: Date;
      }
    | undefined;
const countFor = async (userId: string) =>
  (await owner.query("SELECT count(*)::int AS n FROM sessions WHERE user_id = $1", [userId]))
    .rows[0].n as number;

describe("create and findValid: the session is its identity and nothing else", SLOW, () => {
  it("a created session is found by its digest, with the user, the CSRF token and expiries from the database clock (the control)", async () => {
    const user = await newUser(owner);
    const { idHash, token } = await create(user.id);
    const found = await find(idHash);
    expect(found).not.toBeNull();
    expect(found!.userId).toBe(user.id);
    expect(found!.csrfToken).toBe(token);
    expect(Object.keys(found!).sort()).toEqual([
      "absoluteExpiresAt",
      "csrfToken",
      "idleExpiresAt",
      "userId",
    ]); // no hash, no role, no organization
    const row = (await rowOf(idHash))!;
    const idleSeconds = (row.idle_expires_at.getTime() - row.created_at.getTime()) / 1000;
    const absoluteSeconds = (row.absolute_expires_at.getTime() - row.created_at.getTime()) / 1000;
    expect(Math.round(idleSeconds)).toBe(IDLE);
    expect(Math.round(absoluteSeconds)).toBe(ABSOLUTE);
    expect(found!.idleExpiresAt <= found!.absoluteExpiresAt).toBe(true);
  });

  it("an unknown digest, and every malformed one, find nothing and throw nothing (the same answer for all)", async () => {
    const user = await newUser(owner);
    await create(user.id); // a session exists, so "nothing" is not just an empty table
    for (const bad of [
      digest(),
      Buffer.alloc(0),
      Buffer.alloc(31),
      Buffer.alloc(33),
      Buffer.alloc(64),
      "not bytes",
      null,
      undefined,
      42,
    ]) {
      expect(await find(bad as Uint8Array), String(bad)).toBeNull();
    }
  });

  it("a session is as long as the CHECK allows: an idle lifetime longer than the absolute one is clamped to it", async () => {
    const user = await newUser(owner);
    const { idHash } = await create(user.id, digest(), csrf(), 1000, 100);
    const row = (await rowOf(idHash))!;
    expect(row.idle_expires_at.getTime()).toBe(row.absolute_expires_at.getTime());
  });

  it("refuses bad input BEFORE any statement, with a fixed error that holds no value (INVALID_INPUT)", async () => {
    const user = await newUser(owner);
    const goodHash = digest();
    const goodToken = csrf();
    const bad = [
      {
        idHash: Buffer.alloc(31),
        userId: user.id,
        csrfToken: goodToken,
        idleSeconds: IDLE,
        absoluteSeconds: ABSOLUTE,
      },
      {
        idHash: goodHash,
        userId: "not-a-uuid",
        csrfToken: goodToken,
        idleSeconds: IDLE,
        absoluteSeconds: ABSOLUTE,
      },
      {
        idHash: goodHash,
        userId: user.id,
        csrfToken: goodToken.slice(1),
        idleSeconds: IDLE,
        absoluteSeconds: ABSOLUTE,
      },
      {
        idHash: goodHash,
        userId: user.id,
        csrfToken: "",
        idleSeconds: IDLE,
        absoluteSeconds: ABSOLUTE,
      },
      {
        idHash: goodHash,
        userId: user.id,
        csrfToken: goodToken,
        idleSeconds: 0,
        absoluteSeconds: ABSOLUTE,
      },
      {
        idHash: goodHash,
        userId: user.id,
        csrfToken: goodToken,
        idleSeconds: -5,
        absoluteSeconds: ABSOLUTE,
      },
      {
        idHash: goodHash,
        userId: user.id,
        csrfToken: goodToken,
        idleSeconds: 1.5,
        absoluteSeconds: ABSOLUTE,
      },
      {
        idHash: goodHash,
        userId: user.id,
        csrfToken: goodToken,
        idleSeconds: Number.NaN,
        absoluteSeconds: ABSOLUTE,
      },
      {
        idHash: goodHash,
        userId: user.id,
        csrfToken: goodToken,
        idleSeconds: IDLE,
        absoluteSeconds: 1e12,
      },
    ];
    for (const input of bad) {
      const error = await authError(() =>
        withUnscoped(database, (scope) => scope.sessions.create(input)),
      );
      expect(error.code).toBe("INVALID_INPUT");
      expect(error.operation).toBe("sessions.create");
      expect(error.message).toBe("sessions.create failed (INVALID_INPUT)");
    }
    expect(await countFor(user.id)).toBe(0); // nothing was written
    await create(user.id, goodHash, goodToken); // control: the same values, valid
    expect(await countFor(user.id)).toBe(1);
  });

  it("a refusal by the database carries the SQLSTATE and no value: an unknown user (23503) and a repeated digest (23505)", async () => {
    const user = await newUser(owner);
    const idHash = digest();
    const token = csrf();
    const unknownUser = await authError(() => create(randomUUID(), idHash, token));
    expect(unknownUser.code).toBe("23503");
    await create(user.id, idHash, token);
    const repeated = await authError(() => create(user.id, idHash, csrf()));
    expect(repeated.code).toBe("23505");
    for (const error of [unknownUser, repeated]) {
      const everything = everythingAbout(error);
      for (const secret of [...spellings(idHash), ...spellings(token)])
        expect(everything).not.toContain(secret);
      expect(error.cause).toBeUndefined();
    }
  });
});

describe("expiry is checked at READ, on the database clock", SLOW, () => {
  it("an idle-expired session is refused although the row is still there and the cleanup has not run", async () => {
    const user = await newUser(owner);
    const { idHash } = await create(user.id);
    expect(await find(idHash)).not.toBeNull(); // control: alive
    await owner.query(
      "UPDATE sessions SET idle_expires_at = now() - interval '1 second' WHERE id_hash = $1",
      [idHash],
    );
    expect(await find(idHash)).toBeNull();
    expect(await rowOf(idHash)).toBeDefined(); // the row is still there: correctness does not depend on the cleanup (ADR 0003 rule 7)
  });

  it("an absolute-expired session is refused even when its idle expiry is later than now would allow", async () => {
    const user = await newUser(owner);
    const { idHash } = await create(user.id);
    // idle <= absolute holds by CHECK, so to make ONLY the absolute clock expired the owner moves both to the past.
    await owner.query(
      "UPDATE sessions SET idle_expires_at = now() - interval '2 days', absolute_expires_at = now() - interval '1 day' WHERE id_hash = $1",
      [idHash],
    );
    expect(await find(idHash)).toBeNull();
  });

  it("an expired session is not revived by reading it: no slide, no write", async () => {
    const user = await newUser(owner);
    const { idHash } = await create(user.id);
    await owner.query(
      "UPDATE sessions SET idle_expires_at = now() - interval '1 minute', last_seen_at = now() - interval '1 hour' WHERE id_hash = $1",
      [idHash],
    );
    const before = (await rowOf(idHash))!;
    expect(await find(idHash)).toBeNull();
    const after = (await rowOf(idHash))!;
    expect(after.xmin).toBe(before.xmin); // not one UPDATE
    expect(after.idle_expires_at.getTime()).toBe(before.idle_expires_at.getTime());
  });

  it("the answer follows the DATABASE clock, not the process's: a process a year ahead or a year behind gets the same answers", async () => {
    const user = await newUser(owner);
    const live = (await create(user.id)).idHash;
    const stale = (await create(user.id)).idHash;
    await owner.query(
      "UPDATE sessions SET idle_expires_at = now() - interval '1 minute' WHERE id_hash = $1",
      [stale],
    );
    for (const offset of [YEAR_MS, -YEAR_MS]) {
      await inProcessClock(offset, async () => {
        expect(
          await find(live),
          `live, process clock ${offset > 0 ? "ahead" : "behind"}`,
        ).not.toBeNull();
        expect(
          await find(stale),
          `stale, process clock ${offset > 0 ? "ahead" : "behind"}`,
        ).toBeNull();
      });
    }
    // And a session CREATED by a process with a wrong clock still gets its expiry from the database.
    const created = await inProcessClock(YEAR_MS, async () => (await create(user.id)).idHash);
    const row = (await rowOf(created))!;
    expect(
      Math.abs(row.idle_expires_at.getTime() - (row.db_now.getTime() + IDLE * 1000)),
    ).toBeLessThan(60_000);
  });
});

describe("the slide: at most once per interval, and never past the absolute expiry", SLOW, () => {
  it("within the interval nothing is written (ADR 0003 rule 5: no write per request)", async () => {
    const user = await newUser(owner);
    const { idHash } = await create(user.id);
    const before = (await rowOf(idHash))!;
    for (let i = 0; i < 5; i++) expect(await find(idHash)).not.toBeNull();
    const after = (await rowOf(idHash))!;
    expect(after.xmin).toBe(before.xmin); // the row version did not change: not one UPDATE in five reads
    expect(after.last_seen_at.getTime()).toBe(before.last_seen_at.getTime());
  });

  it("after the interval one read slides last_seen_at to now and the idle expiry to now + the idle lifetime; the control for the test above", async () => {
    const user = await newUser(owner);
    const { idHash } = await create(user.id);
    await owner.query(
      "UPDATE sessions SET last_seen_at = now() - interval '10 minutes', idle_expires_at = now() + interval '6 days' WHERE id_hash = $1",
      [idHash],
    );
    const before = (await rowOf(idHash))!;
    const found = (await find(idHash))!;
    const after = (await rowOf(idHash))!;
    expect(after.xmin).not.toBe(before.xmin); // one UPDATE
    expect(after.last_seen_at.getTime()).toBeGreaterThan(before.last_seen_at.getTime());
    expect(
      Math.abs(after.idle_expires_at.getTime() - (after.db_now.getTime() + IDLE * 1000)),
    ).toBeLessThan(60_000);
    expect(found.idleExpiresAt.getTime()).toBe(after.idle_expires_at.getTime()); // what is returned is what is stored
    // A second read straight after is inside the interval again: no further write.
    expect(await find(idHash)).not.toBeNull();
    expect((await rowOf(idHash))!.xmin).toBe(after.xmin);
  });

  it("THE CLAMP: near the absolute expiry the slide stops AT it (the smaller of the new idle time and the absolute time), never past it", async () => {
    const user = await newUser(owner);
    const { idHash } = await create(user.id);
    // One hour of absolute life left, a stale last_seen_at: now() + 7 days would overshoot the maximum by almost 7 days.
    await owner.query(
      `UPDATE sessions SET absolute_expires_at = now() + interval '1 hour', idle_expires_at = now() + interval '30 minutes',
                           last_seen_at = now() - interval '10 minutes' WHERE id_hash = $1`,
      [idHash],
    );
    const found = (await find(idHash))!; // without the clamp the CHECK would refuse this UPDATE (23514) and this would throw
    const row = (await rowOf(idHash))!;
    expect(row.idle_expires_at.getTime()).toBe(row.absolute_expires_at.getTime());
    expect(found.idleExpiresAt.getTime()).toBe(found.absoluteExpiresAt.getTime());
    expect(found.idleExpiresAt <= found.absoluteExpiresAt).toBe(true);
  });

  it("a malformed touch or idle value is refused (INVALID_INPUT), not turned into a slide of zero or a slide for ever", async () => {
    const user = await newUser(owner);
    const { idHash } = await create(user.id);
    for (const options of [
      { touchEverySeconds: 0, idleSeconds: IDLE },
      { touchEverySeconds: TOUCH, idleSeconds: 0 },
      { touchEverySeconds: -1, idleSeconds: IDLE },
      { touchEverySeconds: TOUCH, idleSeconds: 1.5 },
      { touchEverySeconds: TOUCH, idleSeconds: 1e12 },
    ]) {
      const error = await authError(() =>
        withUnscoped(database, (scope) => scope.sessions.findValid(idHash, options)),
      );
      expect(error.code).toBe("INVALID_INPUT");
    }
  });
});

describe(
  "delete and deleteAllForUser: one session, or one user's sessions, and nobody else's",
  SLOW,
  () => {
    it("delete removes one session: true once, then false (idempotent), the other sessions stay, and a malformed digest removes nothing", async () => {
      const user = await newUser(owner);
      const first = (await create(user.id)).idHash;
      const second = (await create(user.id)).idHash;
      expect(await withUnscoped(database, (scope) => scope.sessions.delete(first))).toBe(true);
      expect(await withUnscoped(database, (scope) => scope.sessions.delete(first))).toBe(false);
      expect(await find(first)).toBeNull();
      expect(await find(second)).not.toBeNull();
      for (const bad of [Buffer.alloc(31), Buffer.alloc(0), "x", null]) {
        expect(
          await withUnscoped(database, (scope) => scope.sessions.delete(bad as Uint8Array)),
        ).toBe(false);
      }
      expect(await countFor(user.id)).toBe(1);
    });

    it("deleteAllForUser WITHOUT keep removes every session of that user and not one of another user's (cross-user)", async () => {
      const a = await newUser(owner);
      const b = await newUser(owner);
      const aSessions = [
        (await create(a.id)).idHash,
        (await create(a.id)).idHash,
        (await create(a.id)).idHash,
      ];
      const bSession = (await create(b.id)).idHash;
      const removed = await withUnscoped(database, (scope) =>
        scope.sessions.deleteAllForUser(a.id),
      );
      expect(removed).toBe(3);
      for (const hash of aSessions) expect(await find(hash)).toBeNull();
      expect(await find(bSession)).not.toBeNull(); // the control: user B is untouched
      expect(await withUnscoped(database, (scope) => scope.sessions.deleteAllForUser(a.id))).toBe(
        0,
      ); // and again: nothing left
    });

    it("deleteAllForUser WITH keep removes the others and keeps exactly that one (the revocation after a password change)", async () => {
      const a = await newUser(owner);
      const b = await newUser(owner);
      const mine = (await create(a.id)).idHash;
      const others = [(await create(a.id)).idHash, (await create(a.id)).idHash];
      const bSession = (await create(b.id)).idHash;
      const removed = await withUnscoped(database, (scope) =>
        scope.sessions.deleteAllForUser(a.id, mine),
      );
      expect(removed).toBe(2);
      expect(await find(mine)).not.toBeNull();
      for (const hash of others) expect(await find(hash)).toBeNull();
      expect(await find(bSession)).not.toBeNull();
      // `keep` that belongs to ANOTHER user keeps nothing of this one: the user filter is on the user, not on the digest.
      const removedAgain = await withUnscoped(database, (scope) =>
        scope.sessions.deleteAllForUser(a.id, bSession),
      );
      expect(removedAgain).toBe(1);
      expect(await find(bSession)).not.toBeNull();
    });

    it("a revocation never does less than asked: a malformed keep is refused and nothing is deleted; a non-uuid user names no user", async () => {
      const a = await newUser(owner);
      const first = (await create(a.id)).idHash;
      const second = (await create(a.id)).idHash;
      for (const keep of [Buffer.alloc(31), Buffer.alloc(0), "x" as unknown as Uint8Array]) {
        const error = await authError(() =>
          withUnscoped(database, (scope) => scope.sessions.deleteAllForUser(a.id, keep)),
        );
        expect(error.code).toBe("INVALID_INPUT");
      }
      expect(await countFor(a.id)).toBe(2); // not a single session was removed by the refused calls
      expect(
        await withUnscoped(database, (scope) => scope.sessions.deleteAllForUser("not-a-uuid")),
      ).toBe(0);
      expect(await find(first)).not.toBeNull();
      expect(await find(second)).not.toBeNull();
    });

    it("deleting a user as the owner takes its sessions with it (the cascade), seen through the repository", async () => {
      const a = await newUser(owner);
      const hash = (await create(a.id)).idHash;
      expect(await find(hash)).not.toBeNull();
      await owner.query("DELETE FROM users WHERE id = $1", [a.id]);
      expect(await find(hash)).toBeNull();
    });
  },
);

describe("deleteExpired: hygiene that removes only what is expired", SLOW, () => {
  it("removes idle-expired and absolute-expired sessions and leaves the live ones, in a clone of its own", async () => {
    const own = await clones.create();
    const ownOwner = await own.connect("migration");
    const ownApp = openDatabase(clones, own, 3);
    try {
      const user = await newUser(ownOwner);
      const make = async () => {
        const idHash = digest();
        await withUnscoped(ownApp.database, (scope) =>
          scope.sessions.create({
            idHash,
            userId: user.id,
            csrfToken: csrf(),
            idleSeconds: IDLE,
            absoluteSeconds: ABSOLUTE,
          }),
        );
        return idHash;
      };
      const live = await make();
      const idleExpired = await make();
      const absoluteExpired = await make();
      await ownOwner.query(
        "UPDATE sessions SET idle_expires_at = now() - interval '1 minute' WHERE id_hash = $1",
        [idleExpired],
      );
      await ownOwner.query(
        "UPDATE sessions SET idle_expires_at = now() - interval '2 days', absolute_expires_at = now() - interval '1 day' WHERE id_hash = $1",
        [absoluteExpired],
      );
      expect(
        await withUnscoped(ownApp.database, (scope) => scope.sessions.deleteExpired(100)),
      ).toBe(2);
      const left = await ownOwner.query<{ id_hash: Buffer }>("SELECT id_hash FROM sessions");
      expect(left.rows.map((row) => hex(row.id_hash))).toEqual([hex(live)]);
      expect(
        await withUnscoped(ownApp.database, (scope) => scope.sessions.deleteExpired(100)),
      ).toBe(0); // idempotent
    } finally {
      await ownApp.close();
      await ownOwner.end();
    }
  });
});

describe(
  "the absolute expiry is enforced by the STATEMENTS, not only by the CHECK (defence in depth)",
  SLOW,
  () => {
    it("with the CHECK dropped in a clone of its own, a session whose absolute expiry passed but whose idle expiry did not is refused and cleaned up", async () => {
      const own = await clones.create();
      const ownOwner = await own.connect("migration");
      const ownApp = openDatabase(clones, own, 3);
      try {
        // The migration role owns the table. Dropping the CHECK makes the one state reachable that the CHECK normally forbids.
        await ownOwner.query(
          "ALTER TABLE sessions DROP CONSTRAINT sessions_idle_before_absolute_check",
        );
        const user = await newUser(ownOwner);
        const live = digest();
        const pastAbsolute = digest();
        for (const idHash of [live, pastAbsolute]) {
          await withUnscoped(ownApp.database, (scope) =>
            scope.sessions.create({
              idHash,
              userId: user.id,
              csrfToken: csrf(),
              idleSeconds: IDLE,
              absoluteSeconds: ABSOLUTE,
            }),
          );
        }
        await ownOwner.query(
          "UPDATE sessions SET absolute_expires_at = now() - interval '1 second' WHERE id_hash = $1",
          [pastAbsolute],
        );
        const found = (hash: Uint8Array) =>
          withUnscoped(ownApp.database, (scope) => scope.sessions.findValid(hash, OPTIONS));
        expect(await found(live)).not.toBeNull(); // the control: a live session is found
        expect(await found(pastAbsolute)).toBeNull(); // the idle expiry is still a week away, and the session is refused anyway
        expect(
          await withUnscoped(ownApp.database, (scope) => scope.sessions.deleteExpired(100)),
        ).toBe(1);
        const left = await ownOwner.query<{ id_hash: Buffer }>("SELECT id_hash FROM sessions");
        expect(left.rows.map((row) => hex(row.id_hash))).toEqual([hex(live)]);
      } finally {
        await ownApp.close();
        await ownOwner.end();
      }
    });
  },
);
