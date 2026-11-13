import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import type { Database } from "../src/index.js";
import { startApiServer, type ApiServer } from "./support/api-server.js";
import {
  goodPassword,
  hasSetCookie,
  issueToken,
  postJson,
  sessionRows,
  storedHash,
  tokenDigest,
  uniqueAddress,
} from "./support/auth-flows.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { newUser, openDatabase } from "./support/seed.js";

// POST /auth/verify through the real API on a real database (auth stop 5a; ADR 0013 D1; note N221). The API is a child process over real HTTP;
// rows are backdated as the migration role, with no sleeps. Every secret is made at run time.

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

const verify = (body: unknown) => postJson(api, "/auth/verify", body);
const emailVerifiedAt = async (userId: string) =>
  (
    await owner.query<{ email_verified_at: Date | null }>(
      "SELECT email_verified_at FROM users WHERE id = $1",
      [userId],
    )
  ).rows[0]?.email_verified_at;
const INVALID_TOKEN = {
  error: { code: "invalid_or_expired_token", message: "Invalid or expired token" },
};
const REJECTED = (code: string) => ({
  error: { code, message: "The password does not meet the requirements" },
});
/** A user whose address is long enough that the address itself passes the length rule of the policy. */
const newLongUser = async () => {
  const email = `${randomBytes(10).toString("hex")}@example.test`;
  const { rows } = await owner.query<{ id: string }>(
    "INSERT INTO users (email, name) VALUES ($1, 'A person') RETURNING id",
    [email],
  );
  return { id: rows[0]!.id, email, local: email.slice(0, email.indexOf("@")) };
};

describe("a valid token", () => {
  it(
    "stores the password, marks the address verified and starts no session (no auto-login)",
    SLOW,
    async () => {
      const user = await newUser(owner);
      const token = await issueToken(database, user.id);
      const password = goodPassword();
      const response = await verify({ token, password });

      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual({ status: "verified" });
      expect(hasSetCookie(response)).toBe(false);
      expect(await sessionRows(owner, user.id)).toBe(0);
      const hash = await storedHash(owner, user.id);
      expect(hash?.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);
      expect(hash).not.toContain(password);
      expect(await emailVerifiedAt(user.id)).toBeInstanceOf(Date);
    },
  );

  it("consumes the token and stores no raw value", SLOW, async () => {
    const user = await newUser(owner);
    const token = await issueToken(database, user.id);
    await verify({ token, password: goodPassword() });
    const { rows } = await owner.query<{ consumed_at: Date | null }>(
      "SELECT consumed_at FROM auth_tokens WHERE token_hash = $1",
      [tokenDigest(token)],
    );
    expect(rows[0]?.consumed_at).toBeInstanceOf(Date);
    const dump = await owner.query<{ text: string }>("SELECT t::text AS text FROM auth_tokens t");
    expect(dump.rows.map((row) => row.text).join("\n")).not.toContain(token);
  });
});

describe("every invalid token gets one identical answer", () => {
  const invalidCases: readonly [string, () => Promise<unknown>][] = [
    ["unknown", async () => randomBytes(32).toString("base64url")],
    [
      "expired",
      async () => {
        const user = await newUser(owner);
        const token = await issueToken(database, user.id);
        await owner.query(
          "UPDATE auth_tokens SET created_at = now() - interval '2 days', expires_at = now() - interval '1 second' WHERE token_hash = $1",
          [tokenDigest(token)],
        );
        return token;
      },
    ],
    [
      "reused",
      async () => {
        const user = await newUser(owner);
        const token = await issueToken(database, user.id);
        expect((await verify({ token, password: goodPassword() })).status).toBe(200);
        return token;
      },
    ],
    [
      "of the wrong purpose",
      async () => {
        const user = await newUser(owner);
        return issueToken(database, user.id, "password_reset");
      },
    ],
    ["too short", async () => "abc"],
    ["one character too long", async () => "a".repeat(44)],
    ["holding a character outside base64url", async () => `${"a".repeat(42)}+`],
    ["not a string", async () => 12345],
    ["an array", async () => [randomBytes(32).toString("base64url")]],
    ["null", async () => null],
  ];

  it.each(invalidCases)("%s", SLOW, async (_name, make) => {
    const token = await make();
    const response = await verify({ token, password: goodPassword() });
    expect(response.status).toBe(400);
    expect(response.comparable()).toEqual(INVALID_TOKEN);
    expect(hasSetCookie(response)).toBe(false);
  });

  it("a missing token is the same answer", SLOW, async () => {
    const response = await verify({ password: goodPassword() });
    expect(response.status).toBe(400);
    expect(response.comparable()).toEqual(INVALID_TOKEN);
  });

  it("a request id is the only difference between two refusals", SLOW, async () => {
    const first = await verify({ token: "abc", password: goodPassword() });
    const second = await verify({
      token: randomBytes(32).toString("base64url"),
      password: goodPassword(),
    });
    expect(first.body).not.toBe(second.body);
    expect(first.comparable()).toEqual(second.comparable());
  });

  it("an invalid token changes no row", SLOW, async () => {
    const user = await newUser(owner);
    await verify({ token: randomBytes(32).toString("base64url"), password: goodPassword() });
    expect(await storedHash(owner, user.id)).toBeUndefined();
    expect(await emailVerifiedAt(user.id)).toBeNull();
  });

  it(
    "a verification token cannot overwrite a password (D1 rule 5), with one identical answer",
    SLOW,
    async () => {
      const user = await newUser(owner);
      const first = await issueToken(database, user.id);
      expect((await verify({ token: first, password: goodPassword() })).status).toBe(200);
      const before = await storedHash(owner, user.id);

      const second = await issueToken(database, user.id);
      const response = await verify({ token: second, password: goodPassword() });

      expect(response.status).toBe(400);
      expect(response.comparable()).toEqual(INVALID_TOKEN);
      expect(await storedHash(owner, user.id)).toBe(before);
    },
  );

  it("of ten concurrent uses of one token exactly one succeeds", SLOW, async () => {
    const user = await newUser(owner);
    const token = await issueToken(database, user.id);
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => verify({ token, password: goodPassword() })),
    );
    expect(responses.filter((response) => response.status === 200)).toHaveLength(1);
    const refused = responses.filter((response) => response.status === 400);
    expect(refused).toHaveLength(9);
    for (const response of refused) expect(response.comparable()).toEqual(INVALID_TOKEN);
  });
});

describe("the password policy comes first (note N221)", () => {
  const weak: readonly [string, () => string, string][] = [
    ["too short", () => randomBytes(4).toString("hex"), "password_too_short"],
    ["too long", () => "x".repeat(129), "password_too_long"],
    ["over the input cap", () => "x".repeat(2000), "password_too_long"],
    ["common", () => ["pass", "word", "1234"].join(""), "password_too_common"],
    ["with a control character", () => `${goodPassword()}\u0007`, "password_invalid_characters"],
  ];

  it.each(weak)("%s: its code, and the token stays usable", SLOW, async (_name, make, code) => {
    const user = await newUser(owner);
    const token = await issueToken(database, user.id);
    const password = make();

    const refused = await verify({ token, password });

    expect(refused.status).toBe(400);
    expect(refused.comparable()).toEqual(REJECTED(code));
    expect(refused.body).not.toContain(password);
    expect(await storedHash(owner, user.id)).toBeUndefined();
    // The control: the token was not consumed, so the same token still works.
    expect((await verify({ token, password: goodPassword() })).status).toBe(200);
  });

  it(
    "the answer does not depend on the token: a bad token with a weak password gets the password's code",
    SLOW,
    async () => {
      const response = await verify({ token: "abc", password: randomBytes(4).toString("hex") });
      expect(response.status).toBe(400);
      expect(response.comparable()).toEqual(REJECTED("password_too_short"));
    },
  );

  it("the password must be a string: anything else is the shape error", SLOW, async () => {
    const response = await verify({ token: "abc", password: 12345 });
    expect(response.status).toBe(400);
    expect(response.comparable()).toEqual({
      error: { code: "bad_request", message: "Bad request" },
    });
  });
});

describe("the rule that needs the address runs after consume and rolls back (note N221)", () => {
  it.each([
    ["the whole address", (user: { email: string }) => user.email],
    ["the local part", (user: { local: string }) => user.local],
    ["the address in another case", (user: { email: string }) => user.email.toUpperCase()],
  ])("%s: the generic code, and the token stays usable", SLOW, async (_name, passwordOf) => {
    const user = await newLongUser();
    const token = await issueToken(database, user.id);
    const password = (passwordOf as (u: typeof user) => string)(user);

    const refused = await verify({ token, password });

    expect(refused.status).toBe(400);
    expect(refused.comparable()).toEqual(REJECTED("password_rejected"));
    expect(refused.body).not.toContain(password);
    expect(await storedHash(owner, user.id)).toBeUndefined();
    expect(await emailVerifiedAt(user.id)).toBeNull();
    const { rows } = await owner.query<{ consumed_at: Date | null }>(
      "SELECT consumed_at FROM auth_tokens WHERE token_hash = $1",
      [tokenDigest(token)],
    );
    expect(rows[0]?.consumed_at).toBeNull();
    expect((await verify({ token, password: goodPassword() })).status).toBe(200);
  });

  it(
    "a bad token with the address as password gets the token's answer: the address is never confirmed",
    SLOW,
    async () => {
      const user = await newLongUser();
      const response = await verify({ token: "abc", password: user.email });
      expect(response.status).toBe(400);
      expect(response.comparable()).toEqual(INVALID_TOKEN);
    },
  );
});

describe("the response headers of the real route", () => {
  it("success and refusal carry no-store and nosniff", SLOW, async () => {
    const user = await newUser(owner);
    const token = await issueToken(database, user.id);
    for (const response of [
      await verify({ token, password: goodPassword() }),
      await verify({ token, password: goodPassword() }),
    ]) {
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
    }
  });
});

it(
  "an unknown address has no bearing here: a token alone decides (control for the enumeration rule)",
  SLOW,
  async () => {
    const address = uniqueAddress();
    const { rows } = await owner.query("SELECT 1 FROM users WHERE email = $1", [address]);
    expect(rows).toHaveLength(0);
    const response = await verify({
      token: randomBytes(32).toString("base64url"),
      password: goodPassword(),
    });
    expect(response.comparable()).toEqual(INVALID_TOKEN);
  },
);
