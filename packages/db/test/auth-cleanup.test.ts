import { randomBytes } from "node:crypto";
import {
  AUTH_CLEANUP_BATCH_SIZE,
  RATE_LIMIT_CLEANUP_AFTER_SECONDS,
  RATE_LIMIT_RETENTION_SECONDS,
} from "@saas/shared";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import {
  cleanupExpiredAuth,
  type AuthCleanupRunner,
  type AuthCleanupScope,
} from "../src/auth-cleanup.js";
import { withUnscoped, type Database } from "../src/index.js";
import { startApiServer, type ApiServer } from "./support/api-server.js";
import { authError, csrf, digest, spellings } from "./support/auth.js";
import {
  emailToken,
  goodPassword,
  issueToken,
  postJson,
  tokenDigest,
  verifiedUser,
  PURPOSE,
} from "./support/auth-flows.js";
import { startEmailWorker } from "./support/email-worker.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { newUser, openDatabase } from "./support/seed.js";
import { waitFor } from "./support/worker-kit.js";

// The auth cleanup of stop 6 (note N229) on a real database. Time moves by BACKDATING rows as the migration role, never by sleeping,
// and nothing asserts a duration. Each claim has a control that would fail if the test did not reach the case.
//
//   1. what it deletes: expired sessions on either clock, expired tokens (a consumed one waits for its expiry), rate-limit windows that
//      started more than the retention plus the margin ago; every live row stays;
//   2. bounded batches: a backlog larger than one batch is cleaned completely, and no statement deletes more than one batch;
//   3. running it twice is harmless; it reads only three repositories of the unscoped scope;
//   4. it never WAITS for a lock a request holds (SKIP LOCKED), and racing the real login and reset routes ends in no 40P01 and no 500;
//   5. the worker's real handler logs counts only: no address, token, hash or CSRF token in any line.

const SLOW = { timeout: 180_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);

afterAll(async () => {
  await clones.finish();
}, SLOW.timeout);

const PRODUCTION = {
  batchSize: AUTH_CLEANUP_BATCH_SIZE,
  rateLimitRetainSeconds: RATE_LIMIT_CLEANUP_AFTER_SECONDS,
};

const runnerOf =
  (database: Database): AuthCleanupRunner =>
  (use) =>
    withUnscoped(database, (scope) => use(scope));

/** A runner that records what each batch statement returned, in order. */
function recordingRunner(database: Database) {
  const returned: number[] = [];
  const runner: AuthCleanupRunner = (use) =>
    withUnscoped(database, async (scope) => {
      const result = await use(scope);
      if (typeof result === "number") returned.push(result);
      return result;
    });
  return { runner, returned };
}

// ---- seeding, as the migration role (it owns the tables) ----------------------------------------------------------------------------

/** `count` sessions of `userId` with the given expiry. The id hashes and CSRF tokens are random in the database. */
async function seedSessions(
  owner: pg.Client,
  userId: string,
  count: number,
  state: "live" | "idle-expired" | "absolute-expired",
) {
  const expiry = {
    live: ["now() + interval '7 days'", "now() + interval '30 days'"],
    "idle-expired": ["now() - interval '1 minute'", "now() + interval '20 days'"],
    "absolute-expired": ["now() - interval '2 days'", "now() - interval '1 day'"],
  }[state];
  await owner.query(
    `INSERT INTO sessions (id_hash, user_id, csrf_token, created_at, last_seen_at, idle_expires_at, absolute_expires_at)
     SELECT sha256(convert_to(gen_random_uuid()::text || g::text, 'UTF8')), $1,
            rtrim(translate(encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'base64'), '+/', '-_'), '='),
            now() - interval '40 days', now() - interval '40 days', ${expiry[0]}, ${expiry[1]}
     FROM generate_series(1, $2::int) g`,
    [userId, count],
  );
}

/** One session with a KNOWN id hash and CSRF token, so a test can look for them. */
async function knownSession(
  owner: pg.Client,
  userId: string,
  state: "live" | "idle-expired" | "absolute-expired",
) {
  const idHash = digest();
  const csrfToken = csrf();
  const [idle, absolute] = {
    live: ["now() + interval '7 days'", "now() + interval '30 days'"],
    "idle-expired": ["now() - interval '1 minute'", "now() + interval '20 days'"],
    "absolute-expired": ["now() - interval '2 days'", "now() - interval '1 day'"],
  }[state];
  await owner.query(
    `INSERT INTO sessions (id_hash, user_id, csrf_token, created_at, last_seen_at, idle_expires_at, absolute_expires_at)
     VALUES ($1, $2, $3, now() - interval '40 days', now() - interval '40 days', ${idle}, ${absolute})`,
    [idHash, userId, csrfToken],
  );
  return { idHash, csrfToken };
}

/** One token with a known hash. `expired` backdates it; `consumed` marks it used a minute ago. */
async function knownToken(
  owner: pg.Client,
  userId: string,
  { expired, consumed, purpose }: { expired: boolean; consumed: boolean; purpose: string },
) {
  const raw = emailToken();
  const tokenHash = tokenDigest(raw);
  await owner.query(
    `INSERT INTO auth_tokens (token_hash, user_id, purpose, created_at, expires_at, consumed_at)
     VALUES ($1, $2, $3, now() - interval '2 hours',
             ${expired ? "now() - interval '1 second'" : "now() + interval '30 minutes'"},
             ${consumed ? "now() - interval '1 minute'" : "NULL"})`,
    [tokenHash, userId, purpose],
  );
  return { raw, tokenHash };
}

/** `count` consumed and expired tokens of one user (consumed rows are outside the one-live-token index). */
async function seedExpiredTokens(owner: pg.Client, userId: string, count: number) {
  await owner.query(
    `INSERT INTO auth_tokens (token_hash, user_id, purpose, created_at, expires_at, consumed_at)
     SELECT sha256(convert_to(gen_random_uuid()::text || g::text, 'UTF8')), $1, 'password_reset',
            now() - interval '3 hours', now() - interval '1 hour', now() - interval '2 hours'
     FROM generate_series(1, $2::int) g`,
    [userId, count],
  );
}

/** A rate-limit window with a known key that started `agoSeconds` before now. */
async function knownWindow(owner: pg.Client, agoSeconds: number) {
  const keyHash = digest();
  await owner.query(
    "INSERT INTO rate_limits (bucket, key_hash, window_start, count) VALUES ('login-address', $1, now() - make_interval(secs => $2), 3)",
    [keyHash, agoSeconds],
  );
  return keyHash;
}

async function seedOldWindows(owner: pg.Client, count: number) {
  await owner.query(
    `INSERT INTO rate_limits (bucket, key_hash, window_start, count)
     SELECT 'login-address', sha256(convert_to(gen_random_uuid()::text || g::text, 'UTF8')), now() - interval '2 days', 1
     FROM generate_series(1, $1::int) g`,
    [count],
  );
}

const countOf = async (owner: pg.Client, table: string): Promise<number> =>
  Number((await owner.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`)).rows[0]!.n);

/** Every row of the three tables, in a stable order, as text: a "nothing changed" check. */
async function snapshot(owner: pg.Client): Promise<string> {
  const parts: string[] = [];
  for (const [table, order] of [
    ["sessions", "id_hash"],
    ["auth_tokens", "token_hash"],
    ["rate_limits", "bucket, key_hash, window_start"],
  ] as const) {
    const { rows } = await owner.query(`SELECT * FROM ${table} ORDER BY ${order}`);
    parts.push(`${table}:${JSON.stringify(rows)}`);
  }
  return parts.join("\n");
}

// ---- 1 to 3: what it deletes, in bounded batches, twice, through three repositories ------------------------------------------------

describe("what the cleanup deletes and what it keeps (rows backdated as the migration role)", () => {
  let clone: CloneDatabase;
  let owner: pg.Client;
  let app: ReturnType<typeof openDatabase>;

  beforeAll(async () => {
    clone = await clones.create();
    owner = await clone.connect("migration");
    app = openDatabase(clones, clone, 3);
  }, SLOW.timeout);
  afterAll(async () => {
    await app?.close();
    await owner?.end();
  }, SLOW.timeout);
  beforeEach(async () => {
    await owner.query("DELETE FROM sessions; DELETE FROM auth_tokens; DELETE FROM rate_limits");
  });

  /** One of every case: what must go and what must stay. Returns the keys of what must stay. */
  async function seedEveryCase() {
    const user = await newUser(owner);
    const other = await newUser(owner);
    const live = [
      await knownSession(owner, user.id, "live"),
      await knownSession(owner, other.id, "live"),
    ];
    await knownSession(owner, user.id, "idle-expired");
    await knownSession(owner, other.id, "idle-expired");
    await knownSession(owner, user.id, "absolute-expired");
    await knownSession(owner, other.id, "absolute-expired");
    const liveToken = await knownToken(owner, user.id, {
      expired: false,
      consumed: false,
      purpose: PURPOSE.verification,
    });
    // A consumed token is kept until its expiry (note N229): used, harmless, and gone within its lifetime.
    const consumedLive = await knownToken(owner, user.id, {
      expired: false,
      consumed: true,
      purpose: PURPOSE.reset,
    });
    await knownToken(owner, other.id, { expired: true, consumed: false, purpose: PURPOSE.reset });
    await knownToken(owner, other.id, { expired: true, consumed: true, purpose: PURPOSE.reset });
    const keptWindows = [
      await knownWindow(owner, 0),
      // A window that started a minute LESS than the retention plus the margin ago: still kept.
      await knownWindow(owner, RATE_LIMIT_CLEANUP_AFTER_SECONDS - 60),
    ];
    await knownWindow(owner, RATE_LIMIT_CLEANUP_AFTER_SECONDS + 60);
    await knownWindow(owner, 2 * 24 * 3600);
    return {
      liveSessions: live.map((s) => s.idHash.toString("hex")).sort(),
      liveTokens: [liveToken.tokenHash, consumedLive.tokenHash]
        .map((h) => h.toString("hex"))
        .sort(),
      keptWindows: keptWindows.map((k) => k.toString("hex")).sort(),
    };
  }

  const hexes = async (sql: string) =>
    (await owner.query<{ h: string }>(sql)).rows.map((row) => row.h).sort();

  it(
    "deletes the expired sessions (idle and absolute), the expired tokens (consumed or not) and the old windows; every live row stays",
    async () => {
      const kept = await seedEveryCase();
      // CONTROL: the seed holds rows of every kind to delete, so a pass that deletes nothing cannot pass.
      expect(await countOf(owner, "sessions")).toBe(6);
      expect(await countOf(owner, "auth_tokens")).toBe(4);
      expect(await countOf(owner, "rate_limits")).toBe(4);

      const counts = await cleanupExpiredAuth(runnerOf(app.database), PRODUCTION);

      expect(counts).toEqual({ sessions: 4, authTokens: 2, rateLimits: 2, batches: 3 });
      expect(await hexes("SELECT encode(id_hash, 'hex') AS h FROM sessions")).toEqual(
        kept.liveSessions,
      );
      expect(await hexes("SELECT encode(token_hash, 'hex') AS h FROM auth_tokens")).toEqual(
        kept.liveTokens,
      );
      expect(await hexes("SELECT encode(key_hash, 'hex') AS h FROM rate_limits")).toEqual(
        kept.keptWindows,
      );
    },
    SLOW.timeout,
  );

  it("the rate-limit retention is the longest window plus the margin, derived (a window that started inside it is a live counter)", () => {
    expect(RATE_LIMIT_CLEANUP_AFTER_SECONDS).toBeGreaterThan(RATE_LIMIT_RETENTION_SECONDS);
    expect(RATE_LIMIT_CLEANUP_AFTER_SECONDS).toBe(RATE_LIMIT_RETENTION_SECONDS + 300);
  });

  it(
    "a backlog larger than one batch is cleaned completely, and no statement deletes more than one batch",
    async () => {
      const user = await newUser(owner);
      const batch = AUTH_CLEANUP_BATCH_SIZE;
      await seedSessions(owner, user.id, 2 * batch + 501, "idle-expired");
      await seedSessions(owner, user.id, 5, "live");
      await seedExpiredTokens(owner, user.id, batch + 200);
      await seedOldWindows(owner, batch + 1);
      // CONTROL: the backlog really is bigger than one batch in every table.
      expect(await countOf(owner, "sessions")).toBe(2 * batch + 506);
      expect(await countOf(owner, "auth_tokens")).toBe(batch + 200);
      expect(await countOf(owner, "rate_limits")).toBe(batch + 1);

      const { runner, returned } = recordingRunner(app.database);
      const counts = await cleanupExpiredAuth(runner, PRODUCTION);

      expect(counts).toEqual({
        sessions: 2 * batch + 501,
        authTokens: batch + 200,
        rateLimits: batch + 1,
        batches: 7,
      });
      // Each statement is one batch at most; the last of each table comes back short, which ends that table.
      expect(returned).toEqual([batch, batch, 501, batch, 200, batch, 1]);
      expect(Math.max(...returned)).toBeLessThanOrEqual(batch);
      expect(await countOf(owner, "sessions")).toBe(5);
      expect(await countOf(owner, "auth_tokens")).toBe(0);
      expect(await countOf(owner, "rate_limits")).toBe(0);
    },
    SLOW.timeout,
  );

  it(
    "running it twice is harmless: the second pass deletes nothing and every remaining row is unchanged",
    async () => {
      await seedEveryCase();
      const first = await cleanupExpiredAuth(runnerOf(app.database), PRODUCTION);
      expect(first.sessions + first.authTokens + first.rateLimits).toBe(8); // control: the first pass did work
      const before = await snapshot(owner);
      const second = await cleanupExpiredAuth(runnerOf(app.database), PRODUCTION);
      expect(second).toEqual({ sessions: 0, authTokens: 0, rateLimits: 0, batches: 3 });
      expect(await snapshot(owner)).toBe(before);
    },
    SLOW.timeout,
  );

  it(
    "it reads exactly three repositories of the unscoped scope (sessions, authTokens, rateLimits): no other table is reachable",
    async () => {
      await seedEveryCase();
      const read = new Set<string>();
      const runner: AuthCleanupRunner = (use) =>
        withUnscoped(app.database, (scope) =>
          use(
            new Proxy(scope, {
              get(target, key, receiver) {
                read.add(String(key));
                return Reflect.get(target, key, receiver) as unknown;
              },
            }),
          ),
        );
      const counts = await cleanupExpiredAuth(runner, PRODUCTION);
      expect(counts.sessions).toBeGreaterThan(0); // control: the pass ran through the recording scope
      expect([...read].sort()).toEqual(["authTokens", "rateLimits", "sessions"]);
      // The type says the same: the pass's scope has no users and no tenant repository at all.
      const reach = (scope: AuthCleanupScope) => [
        // @ts-expect-error users is not part of the cleanup's scope
        scope.users,
        // @ts-expect-error a tenant repository does not exist on the unscoped scope
        scope.projects,
      ];
      expect(reach).toBeTypeOf("function");
    },
    SLOW.timeout,
  );

  it(
    "a batch size that is not a whole number from 1 to 10,000 is refused by every function, never read as 'all'",
    async () => {
      for (const bad of [0, -1, 1.5, Number.NaN, 10_001]) {
        for (const run of [
          (scope: AuthCleanupScope) => scope.sessions.deleteExpired(bad),
          (scope: AuthCleanupScope) => scope.authTokens.deleteExpired(bad),
          (scope: AuthCleanupScope) => scope.rateLimits.deleteExpired(3600, bad),
        ]) {
          const error = await authError(() => withUnscoped(app.database, run));
          expect(error.code).toBe("INVALID_INPUT");
        }
      }
    },
    SLOW.timeout,
  );
});

// ---- 4: locks ----------------------------------------------------------------------------------------------------------------------

describe("the cleanup never waits for a lock a request holds", () => {
  it(
    "while a request's transaction holds a user's row, sessions, token and a counter, the pass completes without waiting, skips exactly those rows, and takes them on the next pass",
    async () => {
      const clone = await clones.create();
      const owner = await clone.connect("migration");
      const admin = await clone.connect("admin");
      const holder = await clone.connect("runtime");
      const app = openDatabase(clones, clone, 2);
      try {
        const held = await newUser(owner);
        const free = await newUser(owner);
        await seedSessions(owner, held.id, 20, "idle-expired");
        await seedSessions(owner, free.id, 20, "idle-expired");
        await knownToken(owner, held.id, { expired: true, consumed: true, purpose: PURPOSE.reset });
        await knownToken(owner, free.id, { expired: true, consumed: true, purpose: PURPOSE.reset });
        const heldWindow = await knownWindow(owner, 2 * 24 * 3600);
        await knownWindow(owner, 2 * 24 * 3600);

        // What a reset holds in the middle of its transaction (the lock order: the users row first), plus a limiter's counter.
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE", [held.id]);
        await holder.query("SELECT id_hash FROM sessions WHERE user_id = $1 FOR UPDATE", [held.id]);
        await holder.query("SELECT token_hash FROM auth_tokens WHERE user_id = $1 FOR UPDATE", [
          held.id,
        ]);
        await holder.query("SELECT count FROM rate_limits WHERE key_hash = $1 FOR UPDATE", [
          heldWindow,
        ]);

        // The pass runs with a small batch, so it makes many statements; meanwhile the admin watches for a runtime backend that waits
        // on a lock. The holder's own backend is idle in its transaction, so a waiter can only be the pass.
        let settled = false;
        let waited = false;
        const pass = cleanupExpiredAuth(runnerOf(app.database), {
          batchSize: 3,
          rateLimitRetainSeconds: RATE_LIMIT_CLEANUP_AFTER_SECONDS,
        }).finally(() => (settled = true));
        while (!settled) {
          const { rows } = await admin.query<{ n: string }>(
            "SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = current_database() AND usename = 'saas_runtime' AND wait_event_type = 'Lock'",
          );
          if (Number(rows[0]!.n) > 0) {
            waited = true;
            break;
          }
          await new Promise((resolve) => setImmediate(resolve));
        }
        if (waited) {
          await holder.query("ROLLBACK"); // let the waiting pass finish before failing
          await pass.catch(() => undefined);
        }
        expect(waited, "the cleanup waited for a lock a request held").toBe(false);
        const counts = await pass;
        // CONTROL that it did work: the rows nobody held are gone.
        expect(counts).toMatchObject({ sessions: 20, authTokens: 1, rateLimits: 1 });
        const left = async (table: string, column: string, value: unknown) =>
          Number(
            (
              await owner.query<{ n: string }>(
                `SELECT count(*)::text AS n FROM ${table} WHERE ${column} = $1`,
                [value],
              )
            ).rows[0]!.n,
          );
        expect(await left("sessions", "user_id", held.id)).toBe(20);
        expect(await left("auth_tokens", "user_id", held.id)).toBe(1);
        expect(await left("rate_limits", "key_hash", heldWindow)).toBe(1);

        await holder.query("COMMIT");
        const next = await cleanupExpiredAuth(runnerOf(app.database), PRODUCTION);
        expect(next).toMatchObject({ sessions: 20, authTokens: 1, rateLimits: 1 });
        expect(await countOf(owner, "sessions")).toBe(0);
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        await app.close();
        await holder.end();
        await admin.end();
        await owner.end();
      }
    },
    SLOW.timeout,
  );
});

describe("the cleanup racing the real login and reset routes (the API child, the runtime role)", () => {
  let clone: CloneDatabase;
  let owner: pg.Client;
  let app: ReturnType<typeof openDatabase>;
  let api: ApiServer;

  beforeAll(async () => {
    clone = await clones.create();
    owner = await clone.connect("migration");
    app = openDatabase(clones, clone, 4);
    api = await startApiServer(clones, clone);
  }, SLOW.timeout);
  afterAll(async () => {
    await api?.stop();
    await app?.close();
    await owner?.end();
  }, SLOW.timeout);

  it(
    "12 rounds of a login and a reset of the same user while a pass with a batch of 5 deletes that user's expired sessions: no 40P01, no 500, every pass completes",
    async (context) => {
      context.onTestFailed(() => console.error(`--- the API child's log ---\n${api.logs()}`));
      const user = await verifiedUser(owner, api, app.database);
      let password = user.password;
      const other = await newUser(owner);
      const statuses: number[] = [];
      for (let round = 0; round < 12; round += 1) {
        // Fresh limits each round (the per-account login limit is 10 in 15 minutes), then a backlog for the same user and another.
        await owner.query("DELETE FROM rate_limits");
        await seedSessions(owner, user.id, 60, "idle-expired");
        await seedSessions(owner, other.id, 60, "absolute-expired");
        await seedOldWindows(owner, 30);
        const token = await issueToken(app.database, user.id, PURPOSE.reset);
        const next = goodPassword();
        const [counts, login, reset] = await Promise.all([
          cleanupExpiredAuth(runnerOf(app.database), {
            batchSize: 5,
            rateLimitRetainSeconds: RATE_LIMIT_CLEANUP_AFTER_SECONDS,
          }),
          postJson(api, "/auth/login", { email: user.email, password }),
          postJson(api, "/auth/reset-password", { token, password: next }),
        ]);
        expect(counts.batches).toBeGreaterThan(3); // control: the pass made many statements in the race
        // Login with the old password wins (200) or loses (401) to the reset; both are answers, a 500 is not.
        expect([200, 401]).toContain(login.status);
        expect(reset.status).toBe(200);
        statuses.push(login.status, reset.status);
        password = next;
      }
      expect(statuses).toHaveLength(24);
      await api.flushLogs();
      const logs = api.logs();
      expect(logs).not.toContain("40P01");
      expect(logs).not.toMatch(/"statusCode":5\d\d/);
      // CONTROL that the log is read: the request lines of the rounds are there.
      expect(logs).toContain("/auth/reset-password");
    },
    SLOW.timeout,
  );
});

// ---- 5: the worker's real handler, and its log -------------------------------------------------------------------------------------

describe("the real auth.cleanup handler under the real worker (a child process): its log holds counts only", () => {
  it(
    "a job runs the pass, logs one line with the counts, and no address, session hash, CSRF token, token or key hash appears in any line",
    async () => {
      const clone = await clones.create();
      const owner = await clone.connect("migration");
      const app = openDatabase(clones, clone, 2);
      const worker = await startEmailWorker(clones, clone, "http://app.example.test");
      try {
        const user = await newUser(owner);
        const sentinels: string[] = [user.email];
        for (const state of ["idle-expired", "absolute-expired"] as const) {
          const session = await knownSession(owner, user.id, state);
          sentinels.push(...spellings(session.idHash), session.csrfToken);
        }
        const token = await knownToken(owner, user.id, {
          expired: true,
          consumed: false,
          purpose: PURPOSE.reset,
        });
        sentinels.push(token.raw, ...spellings(token.tokenHash));
        const window = await knownWindow(owner, 2 * 24 * 3600);
        sentinels.push(...spellings(window));
        // A random value that is in no row and no line: the sentinel check below must not pass by accident of its own spelling.
        sentinels.push(randomBytes(12).toString("hex"));

        const enqueued = await withUnscoped(app.database, (scope) =>
          scope.jobs.enqueue("auth.cleanup", {}),
        );
        expect(enqueued.status).toBe("queued");
        const jobId = (enqueued as { jobId: string }).jobId;
        // The facade writes "job completed" for this job AFTER the handler's own line, on the same stream, so once it has arrived
        // every line of the job has (the same role as the API's log-flush marker).
        const lines = () =>
          worker
            .logs()
            .split("\n")
            .filter((line) => line.startsWith("{"))
            .map((line) => JSON.parse(line) as Record<string, unknown>);
        await waitFor(
          () => lines().some((line) => line["jobId"] === jobId && line["msg"] === "job completed"),
          "the cleanup job to complete",
          60_000,
        );
        const finished = lines().filter((line) => line["msg"] === "auth cleanup finished");
        expect(finished).toHaveLength(1);
        expect(finished[0]).toMatchObject({
          jobId,
          deletedLogins: 2,
          deletedOneTimeCodes: 1,
          deletedCounters: 1,
          batches: 3,
        });
        // Counts only: compared with the facade's own "job started" line of this job (the logger's fields and the job's ids), the
        // handler's line adds exactly the four counts. A count under a redaction word would read [REDACTED] (how this test found the
        // first field names, N229).
        const started = lines().find(
          (line) => line["jobId"] === jobId && line["msg"] === "job started",
        );
        expect(started).toMatchObject({ jobId, attempt: 1 }); // control: the comparison line is this job's
        expect(
          Object.keys(finished[0]!)
            .filter((key) => !(key in started!))
            .sort(),
        ).toEqual(["batches", "deletedCounters", "deletedLogins", "deletedOneTimeCodes"]);
        expect(JSON.stringify(finished[0])).not.toContain("[REDACTED]");
        // CONTROL: the rows the sentinels name were real and are gone.
        expect(await countOf(owner, "sessions")).toBe(0);
        expect(await countOf(owner, "auth_tokens")).toBe(0);
        expect(await countOf(owner, "rate_limits")).toBe(0);
        const output = worker.logs();
        for (const sentinel of sentinels) expect(output).not.toContain(sentinel);
      } finally {
        await worker.stop();
        await app.close();
        await owner.end();
      }
    },
    SLOW.timeout,
  );
});
