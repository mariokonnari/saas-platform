import { randomBytes } from "node:crypto";
import { RATE_LIMIT_BUCKETS } from "@saas/shared";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import type { Database } from "../src/index.js";
import {
  API_ORIGIN,
  sessionFor,
  startApiServer,
  withinOneWindow,
  type ApiResponse,
  type ApiServer,
} from "./support/api-server.js";
import {
  CHECK_EMAIL_BODY,
  derivationsOf,
  emailJobCount,
  goodPassword,
  hasSetCookie,
  INVALID_TOKEN_BODY,
  issueToken,
  jobTemplates,
  loginAs,
  postJson,
  sessionRows,
  storedHash,
  tokenDigest,
  uniqueAddress,
  verifiedUser,
  PURPOSE,
} from "./support/auth-flows.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { newUser, openDatabase } from "./support/seed.js";

// Forgot-password, resend-verification and reset-password through the real API on a real database (auth stop 5b; ADR 0013 D1, the flow
// table and its amendments; notes N226 and N227). The API is a child process over real HTTP. A token is issued through the data layer as the
// worker issues it (only its hash is stored); the worker itself is exercised in api-auth-flow.test.ts. Rows are backdated as the migration
// role, with no sleeps. Every password, token and address is made at run time (CLAUDE.md rule 15).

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

const forgot = (email: string) => postJson(api, "/auth/forgot-password", { email });
const resend = (email: string) => postJson(api, "/auth/resend-verification", { email });
const reset = (body: unknown) => postJson(api, "/auth/reset-password", body);
const unverifiedUser = async () => {
  const { rows } = await owner.query<{ id: string; email: string }>(
    "INSERT INTO users (email, name) VALUES ($1, 'A person') RETURNING id, email",
    [uniqueAddress()],
  );
  return rows[0]!;
};
const consumedAt = async (token: string) =>
  (
    await owner.query<{ consumed_at: Date | null }>(
      "SELECT consumed_at FROM auth_tokens WHERE token_hash = $1",
      [tokenDigest(token)],
    )
  ).rows[0]?.consumed_at;
const REJECTED = (code: string) => ({
  error: { code, message: "The password does not meet the requirements" },
});
const expectCheckEmail = (response: ApiResponse) => {
  expect(response.status).toBe(202);
  expect(response.comparable()).toEqual(CHECK_EMAIL_BODY);
  expect(hasSetCookie(response)).toBe(false);
};

describe.each([
  ["forgot-password", forgot, "password-reset"],
  ["resend-verification", resend, "account-exists"],
] as const)("POST /auth/%s", (name, send, verifiedTemplate) => {
  it(`a verified account: 202 and one ${verifiedTemplate} job`, SLOW, async () => {
    const user = await verifiedUser(owner, api, database);
    expectCheckEmail(await send(user.email));
    expect(await jobTemplates(owner, user.id)).toEqual([verifiedTemplate]);
  });

  it("an unverified account: 202 and one verify-email job", SLOW, async () => {
    const user = await unverifiedUser();
    expectCheckEmail(await send(user.email));
    expect(await jobTemplates(owner, user.id)).toEqual(["verify-email"]);
  });

  it(
    "an unknown address: 202, no job and no user created (the stated difference: one enqueue fewer)",
    SLOW,
    async () => {
      const usersBefore = await owner.query("SELECT count(*)::int AS n FROM users");
      const jobsBefore = await emailJobCount(owner);
      expectCheckEmail(await send(uniqueAddress()));
      expect(await emailJobCount(owner)).toBe(jobsBefore);
      const usersAfter = await owner.query("SELECT count(*)::int AS n FROM users");
      expect(usersAfter.rows[0].n).toBe(usersBefore.rows[0].n);
    },
  );

  it(
    "known verified, known unverified and unknown are byte for byte identical (a 202 has no request id), with no cookie",
    SLOW,
    async () => {
      const verified = await verifiedUser(owner, api, database);
      const unverified = await unverifiedUser();
      const responses = [
        await send(verified.email),
        await send(unverified.email),
        await send(uniqueAddress()),
      ];
      for (const response of responses) expectCheckEmail(response);
      expect(responses[0]?.comparable()).toEqual(responses[1]?.comparable());
      expect(responses[1]?.comparable()).toEqual(responses[2]?.comparable());
      expect(responses[0]?.headers["content-type"]).toBe(responses[2]?.headers["content-type"]);
      expect(responses[0]?.headers["content-length"]).toBe(responses[2]?.headers["content-length"]);
      // A 202 carries no request id at all (only an error body does), so the three bodies are byte for byte the same.
      expect(new Set(responses.map((response) => response.body))).toEqual(
        new Set([JSON.stringify(CHECK_EMAIL_BODY)]),
      );
    },
  );

  it(
    "the difference by mechanism: every path derives NOTHING, and only the job count differs (1, 1, 0)",
    SLOW,
    async () => {
      const verified = await verifiedUser(owner, api, database);
      const unverified = await unverifiedUser();
      const perPath: Record<string, { derivations: number; jobs: number }> = {};
      for (const [path, email] of [
        ["verified", verified.email],
        ["unverified", unverified.email],
        ["unknown", uniqueAddress()],
      ] as const) {
        const derivations = await derivationsOf(api);
        const jobs = await emailJobCount(owner);
        expectCheckEmail(await send(email));
        perPath[path] = {
          derivations: (await derivationsOf(api)) - derivations,
          jobs: (await emailJobCount(owner)) - jobs,
        };
      }
      expect(perPath).toEqual({
        verified: { derivations: 0, jobs: 1 },
        unverified: { derivations: 0, jobs: 1 },
        unknown: { derivations: 0, jobs: 0 },
      });
    },
  );

  it(
    "the address is matched without regard to case and surrounding space, as at sign-up",
    SLOW,
    async () => {
      const user = await unverifiedUser();
      expectCheckEmail(await send(`  ${user.email.toUpperCase()} `));
      expect(await jobTemplates(owner, user.id)).toEqual(["verify-email"]);
    },
  );

  it("the job holds ids and a template name and nothing else", SLOW, async () => {
    const user = await verifiedUser(owner, api, database);
    await send(user.email);
    const { rows } = await owner.query<{ data: Record<string, unknown> }>(
      "SELECT data FROM pgboss.job WHERE name = 'email.send' AND data->>'userId' = $1",
      [user.id],
    );
    expect(Object.keys(rows[0]?.data ?? {}).sort()).toEqual([
      "correlationId",
      "template",
      "userId",
      "v",
    ]);
    expect(JSON.stringify(rows[0]?.data)).not.toContain(user.email);
  });

  it.each([
    ["no email", {}],
    ["an empty email", { email: "" }],
    ["a control character", { email: "a\n@example.test" }],
    ["an extra field", { email: "a@example.test", name: "x" }],
    ["a number", { email: 5 }],
  ])(
    "%s is the shape 400, the same for every account, and enqueues nothing",
    SLOW,
    async (_case, body) => {
      const jobs = await emailJobCount(owner);
      const response = await postJson(api, `/auth/${name}`, body);
      expect(response.status).toBe(400);
      expect(response.comparable()).toEqual({
        error: { code: "bad_request", message: "Bad request" },
      });
      expect(await emailJobCount(owner)).toBe(jobs);
    },
  );

  const [addressBucket, accountBucket] =
    name === "forgot-password"
      ? (["forgot-address", "forgot-account"] as const)
      : (["resend-address", "resend-account"] as const);

  it(
    `is limited per email (${RATE_LIMIT_BUCKETS[accountBucket].max} an hour), and the 429 is identical for a known and an unknown address`,
    SLOW,
    async () => {
      await withinOneWindow(owner, async () => {
        const known = await unverifiedUser();
        const unknown = uniqueAddress();
        const last: ApiResponse[] = [];
        for (const email of [known.email, unknown]) {
          let response = await send(email);
          for (let i = 0; i < RATE_LIMIT_BUCKETS[accountBucket].max; i += 1)
            response = await send(email);
          last.push(response);
        }
        for (const response of last) {
          expect(response.status).toBe(429);
          expect(response.headers["retry-after"]).toMatch(/^\d+$/);
        }
        expect(last[0]?.comparable()).toEqual(last[1]?.comparable());
        // Only the allowed requests enqueued: the limit is checked before the handler.
        expect(await jobTemplates(owner, known.id)).toHaveLength(
          RATE_LIMIT_BUCKETS[accountBucket].max,
        );
      });
    },
  );

  it(
    `is limited per address (${RATE_LIMIT_BUCKETS[addressBucket].max} an hour) across many emails`,
    SLOW,
    async () => {
      await withinOneWindow(owner, async () => {
        let response = await send(uniqueAddress());
        for (let i = 0; i < RATE_LIMIT_BUCKETS[addressBucket].max; i += 1)
          response = await send(uniqueAddress());
        expect(response.status).toBe(429);
      });
    },
  );

  it(
    "success, refusal and 429 carry no-store and nosniff (landing row of stop 3a)",
    SLOW,
    async () => {
      await withinOneWindow(owner, async () => {
        const email = uniqueAddress();
        const responses = [await send(email), await postJson(api, `/auth/${name}`, {})];
        let last = await send(email);
        for (let i = 0; i < RATE_LIMIT_BUCKETS[accountBucket].max; i += 1) last = await send(email);
        expect(last.status).toBe(429);
        for (const response of [...responses, last]) {
          expect(response.headers["cache-control"]).toBe("no-store");
          expect(response.headers["x-content-type-options"]).toBe("nosniff");
        }
      });
    },
  );
});

describe("POST /auth/reset-password: a valid token", () => {
  it(
    "stores the new password, deletes EVERY session of the user, sets no cookie, and enqueues password-changed",
    SLOW,
    async () => {
      const user = await verifiedUser(owner, api, database);
      const first = await loginAs(api, user.email, user.password);
      const second = await loginAs(api, user.email, user.password);
      const other = await verifiedUser(owner, api, database);
      const bystander = await loginAs(api, other.email, other.password);
      const hashBefore = await storedHash(owner, user.id);
      const token = await issueToken(database, user.id, PURPOSE.reset);
      const password = goodPassword();

      const response = await reset({ token, password });

      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual({ status: "password_reset" });
      expect(hasSetCookie(response)).toBe(false);
      expect(await sessionRows(owner, user.id)).toBe(0);
      for (const dead of [first, second]) {
        expect(
          (await api.request("GET", "/auth/me", { headers: { cookie: dead.cookie } })).status,
        ).toBe(401);
      }
      // Another user's session is untouched (cross-user).
      expect(
        (await api.request("GET", "/auth/me", { headers: { cookie: bystander.cookie } })).status,
      ).toBe(200);
      expect(await storedHash(owner, user.id)).not.toBe(hashBefore);
      expect(await jobTemplates(owner, user.id)).toEqual(["password-changed"]);
      expect(await consumedAt(token)).toBeInstanceOf(Date);
      // The new password logs in, the old one does not.
      expect((await postJson(api, "/auth/login", { email: user.email, password })).status).toBe(
        200,
      );
      expect(
        (await postJson(api, "/auth/login", { email: user.email, password: user.password })).status,
      ).toBe(401);
    },
  );

  it(
    "a presented cookie of the same user is dead afterwards too: there is no auto-login",
    SLOW,
    async () => {
      const user = await verifiedUser(owner, api, database);
      const session = await loginAs(api, user.email, user.password);
      const token = await issueToken(database, user.id, PURPOSE.reset);
      const response = await postJson(
        api,
        "/auth/reset-password",
        { token, password: goodPassword() },
        { cookie: session.cookie },
      );
      expect(response.status).toBe(200);
      expect(hasSetCookie(response)).toBe(false);
      expect(
        (await api.request("GET", "/auth/me", { headers: { cookie: session.cookie } })).status,
      ).toBe(401);
    },
  );

  it(
    "the stored hash is argon2id and holds no raw password; the table holds no raw token",
    SLOW,
    async () => {
      const user = await verifiedUser(owner, api, database);
      const token = await issueToken(database, user.id, PURPOSE.reset);
      const password = goodPassword();
      expect((await reset({ token, password })).status).toBe(200);
      const hash = await storedHash(owner, user.id);
      expect(hash?.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);
      expect(hash).not.toContain(password);
      const dump = await owner.query<{ text: string }>("SELECT t::text AS text FROM auth_tokens t");
      expect(dump.rows.map((row) => row.text).join("\n")).not.toContain(token);
    },
  );
});

describe("POST /auth/reset-password: every invalid token gets one identical answer and changes nothing", () => {
  const cases: readonly [string, () => Promise<{ token: unknown; userId?: string }>][] = [
    ["unknown", async () => ({ token: randomBytes(32).toString("base64url") })],
    [
      "expired (backdated past its hour)",
      async () => {
        const user = await verifiedUser(owner, api, database);
        const token = await issueToken(database, user.id, PURPOSE.reset);
        await owner.query(
          "UPDATE auth_tokens SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second' WHERE token_hash = $1",
          [tokenDigest(token)],
        );
        return { token, userId: user.id };
      },
    ],
    [
      "reused",
      async () => {
        const user = await verifiedUser(owner, api, database);
        const token = await issueToken(database, user.id, PURPOSE.reset);
        expect((await reset({ token, password: goodPassword() })).status).toBe(200);
        return { token, userId: user.id };
      },
    ],
    [
      "a VERIFICATION token (the wrong purpose)",
      async () => {
        const user = await verifiedUser(owner, api, database);
        return {
          token: await issueToken(database, user.id, PURPOSE.verification),
          userId: user.id,
        };
      },
    ],
    ["malformed", async () => ({ token: randomBytes(8).toString("hex") })],
    ["a number", async () => ({ token: 42 })],
    ["missing", async () => ({ token: undefined })],
  ];

  it.each(cases)(
    "%s: the one 400, with no session deleted and no credential changed",
    SLOW,
    async (_name, make) => {
      const { token, userId } = await make();
      const sessionsBefore = userId === undefined ? 0 : await sessionRows(owner, userId);
      const session = userId === undefined ? undefined : await sessionFor(database, userId);
      const hashBefore = userId === undefined ? undefined : await storedHash(owner, userId);
      const jobsBefore = await emailJobCount(owner);

      const response = await reset(
        token === undefined ? { password: goodPassword() } : { token, password: goodPassword() },
      );

      expect(response.status).toBe(400);
      expect(response.comparable()).toEqual(INVALID_TOKEN_BODY);
      expect(await emailJobCount(owner)).toBe(jobsBefore);
      if (userId !== undefined && session !== undefined) {
        expect(await sessionRows(owner, userId)).toBe(sessionsBefore + 1);
        expect(await storedHash(owner, userId)).toBe(hashBefore);
      }
    },
  );

  it("the bodies of every case are identical except the request id", SLOW, async () => {
    const bodies = new Set<string>();
    for (const [, make] of cases) {
      const { token } = await make();
      const response = await reset(
        token === undefined ? { password: goodPassword() } : { token, password: goodPassword() },
      );
      bodies.add(JSON.stringify(response.comparable()));
    }
    expect([...bodies]).toEqual([JSON.stringify(INVALID_TOKEN_BODY)]);
  });

  it(
    "the reverse: a RESET token is refused by verify, and stays usable for reset",
    SLOW,
    async () => {
      const user = await newUser(owner);
      const token = await issueToken(database, user.id, PURPOSE.reset);
      const response = await postJson(api, "/auth/verify", { token, password: goodPassword() });
      expect(response.status).toBe(400);
      expect(response.comparable()).toEqual(INVALID_TOKEN_BODY);
      expect(await consumedAt(token)).toBeNull();
      expect(await storedHash(owner, user.id)).toBeUndefined();
      expect((await reset({ token, password: goodPassword() })).status).toBe(200);
    },
  );

  it(
    "a token is usable once: ten concurrent resets with it give one 200 and nine identical 400s",
    SLOW,
    async () => {
      const user = await verifiedUser(owner, api, database);
      const token = await issueToken(database, user.id, PURPOSE.reset);
      const responses = await Promise.all(
        Array.from({ length: 10 }, () => reset({ token, password: goodPassword() })),
      );
      expect(responses.filter((response) => response.status === 200)).toHaveLength(1);
      const refused = responses.filter((response) => response.status !== 200);
      expect(refused).toHaveLength(9);
      for (const response of refused) expect(response.comparable()).toEqual(INVALID_TOKEN_BODY);
      expect(await jobTemplates(owner, user.id)).toEqual(["password-changed"]);
    },
  );
});

describe("POST /auth/reset-password: the password policy comes first, the address rule after consume (note N221)", () => {
  it.each([
    ["too short", () => randomBytes(3).toString("hex"), "password_too_short"],
    ["too long", () => "a".repeat(129), "password_too_long"],
    [
      "with a control character",
      () => `${randomBytes(8).toString("hex")}\u0007`,
      "password_invalid_characters",
    ],
  ])(
    "%s: its code, nothing consumed, and the token stays usable",
    SLOW,
    async (_name, password, code) => {
      const user = await verifiedUser(owner, api, database);
      const token = await issueToken(database, user.id, PURPOSE.reset);
      const derivations = await derivationsOf(api);
      const response = await reset({ token, password: password() });
      expect(response.status).toBe(400);
      expect(response.comparable()).toEqual(REJECTED(code));
      expect(await derivationsOf(api)).toBe(derivations);
      expect(await consumedAt(token)).toBeNull();
      expect((await reset({ token, password: goodPassword() })).status).toBe(200);
    },
  );

  it(
    "the whole address: the generic code, rolled back, sessions kept, and the token stays usable",
    SLOW,
    async () => {
      const email = `${randomBytes(10).toString("hex")}@example.test`;
      const { rows } = await owner.query<{ id: string }>(
        "INSERT INTO users (email, name, email_verified_at) VALUES ($1, 'A person', now()) RETURNING id",
        [email],
      );
      const userId = rows[0]!.id;
      await sessionFor(database, userId);
      const token = await issueToken(database, userId, PURPOSE.reset);
      const response = await reset({ token, password: email });
      expect(response.status).toBe(400);
      expect(response.comparable()).toEqual(REJECTED("password_rejected"));
      expect(await consumedAt(token)).toBeNull();
      expect(await sessionRows(owner, userId)).toBe(1);
      expect(await storedHash(owner, userId)).toBeUndefined();
      expect(await jobTemplates(owner, userId)).toEqual([]);
      expect((await reset({ token, password: goodPassword() })).status).toBe(200);
    },
  );

  it(
    "a bad token with a weak password gets the password's code (the visible order of N221), the same for every token",
    SLOW,
    async () => {
      const user = await verifiedUser(owner, api, database);
      const real = await issueToken(database, user.id, PURPOSE.reset);
      const tooShort = randomBytes(3).toString("hex"); // 6 characters, under the minimum of 12
      const a = await reset({ token: real, password: tooShort });
      const b = await reset({ token: randomBytes(32).toString("base64url"), password: tooShort });
      expect(a.comparable()).toEqual(REJECTED("password_too_short"));
      expect(b.comparable()).toEqual(a.comparable());
    },
  );
});

describe("POST /auth/reset-password: the limit and the headers", () => {
  it(
    `is limited per address (${RATE_LIMIT_BUCKETS["reset-address"].max} per 15 minutes), and a request over it derives nothing`,
    SLOW,
    async () => {
      await withinOneWindow(owner, async () => {
        const send = () =>
          reset({ token: randomBytes(32).toString("base64url"), password: goodPassword() });
        let response = await send();
        for (let i = 0; i < RATE_LIMIT_BUCKETS["reset-address"].max; i += 1)
          response = await send();
        expect(response.status).toBe(429);
        const derivations = await derivationsOf(api);
        expect((await send()).status).toBe(429);
        expect(await derivationsOf(api)).toBe(derivations);
      });
    },
  );

  it("success, refusal and 429 carry no-store and nosniff", SLOW, async () => {
    await withinOneWindow(owner, async () => {
      const user = await verifiedUser(owner, api, database);
      const token = await issueToken(database, user.id, PURPOSE.reset);
      const responses = [
        await reset({ token, password: goodPassword() }),
        await reset({ token, password: goodPassword() }),
      ];
      let last = responses[1]!;
      for (let i = 0; i < RATE_LIMIT_BUCKETS["reset-address"].max; i += 1) {
        last = await reset({ token, password: goodPassword() });
      }
      expect(responses.map((response) => response.status)).toEqual([200, 400]);
      expect(last.status).toBe(429);
      for (const response of [...responses, last]) {
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(response.headers["x-content-type-options"]).toBe("nosniff");
      }
    });
  });

  it(
    "refuses a foreign origin before any database read (CSRF layer 1 covers the public routes)",
    SLOW,
    async () => {
      const user = await verifiedUser(owner, api, database);
      const token = await issueToken(database, user.id, PURPOSE.reset);
      const response = await postJson(
        api,
        "/auth/reset-password",
        { token, password: goodPassword() },
        { origin: "https://evil.example" },
      );
      expect(response.status).toBe(403);
      expect(await consumedAt(token)).toBeNull();
      expect(API_ORIGIN).not.toBe("https://evil.example");
    },
  );
});
