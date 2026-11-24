import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { PERMISSION_DENIED, refused } from "./support/failure.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";

// The auth tables (auth step, stop 1a; ADR 0013; notes N191 to N193): user_credentials, sessions, auth_tokens and
// rate_limits, and users.email_verified_at. Written as the attacker would try it, as the RUNTIME role, the role the
// application runs as. Every refusal has the SQLSTATE the migration promises, names the constraint, and has a control: the
// same statement in a form the constraint allows, or the same statement as the table owner (the migration role), which
// shows that the protection is the constraint or the grant and not something else.
//
// Time is the DATABASE's (ADR 0013): the tests never fake a clock. A row is backdated by the owner, and the runtime role
// then judges it with now() in SQL, which is exactly what the repositories of stop 1b will do. Digests, tokens and hashes
// are built from random bytes at run time (CLAUDE.md rule 15): no credential-looking literal is written here.

const SLOW = { timeout: 300_000 };
const UNIQUE_VIOLATION = "23505";
const CHECK_VIOLATION = "23514";
const NOT_NULL_VIOLATION = "23502";
const FOREIGN_KEY_VIOLATION = "23503";

const template = inject("saasTemplate");
const clones = trackClones(template);
let clone: CloneDatabase;
let owner: pg.Client; // the migration role: owns the tables, seeds and backdates
let runtime: pg.Client; // the runtime role: what the application runs as

beforeAll(async () => {
  clone = await clones.create();
  owner = await clone.connect("migration");
  runtime = await clone.connect("runtime");
}, SLOW.timeout);
afterAll(async () => {
  await runtime?.end();
  await owner?.end();
  await clones.finish();
}, 120_000);

const digest = () => createHash("sha256").update(randomBytes(16)).digest();
const csrf = () => randomBytes(32).toString("base64url");
/** An argon2id PHC-shaped string made of random bytes: the shape the CHECK accepts, no real hash and no literal. */
const phc = () =>
  `$argon2id$v=19$m=19456,t=2,p=1$${randomBytes(16).toString("base64url")}$${randomBytes(32).toString("base64url")}`;

async function newUser(): Promise<string> {
  const { rows } = await owner.query<{ id: string }>(
    "INSERT INTO users (email, name) VALUES ($1, 'A person') RETURNING id",
    [`person-${randomUUID().slice(0, 8)}@example.com`],
  );
  return rows[0]!.id;
}

/** Inserts a session as the runtime role, the way the application will. Returns its hash. */
async function newSession(userId: string, overrides: { idle?: string; absolute?: string } = {}) {
  const idHash = digest();
  await runtime.query(
    `INSERT INTO sessions (id_hash, user_id, csrf_token, idle_expires_at, absolute_expires_at)
     VALUES ($1, $2, $3, ${overrides.idle ?? "now() + interval '7 days'"}, ${overrides.absolute ?? "now() + interval '30 days'"})`,
    [idHash, userId, csrf()],
  );
  return idHash;
}

async function newToken(userId: string, purpose = "email_verification") {
  const tokenHash = digest();
  await runtime.query(
    "INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at) VALUES ($1, $2, $3, now() + interval '1 hour')",
    [tokenHash, userId, purpose],
  );
  return tokenHash;
}

describe(
  "users.email_verified_at: the one column of users the runtime role may change",
  SLOW,
  () => {
    it("is NULL for a new user, and the runtime role can set it (the control)", async () => {
      const userId = await newUser();
      const before = await runtime.query("SELECT email_verified_at FROM users WHERE id = $1", [
        userId,
      ]);
      expect(before.rows[0].email_verified_at).toBeNull();
      const updated = await runtime.query(
        "UPDATE users SET email_verified_at = now() WHERE id = $1",
        [userId],
      );
      expect(updated.rowCount).toBe(1);
      const after = await runtime.query("SELECT email_verified_at FROM users WHERE id = $1", [
        userId,
      ]);
      expect(after.rows[0].email_verified_at).toBeInstanceOf(Date);
    });

    it("refuses the runtime role the address, the id and created_at of users (42501): who an account belongs to cannot be rewritten", async () => {
      const userId = await newUser();
      // name and updated_at left this list in orgs-and-invites stop 4b: migration 0009 grants them for the adoption of an unverified
      // account (the owner's decision, N357). The address and the id stay refused.
      for (const [column, value] of [
        ["email", "'hijack@example.com'"],
        ["created_at", "now()"],
        ["id", "gen_random_uuid()"],
      ] as const) {
        const failure = await refused(() =>
          runtime.query(`UPDATE users SET ${column} = ${value} WHERE id = $1`, [userId]),
        );
        expect(failure.code, column).toBe(PERMISSION_DENIED);
      }
      // Control: the owner can change them, so the refusal above is the grant and nothing else.
      await owner.query("UPDATE users SET email = $2 WHERE id = $1", [
        userId,
        `owner-${userId}@example.com`,
      ]);
      // And what 0009 allows: the name and updated_at, as the runtime role.
      const renamed = await runtime.query(
        "UPDATE users SET name = 'Renamed', updated_at = now() WHERE id = $1",
        [userId],
      );
      expect(renamed.rowCount).toBe(1);
    });

    it("refuses the runtime role DELETE on users (42501), which is why a cascade can never fire from the application", async () => {
      const userId = await newUser();
      const failure = await refused(() =>
        runtime.query("DELETE FROM users WHERE id = $1", [userId]),
      );
      expect(failure.code).toBe(PERMISSION_DENIED);
    });
  },
);

describe("user_credentials: one argon2id hash per user", SLOW, () => {
  it("accepts a credential (the control), and password_changed_at defaults to the database clock", async () => {
    const userId = await newUser();
    await runtime.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, $2)", [
      userId,
      phc(),
    ]);
    const { rows } = await runtime.query(
      "SELECT password_changed_at <= now() AS past, now() - password_changed_at < interval '1 minute' AS recent FROM user_credentials WHERE user_id = $1",
      [userId],
    );
    expect(rows[0]).toEqual({ past: true, recent: true });
  });

  it("refuses a second credential for one user (23505, user_credentials_pkey): two passwords cannot exist", async () => {
    const userId = await newUser();
    await runtime.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, $2)", [
      userId,
      phc(),
    ]);
    const failure = await refused(() =>
      runtime.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, $2)", [
        userId,
        phc(),
      ]),
    );
    expect(failure.code).toBe(UNIQUE_VIOLATION);
    expect(failure.message).toContain("user_credentials_pkey");
  });

  it("refuses a credential for a user that does not exist (23503)", async () => {
    const failure = await refused(() =>
      runtime.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, $2)", [
        randomUUID(),
        phc(),
      ]),
    );
    expect(failure.code).toBe(FOREIGN_KEY_VIOLATION);
    expect(failure.message).toContain("user_credentials_user_id_users_id_fk");
  });

  it("refuses a hash that is not an argon2id string, or is unbounded (23514, user_credentials_password_hash_check)", async () => {
    const userId = await newUser();
    const plaintext = randomBytes(12).toString("hex"); // a plaintext password stored by a bug
    for (const bad of [
      plaintext,
      "",
      `$argon2i$v=19$m=19456,t=2,p=1$${randomBytes(8).toString("base64url")}`, // another variant
      `$argon2d$v=19$m=19456,t=2,p=1$${randomBytes(8).toString("base64url")}`,
      `$2b$12$${randomBytes(22).toString("base64url")}`, // bcrypt
      `$ARGON2ID$${randomBytes(8).toString("base64url")}`, // the prefix is case-sensitive
      ` ${phc()}`, // leading space
      `$argon2id$${"a".repeat(246)}`, // 256 characters: one over the cap
    ]) {
      const failure = await refused(() =>
        runtime.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, $2)", [
          userId,
          bad,
        ]),
      );
      expect(failure.code, bad.slice(0, 12)).toBe(CHECK_VIOLATION);
      expect(failure.message).toContain("user_credentials_password_hash_check");
    }
    // Controls: exactly 255 characters is accepted, and no row was left by the refusals.
    await runtime.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, $2)", [
      userId,
      `$argon2id$${"a".repeat(245)}`,
    ]);
    const { rows } = await owner.query(
      "SELECT count(*)::int AS n FROM user_credentials WHERE user_id = $1",
      [userId],
    );
    expect(rows[0].n).toBe(1);
  });

  it("refuses a missing hash (23502)", async () => {
    const userId = await newUser();
    const failure = await refused(() =>
      runtime.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, NULL)", [
        userId,
      ]),
    );
    expect(failure.code).toBe(NOT_NULL_VIOLATION);
  });

  it("lets the runtime role change the hash and the change time (the control) but never user_id, and never delete (42501)", async () => {
    const userId = await newUser();
    const other = await newUser();
    await runtime.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, $2)", [
      userId,
      phc(),
    ]);
    const next = phc();
    const changed = await runtime.query(
      "UPDATE user_credentials SET password_hash = $2, password_changed_at = now() WHERE user_id = $1",
      [userId, next],
    );
    expect(changed.rowCount).toBe(1);

    const move = await refused(() =>
      runtime.query("UPDATE user_credentials SET user_id = $2 WHERE user_id = $1", [userId, other]),
    );
    expect(move.code).toBe(PERMISSION_DENIED);
    const remove = await refused(() =>
      runtime.query("DELETE FROM user_credentials WHERE user_id = $1", [userId]),
    );
    expect(remove.code).toBe(PERMISSION_DENIED);
    // Control: the owner can do both, so the refusals are the grant.
    await owner.query("DELETE FROM user_credentials WHERE user_id = $1", [userId]);
  });
});

describe("sessions: hashed, bounded, identity only", SLOW, () => {
  it("accepts a session (the control) and its times come from the database clock", async () => {
    const userId = await newUser();
    const idHash = await newSession(userId);
    const { rows } = await runtime.query(
      "SELECT created_at <= now() AS created_past, last_seen_at <= now() AS seen_past, idle_expires_at <= absolute_expires_at AS ordered FROM sessions WHERE id_hash = $1",
      [idHash],
    );
    expect(rows[0]).toEqual({ created_past: true, seen_past: true, ordered: true });
  });

  it("refuses the same id hash twice (23505, sessions_pkey) and a session for no user (23503)", async () => {
    const userId = await newUser();
    const idHash = await newSession(userId);
    const duplicate = await refused(() =>
      runtime.query(
        "INSERT INTO sessions (id_hash, user_id, csrf_token, idle_expires_at, absolute_expires_at) VALUES ($1, $2, $3, now(), now())",
        [idHash, userId, csrf()],
      ),
    );
    expect(duplicate.code).toBe(UNIQUE_VIOLATION);
    expect(duplicate.message).toContain("sessions_pkey");
    const orphan = await refused(() =>
      runtime.query(
        "INSERT INTO sessions (id_hash, user_id, csrf_token, idle_expires_at, absolute_expires_at) VALUES ($1, $2, $3, now(), now())",
        [digest(), randomUUID(), csrf()],
      ),
    );
    expect(orphan.code).toBe(FOREIGN_KEY_VIOLATION);
    expect(orphan.message).toContain("sessions_user_id_users_id_fk");
  });

  it("refuses an id that is not a SHA-256 digest (23514, sessions_id_hash_check): a raw cookie value is never stored", async () => {
    const userId = await newUser();
    for (const length of [0, 1, 31, 33, 43, 64]) {
      const failure = await refused(() =>
        runtime.query(
          "INSERT INTO sessions (id_hash, user_id, csrf_token, idle_expires_at, absolute_expires_at) VALUES ($1, $2, $3, now(), now())",
          [randomBytes(length), userId, csrf()],
        ),
      );
      expect(failure.code, `length ${length}`).toBe(CHECK_VIOLATION);
      expect(failure.message).toContain("sessions_id_hash_check");
    }
    await newSession(userId); // control: 32 bytes is accepted
  });

  it("refuses a CSRF token that is empty, short, long or not base64url (23514, sessions_csrf_token_check), and a missing one (23502)", async () => {
    const userId = await newUser();
    const good = csrf();
    expect(good).toHaveLength(43);
    for (const bad of [
      "",
      good.slice(0, 42),
      `${good}x`,
      `${good.slice(0, 42)}+`, // base64, not base64url
      `${good.slice(0, 42)}/`,
      `${good.slice(0, 42)}=`,
      `${good.slice(0, 42)} `,
      `${good.slice(0, 42)}\n`, // 43 characters with a newline: the pattern must not let a trailing newline through
      `${good.slice(0, 41)}é1`,
    ]) {
      const failure = await refused(() =>
        runtime.query(
          "INSERT INTO sessions (id_hash, user_id, csrf_token, idle_expires_at, absolute_expires_at) VALUES ($1, $2, $3, now(), now())",
          [digest(), userId, bad],
        ),
      );
      expect(failure.code, JSON.stringify(bad)).toBe(CHECK_VIOLATION);
      expect(failure.message).toContain("sessions_csrf_token_check");
    }
    const missing = await refused(() =>
      runtime.query(
        "INSERT INTO sessions (id_hash, user_id, csrf_token, idle_expires_at, absolute_expires_at) VALUES ($1, $2, NULL, now(), now())",
        [digest(), userId],
      ),
    );
    expect(missing.code).toBe(NOT_NULL_VIOLATION);
    await newSession(userId); // control: a token of exactly 43 base64url characters is accepted
  });

  it("refuses an idle expiry after the absolute expiry (23514, sessions_idle_before_absolute_check); equal and earlier are accepted", async () => {
    const userId = await newUser();
    const failure = await refused(() =>
      newSession(userId, {
        idle: "now() + interval '31 days'",
        absolute: "now() + interval '30 days'",
      }),
    );
    expect(failure.code).toBe(CHECK_VIOLATION);
    expect(failure.message).toContain("sessions_idle_before_absolute_check");
    const oneSecond = await refused(() =>
      newSession(userId, {
        idle: "now() + interval '30 days 1 second'",
        absolute: "now() + interval '30 days'",
      }),
    );
    expect(oneSecond.code).toBe(CHECK_VIOLATION);
    await newSession(userId, {
      idle: "now() + interval '30 days'",
      absolute: "now() + interval '30 days'",
    }); // equal
    await newSession(userId, {
      idle: "now() + interval '1 day'",
      absolute: "now() + interval '30 days'",
    }); // earlier
  });

  it("refuses to SLIDE the idle expiry past the absolute one (23514, on UPDATE): the hard maximum holds whatever the code does", async () => {
    const userId = await newUser();
    const idHash = await newSession(userId, {
      idle: "now() + interval '1 day'",
      absolute: "now() + interval '2 days'",
    });
    const failure = await refused(() =>
      runtime.query(
        "UPDATE sessions SET idle_expires_at = now() + interval '3 days' WHERE id_hash = $1",
        [idHash],
      ),
    );
    expect(failure.code).toBe(CHECK_VIOLATION);
    expect(failure.message).toContain("sessions_idle_before_absolute_check");
    // Control: sliding within the maximum, together with last_seen_at, is allowed. (One hour under the maximum, not
    // exactly at it: the maximum was set by an earlier transaction, so a later now() + 2 days would overshoot it by
    // milliseconds and be refused. The real touch, stop 1b, therefore writes LEAST(now() + idle, absolute_expires_at).)
    const slid = await runtime.query(
      "UPDATE sessions SET idle_expires_at = now() + interval '47 hours', last_seen_at = now() WHERE id_hash = $1",
      [idHash],
    );
    expect(slid.rowCount).toBe(1);
  });

  it("refuses the runtime role every column but the two sliding times (42501): a session cannot be moved, re-keyed, extended or given a new CSRF token", async () => {
    const userId = await newUser();
    const other = await newUser();
    const idHash = await newSession(userId);
    for (const [assignment, values] of [
      ["user_id = $2", [other]],
      ["id_hash = $2", [digest()]],
      ["csrf_token = $2", [csrf()]],
      ["created_at = now() - interval '1 day'", []],
      ["absolute_expires_at = now() + interval '365 days'", []],
    ] as const) {
      const failure = await refused(() =>
        runtime.query(`UPDATE sessions SET ${assignment} WHERE id_hash = $1`, [idHash, ...values]),
      );
      expect(failure.code, assignment).toBe(PERMISSION_DENIED);
    }
    // Controls: the owner can change them, and the runtime role can delete its own sessions (logout).
    await owner.query(
      "UPDATE sessions SET created_at = now() - interval '1 day' WHERE id_hash = $1",
      [idHash],
    );
    const deleted = await runtime.query("DELETE FROM sessions WHERE id_hash = $1", [idHash]);
    expect(deleted.rowCount).toBe(1);
  });

  it("expiry is decided by the database clock: a row the owner backdated is expired for a runtime query with now(), a live one is not", async () => {
    const userId = await newUser();
    const live = await newSession(userId);
    const stale = await newSession(userId);
    const old = await newSession(userId);
    // The owner moves two rows into the past: no application clock is involved anywhere.
    await owner.query(
      "UPDATE sessions SET idle_expires_at = now() - interval '1 minute', absolute_expires_at = now() + interval '1 day' WHERE id_hash = $1",
      [stale],
    );
    await owner.query(
      "UPDATE sessions SET idle_expires_at = now() - interval '2 days', absolute_expires_at = now() - interval '1 day' WHERE id_hash = $1",
      [old],
    );
    const { rows } = await runtime.query<{ id_hash: Buffer }>(
      "SELECT id_hash FROM sessions WHERE user_id = $1 AND idle_expires_at > now() AND absolute_expires_at > now()",
      [userId],
    );
    expect(rows.map((row) => row.id_hash.toString("hex"))).toEqual([live.toString("hex")]);
    // The cleanup predicate of stop 6 uses idle_expires_at alone, because the CHECK makes idle <= absolute: an absolute expiry
    // in the past implies an idle expiry in the past, so the one column finds both expired rows.
    const expired = await runtime.query(
      "SELECT count(*)::int AS n FROM sessions WHERE user_id = $1 AND idle_expires_at < now()",
      [userId],
    );
    expect(expired.rows[0].n).toBe(2);
  });
});

describe("auth_tokens: hashed, typed, single-use, expiring", SLOW, () => {
  it("accepts a token (the control)", async () => {
    const userId = await newUser();
    await newToken(userId);
    await newToken(userId, "password_reset");
  });

  it("refuses the same token hash twice (23505, auth_tokens_pkey) and a token for no user (23503)", async () => {
    const userId = await newUser();
    const tokenHash = await newToken(userId);
    const other = await newUser();
    const duplicate = await refused(() =>
      runtime.query(
        "INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at) VALUES ($1, $2, 'password_reset', now() + interval '1 hour')",
        [tokenHash, other],
      ),
    );
    expect(duplicate.code).toBe(UNIQUE_VIOLATION);
    expect(duplicate.message).toContain("auth_tokens_pkey");
    const orphan = await refused(() =>
      runtime.query(
        "INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at) VALUES ($1, $2, 'password_reset', now() + interval '1 hour')",
        [digest(), randomUUID()],
      ),
    );
    expect(orphan.code).toBe(FOREIGN_KEY_VIOLATION);
  });

  it("refuses a token hash that is not a SHA-256 digest (23514, auth_tokens_token_hash_check): the emailed token is never stored", async () => {
    const userId = await newUser();
    for (const length of [0, 16, 31, 33, 43]) {
      const failure = await refused(() =>
        runtime.query(
          "INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at) VALUES ($1, $2, 'email_verification', now() + interval '1 hour')",
          [randomBytes(length), userId],
        ),
      );
      expect(failure.code, `length ${length}`).toBe(CHECK_VIOLATION);
      expect(failure.message).toContain("auth_tokens_token_hash_check");
    }
  });

  it("refuses any purpose but the two (23514, auth_tokens_purpose_check): a verification token cannot be a reset token", async () => {
    const userId = await newUser();
    for (const bad of [
      "invite",
      "Password_Reset",
      "PASSWORD_RESET",
      "",
      " email_verification",
      "email_verification\n",
      "login",
    ]) {
      const failure = await refused(() =>
        runtime.query(
          "INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at) VALUES ($1, $2, $3, now() + interval '1 hour')",
          [digest(), userId, bad],
        ),
      );
      expect(failure.code, JSON.stringify(bad)).toBe(CHECK_VIOLATION);
      expect(failure.message).toContain("auth_tokens_purpose_check");
    }
    const missing = await refused(() =>
      runtime.query(
        "INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at) VALUES ($1, $2, NULL, now() + interval '1 hour')",
        [digest(), userId],
      ),
    );
    expect(missing.code).toBe(NOT_NULL_VIOLATION);
  });

  it("refuses a token that expires at or before its creation (23514, auth_tokens_expires_after_created_check), and one with no expiry (23502)", async () => {
    const userId = await newUser();
    for (const expiry of ["now() - interval '1 hour'", "now()"]) {
      // created_at defaults to now(), the transaction's time; the same value as expires_at is "not after".
      const failure = await refused(() =>
        runtime.query(
          `INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at, created_at) VALUES ($1, $2, 'password_reset', ${expiry}, now())`,
          [digest(), userId],
        ),
      );
      expect(failure.code, expiry).toBe(CHECK_VIOLATION);
      expect(failure.message).toContain("auth_tokens_expires_after_created_check");
    }
    const noExpiry = await refused(() =>
      runtime.query(
        "INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at) VALUES ($1, $2, 'password_reset', NULL)",
        [digest(), userId],
      ),
    );
    expect(noExpiry.code).toBe(NOT_NULL_VIOLATION);
    await newToken(userId, "password_reset"); // control: an hour in the future is fine
  });

  it("the partial unique index: a second LIVE token for the same user and purpose is refused (23505), and allowed once the first is consumed", async () => {
    const userId = await newUser();
    const first = await newToken(userId, "password_reset");
    const second = await refused(() => newToken(userId, "password_reset"));
    expect(second.code).toBe(UNIQUE_VIOLATION);
    expect(second.message).toContain("auth_tokens_live_user_purpose_unique");
    // Controls, one variable at a time: another purpose, and another user, are different keys.
    await newToken(userId, "email_verification");
    await newToken(await newUser(), "password_reset");
    // The first is consumed (single use): the key is free again, and consumed rows do not count, however many there are.
    const consumed = await runtime.query(
      "UPDATE auth_tokens SET consumed_at = now() WHERE token_hash = $1",
      [first],
    );
    expect(consumed.rowCount).toBe(1);
    const replacement = await newToken(userId, "password_reset");
    await runtime.query("UPDATE auth_tokens SET consumed_at = now() WHERE token_hash = $1", [
      replacement,
    ]);
    await newToken(userId, "password_reset");
    const { rows } = await owner.query(
      "SELECT count(*) FILTER (WHERE consumed_at IS NULL)::int AS live, count(*)::int AS total FROM auth_tokens WHERE user_id = $1 AND purpose = 'password_reset'",
      [userId],
    );
    expect(rows[0]).toEqual({ live: 1, total: 3 });
  });

  it("refuses the runtime role every column but consumed_at (42501): a used token cannot be made live for another user, another purpose or a later time", async () => {
    const userId = await newUser();
    const other = await newUser();
    const tokenHash = await newToken(userId);
    for (const [assignment, values] of [
      ["user_id = $2", [other]],
      ["purpose = 'password_reset'", []],
      ["token_hash = $2", [digest()]],
      ["expires_at = now() + interval '365 days'", []],
      ["created_at = now() - interval '1 day'", []],
    ] as const) {
      const failure = await refused(() =>
        runtime.query(`UPDATE auth_tokens SET ${assignment} WHERE token_hash = $1`, [
          tokenHash,
          ...values,
        ]),
      );
      expect(failure.code, assignment).toBe(PERMISSION_DENIED);
    }
    // Controls: consumed_at works, the owner can change the others, and the runtime role can delete (a resend, the cleanup).
    await runtime.query("UPDATE auth_tokens SET consumed_at = now() WHERE token_hash = $1", [
      tokenHash,
    ]);
    await owner.query("UPDATE auth_tokens SET purpose = 'password_reset' WHERE token_hash = $1", [
      tokenHash,
    ]);
    const deleted = await runtime.query("DELETE FROM auth_tokens WHERE token_hash = $1", [
      tokenHash,
    ]);
    expect(deleted.rowCount).toBe(1);
  });

  it("expiry is the database clock: a token the owner backdated is expired for a runtime query with now(), a live one is not", async () => {
    const userId = await newUser();
    const live = await newToken(userId, "email_verification");
    const stale = await newToken(userId, "password_reset");
    // created_at must stay before expires_at (the CHECK), so the owner moves both into the past.
    await owner.query(
      "UPDATE auth_tokens SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE token_hash = $1",
      [stale],
    );
    const { rows } = await runtime.query<{ token_hash: Buffer }>(
      "SELECT token_hash FROM auth_tokens WHERE user_id = $1 AND consumed_at IS NULL AND expires_at > now()",
      [userId],
    );
    expect(rows.map((row) => row.token_hash.toString("hex"))).toEqual([live.toString("hex")]);
  });
});

describe("rate_limits: counters keyed by hashes, one row per bucket, key and window", SLOW, () => {
  const upsert = `INSERT INTO rate_limits (bucket, key_hash, window_start, count)
                  VALUES ($1, $2, to_timestamp(floor(extract(epoch from now()) / 900) * 900), 1)
                  ON CONFLICT (bucket, key_hash, window_start) DO UPDATE SET count = rate_limits.count + 1
                  RETURNING count`;

  it("the one-statement counter works as the runtime role: 1, then 2, then 3 (the control stop 4 relies on)", async () => {
    const keyHash = digest();
    const counts: number[] = [];
    for (let i = 0; i < 3; i++) {
      const { rows } = await runtime.query<{ count: number }>(upsert, ["login-ip", keyHash]);
      counts.push(rows[0]!.count);
    }
    expect(counts).toEqual([1, 2, 3]);
  });

  it("the window start is a timestamptz computed in the database; the same window conflicts, a neighbouring one does not", async () => {
    const keyHash = digest();
    await runtime.query(upsert, ["login-account", keyHash]);
    await runtime.query(upsert, ["login-account", keyHash]);
    // The same bucket and key one window earlier is a different row: backdated by plain arithmetic, no clock faked.
    await owner.query(
      "UPDATE rate_limits SET window_start = window_start - interval '900 seconds' WHERE bucket = 'login-account' AND key_hash = $1",
      [keyHash],
    );
    const { rows } = await runtime.query<{ count: number }>(upsert, ["login-account", keyHash]);
    expect(rows[0]!.count).toBe(1); // the current window starts from 1 again
    const all = await owner.query(
      "SELECT count(*)::int AS n FROM rate_limits WHERE bucket = 'login-account' AND key_hash = $1",
      [keyHash],
    );
    expect(all.rows[0].n).toBe(2);
  });

  it("refuses a duplicate counter (23505, rate_limits_pkey) when inserted plainly instead of through the upsert", async () => {
    const keyHash = digest();
    const insert =
      "INSERT INTO rate_limits (bucket, key_hash, window_start, count) VALUES ('sign-up-ip', $1, '2026-01-01T00:00:00Z', 1)";
    await runtime.query(insert, [keyHash]);
    const failure = await refused(() => runtime.query(insert, [keyHash]));
    expect(failure.code).toBe(UNIQUE_VIOLATION);
    expect(failure.message).toContain("rate_limits_pkey");
  });

  it("refuses a bucket that is empty, unbounded or not a lowercase word list (23514, rate_limits_bucket_check)", async () => {
    for (const bad of [
      "",
      "Login",
      "login_ip",
      "1login",
      "-login",
      "login ip",
      "login\n",
      "a".repeat(41),
      "login'; drop",
    ]) {
      const failure = await refused(() =>
        runtime.query(
          "INSERT INTO rate_limits (bucket, key_hash, window_start, count) VALUES ($1, $2, now(), 1)",
          [bad, digest()],
        ),
      );
      expect(failure.code, JSON.stringify(bad)).toBe(CHECK_VIOLATION);
      expect(failure.message).toContain("rate_limits_bucket_check");
    }
    for (const good of ["a", "login-ip", "a".repeat(40)]) {
      await runtime.query(
        "INSERT INTO rate_limits (bucket, key_hash, window_start, count) VALUES ($1, $2, now(), 1)",
        [good, digest()],
      );
    }
  });

  it("refuses a key that is not a SHA-256 digest (23514, rate_limits_key_hash_check): a raw IP address or email never lands here", async () => {
    for (const raw of [
      Buffer.from("203.0.113.9"),
      Buffer.from("victim@example.com"),
      Buffer.alloc(0),
      randomBytes(31),
      randomBytes(33),
    ]) {
      const failure = await refused(() =>
        runtime.query(
          "INSERT INTO rate_limits (bucket, key_hash, window_start, count) VALUES ('login-ip', $1, now(), 1)",
          [raw],
        ),
      );
      expect(failure.code).toBe(CHECK_VIOLATION);
      expect(failure.message).toContain("rate_limits_key_hash_check");
    }
  });

  it("refuses a negative count (23514, rate_limits_count_check) on insert and on update; zero is accepted; a missing count is 23502", async () => {
    const keyHash = digest();
    const negative = await refused(() =>
      runtime.query(
        "INSERT INTO rate_limits (bucket, key_hash, window_start, count) VALUES ('login-ip', $1, now(), -1)",
        [keyHash],
      ),
    );
    expect(negative.code).toBe(CHECK_VIOLATION);
    expect(negative.message).toContain("rate_limits_count_check");
    await runtime.query(
      "INSERT INTO rate_limits (bucket, key_hash, window_start, count) VALUES ('login-ip', $1, now(), 0)",
      [keyHash],
    );
    const lowered = await refused(() =>
      runtime.query(
        "UPDATE rate_limits SET count = count - 1 WHERE bucket = 'login-ip' AND key_hash = $1",
        [keyHash],
      ),
    );
    expect(lowered.code).toBe(CHECK_VIOLATION);
    const missing = await refused(() =>
      runtime.query(
        "INSERT INTO rate_limits (bucket, key_hash, window_start, count) VALUES ('login-ip', $1, now(), NULL)",
        [digest()],
      ),
    );
    expect(missing.code).toBe(NOT_NULL_VIOLATION);
  });

  it("the cleanup: the runtime role deletes only windows the owner backdated past the cutoff, and the live window stays", async () => {
    const keyHash = digest();
    await runtime.query(upsert, ["forgot-password-ip", keyHash]);
    await owner.query(
      `INSERT INTO rate_limits (bucket, key_hash, window_start, count)
       VALUES ('forgot-password-ip', $1, now() - interval '2 days', 5)`,
      [keyHash],
    );
    const deleted = await runtime.query(
      "DELETE FROM rate_limits WHERE bucket = 'forgot-password-ip' AND key_hash = $1 AND window_start < now() - interval '1 day'",
      [keyHash],
    );
    expect(deleted.rowCount).toBe(1);
    const left = await owner.query(
      "SELECT count FROM rate_limits WHERE bucket = 'forgot-password-ip' AND key_hash = $1",
      [keyHash],
    );
    expect(left.rows).toEqual([{ count: 1 }]);
  });
});

describe(
  "the cascade: deleting a user as the owner removes its credential, sessions and tokens, and nothing else",
  SLOW,
  () => {
    it("removes the three kinds of auth row of that user and leaves another user's rows and the counters alone", async () => {
      const gone = await newUser();
      const stays = await newUser();
      for (const userId of [gone, stays]) {
        await runtime.query(
          "INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, $2)",
          [userId, phc()],
        );
        await newSession(userId);
        await newSession(userId);
        await newToken(userId, "email_verification");
        await newToken(userId, "password_reset");
      }
      const keyHash = digest();
      await runtime.query(
        "INSERT INTO rate_limits (bucket, key_hash, window_start, count) VALUES ('login-ip', $1, now(), 4)",
        [keyHash],
      );
      const countsOf = async (userId: string) => {
        const { rows } = await owner.query(
          `SELECT (SELECT count(*)::int FROM user_credentials WHERE user_id = $1) AS credentials,
                (SELECT count(*)::int FROM sessions WHERE user_id = $1) AS sessions,
                (SELECT count(*)::int FROM auth_tokens WHERE user_id = $1) AS tokens`,
          [userId],
        );
        return rows[0];
      };
      expect(await countsOf(gone)).toEqual({ credentials: 1, sessions: 2, tokens: 2 });

      await owner.query("DELETE FROM users WHERE id = $1", [gone]);

      expect(await countsOf(gone)).toEqual({ credentials: 0, sessions: 0, tokens: 0 });
      expect(await countsOf(stays)).toEqual({ credentials: 1, sessions: 2, tokens: 2 }); // the control
      const counters = await owner.query(
        "SELECT count(*)::int AS n FROM rate_limits WHERE key_hash = $1",
        [keyHash],
      );
      expect(counters.rows[0].n).toBe(1);
    });
  },
);
