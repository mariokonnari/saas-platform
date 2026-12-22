import { argon2Sync, randomBytes } from "node:crypto";
import { RATE_LIMIT_BUCKETS } from "@saas/shared";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import type { Database } from "../src/index.js";
import {
  API_ORIGIN,
  COOKIE_NAME,
  cookieFor,
  digestOf,
  sessionFor,
  startApiServer,
  withinOneWindow,
  type ApiResponse,
  type ApiServer,
} from "./support/api-server.js";
import {
  derivationsOf,
  goodPassword,
  hasSetCookie,
  issueToken,
  postJson,
  sessionCookieOf,
  sessionRows,
  storedHash,
  uniqueAddress,
  verifyUser,
} from "./support/auth-flows.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { newUser, openDatabase } from "./support/seed.js";

// POST /auth/login and POST /auth/logout through the real API on a real database (auth stop 5a; ADR 0013). Real HTTP and real cookies; the
// argon2 derivations of the child are COUNTED (no test asserts wall-clock time). Every secret is made at run time.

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

const login = (email: string, password: string, headers: Record<string, string> = {}) =>
  postJson(api, "/auth/login", { email, password }, headers);
const me = (cookie: string) => api.request("GET", "/auth/me", { headers: { cookie } });
const INVALID = { error: { code: "invalid_credentials", message: "Invalid credentials" } };

/** A verified user with a real credential. */
async function account() {
  const user = await newUser(owner);
  const password = await verifyUser(api, database, user.id);
  return { ...user, password };
}

describe("a correct login", () => {
  it("returns the user and a CSRF token and sets the session cookie", SLOW, async () => {
    const user = await account();
    const response = await login(user.email, user.password);

    expect(response.status).toBe(200);
    const body = JSON.parse(response.body) as {
      user: { id: string; email: string; emailVerifiedAt: string };
      csrfToken: string;
      demo: unknown;
    };
    expect(body.user.id).toBe(user.id);
    // The same shape as /auth/me (going-public stop 6.2): a real account's demo is null, and the field is there.
    expect(body).toHaveProperty("demo", null);
    expect(body.user.email).toBe(user.email);
    expect(body.user.emailVerifiedAt).not.toBeNull();
    expect(body.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const cookie = sessionCookieOf(response);
    expect(cookie).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const header = (response.headers["set-cookie"] ?? [])[0] ?? "";
    expect(header).toContain("HttpOnly");
    expect(header).toContain("Secure");
    expect(header).toContain("SameSite=Lax");
    const { rows } = await owner.query("SELECT 1 FROM sessions WHERE id_hash = $1", [
      digestOf(cookie as string),
    ]);
    expect(rows).toHaveLength(1);
    expect((await me(cookieFor(cookie as string))).status).toBe(200);
  });

  it("the address is case-insensitive, as sign-up treats it", SLOW, async () => {
    const user = await account();
    expect((await login(user.email.toUpperCase(), user.password)).status).toBe(200);
  });

  it("carries no-store and nosniff", SLOW, async () => {
    const user = await account();
    const response = await login(user.email, user.password);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  });
});

describe("the enumeration rule: one identical 401", () => {
  it(
    "unknown, unverified and wrong password are identical except the request id, and none sets a cookie",
    SLOW,
    async () => {
      const known = await account();
      const unverified = await newUser(owner);

      const responses = [
        await login(uniqueAddress(), goodPassword()),
        await login(unverified.email, goodPassword()),
        await login(known.email, goodPassword()),
      ];

      for (const response of responses) {
        expect(response.status).toBe(401);
        expect(response.comparable()).toEqual(INVALID);
        expect(hasSetCookie(response)).toBe(false);
        expect(response.headers["cache-control"]).toBe("no-store");
      }
      const ids = responses.map(
        (response) => (JSON.parse(response.body) as { requestId: string }).requestId,
      );
      expect(new Set(ids).size).toBe(3);
    },
  );
});

describe("the same work on every path: derivations are counted, never timed", () => {
  const delta = async (run: () => Promise<ApiResponse>) => {
    const before = await derivationsOf(api);
    const response = await run();
    return { response, count: (await derivationsOf(api)) - before };
  };

  it(
    "exactly one derivation for a correct password, a wrong one, an unknown account and an unverified one",
    SLOW,
    async () => {
      const known = await account();
      const unverified = await newUser(owner);

      const correct = await delta(() => login(known.email, known.password));
      const wrong = await delta(() => login(known.email, goodPassword()));
      const unknown = await delta(() => login(uniqueAddress(), goodPassword()));
      const noCredential = await delta(() => login(unverified.email, goodPassword()));

      expect([correct.count, wrong.count, unknown.count, noCredential.count]).toEqual([1, 1, 1, 1]);
      expect(correct.response.status).toBe(200);
      expect([
        wrong.response.status,
        unknown.response.status,
        noCredential.response.status,
      ]).toEqual([401, 401, 401]);
    },
  );

  it(
    "a password over the size cap derives nothing, for a known and an unknown account alike",
    SLOW,
    async () => {
      const known = await account();
      const oversize = "x".repeat(2000);
      const counts = [
        (await delta(() => login(known.email, oversize))).count,
        (await delta(() => login(uniqueAddress(), oversize))).count,
      ];
      expect(counts).toEqual([0, 0]);
    },
  );

  it("a request over a limit derives nothing: the limiter runs before the hash", SLOW, async () => {
    await withinOneWindow(owner, async () => {
      const email = uniqueAddress();
      for (let i = 0; i < RATE_LIMIT_BUCKETS["login-account"].max; i += 1) {
        await login(email, goodPassword());
      }
      const refused = await delta(() => login(email, goodPassword()));
      expect(refused.response.status).toBe(429);
      expect(refused.count).toBe(0);
    });
  });
});

describe("the rehash of an old hash at login (landing row of stop 2)", () => {
  /** A real argon2id hash with cheaper parameters than the constants. */
  const oldCostHash = (password: string): string => {
    const salt = randomBytes(16);
    const tag = argon2Sync("argon2id", {
      message: Buffer.from(password),
      nonce: salt,
      parallelism: 1,
      tagLength: 32,
      memory: 9216,
      passes: 2,
    });
    const b64 = (value: Buffer) => value.toString("base64").replace(/=+$/, "");
    return `$argon2id$v=19$m=9216,t=2,p=1$${b64(salt)}$${b64(tag)}`;
  };

  it(
    "upgrades the stored hash at a correct login, and the next login does not rehash",
    SLOW,
    async () => {
      const user = await newUser(owner);
      const password = goodPassword();
      const old = oldCostHash(password);
      await owner.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, $2)", [
        user.id,
        old,
      ]);

      const before = await derivationsOf(api);
      expect((await login(user.email, password)).status).toBe(200);
      expect((await derivationsOf(api)) - before).toBe(2); // the verification and the new hash

      const upgraded = await storedHash(owner, user.id);
      expect(upgraded).not.toBe(old);
      expect(upgraded?.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);

      const next = await derivationsOf(api);
      expect((await login(user.email, password)).status).toBe(200);
      expect((await derivationsOf(api)) - next).toBe(1);
      expect(await storedHash(owner, user.id)).toBe(upgraded);
    },
  );

  it("a wrong password never rewrites the hash", SLOW, async () => {
    const user = await newUser(owner);
    const old = oldCostHash(goodPassword());
    await owner.query("INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, $2)", [
      user.id,
      old,
    ]);
    expect((await login(user.email, goodPassword())).status).toBe(401);
    expect(await storedHash(owner, user.id)).toBe(old);
  });
});

describe("fixation: a presented session never survives a login", () => {
  it("a presented cookie is deleted and replaced by a new id", SLOW, async () => {
    const user = await account();
    const presented = await sessionFor(database, user.id);

    const response = await login(user.email, user.password, { cookie: presented.cookie });

    expect(response.status).toBe(200);
    const cookie = sessionCookieOf(response) as string;
    expect(cookie).not.toBe(presented.rawId);
    const { rows } = await owner.query("SELECT 1 FROM sessions WHERE id_hash = $1", [
      presented.idHash,
    ]);
    expect(rows).toHaveLength(0);
    expect((await me(presented.cookie)).status).toBe(401);
    expect((await me(cookieFor(cookie))).status).toBe(200);
  });

  it(
    "a presented session of ANOTHER user is deleted too, and its CSRF token is not the new one",
    SLOW,
    async () => {
      const user = await account();
      const victim = await newUser(owner);
      const presented = await sessionFor(database, victim.id);

      const response = await login(user.email, user.password, { cookie: presented.cookie });

      expect(response.status).toBe(200);
      expect(await sessionRows(owner, victim.id)).toBe(0);
      expect((JSON.parse(response.body) as { csrfToken: string }).csrfToken).not.toBe(
        presented.token,
      );
    },
  );

  it("a failed login deletes nothing", SLOW, async () => {
    const user = await account();
    const presented = await sessionFor(database, user.id);
    expect((await login(user.email, goodPassword(), { cookie: presented.cookie })).status).toBe(
      401,
    );
    expect((await me(presented.cookie)).status).toBe(200);
  });

  it("a malformed presented cookie is ignored and the login works (control)", SLOW, async () => {
    const user = await account();
    const response = await login(user.email, user.password, {
      cookie: `${COOKIE_NAME}=not-a-real-id`,
    });
    expect(response.status).toBe(200);
  });
});

describe("a full password gate", () => {
  afterEach(async () => {
    await api.request("POST", "/test/gate/release", { headers: { origin: API_ORIGIN } });
  });

  it(
    "a login gets a 503 with Retry-After, the same for a known and an unknown account",
    SLOW,
    async () => {
      const known = await account();
      await api.request("POST", "/test/gate/fill", { headers: { origin: API_ORIGIN } });

      const responses = [
        await login(known.email, known.password),
        await login(uniqueAddress(), goodPassword()),
      ];

      for (const response of responses) {
        expect(response.status).toBe(503);
        expect(response.headers["retry-after"]).toBe("5");
        expect(response.comparable()).toEqual({
          error: { code: "temporarily_unavailable", message: "Temporarily unavailable" },
        });
      }
      await api.request("POST", "/test/gate/release", { headers: { origin: API_ORIGIN } });
      expect((await login(known.email, known.password)).status).toBe(200);
    },
  );

  it("a verify gets a 503 and the token stays usable", SLOW, async () => {
    const user = await newUser(owner);
    const token = await issueToken(database, user.id);
    await api.request("POST", "/test/gate/fill", { headers: { origin: API_ORIGIN } });

    const refused = await postJson(api, "/auth/verify", { token, password: goodPassword() });
    expect(refused.status).toBe(503);

    await api.request("POST", "/test/gate/release", { headers: { origin: API_ORIGIN } });
    expect((await postJson(api, "/auth/verify", { token, password: goodPassword() })).status).toBe(
      200,
    );
  });
});

describe("POST /auth/login: the body", () => {
  it.each([
    ["no password", { email: "a@example.test" }],
    ["a password that is not a string", { email: "a@example.test", password: 5 }],
    ["no email", { password: "x" }],
    ["an extra field", { email: "a@example.test", password: "x", remember: true }],
    ["a control character in the address", { email: "a\u0000@example.test", password: "x" }],
  ])("%s is a 400 that does not depend on any account", SLOW, async (_name, body) => {
    const response = await postJson(api, "/auth/login", body);
    expect(response.status).toBe(400);
    expect(response.comparable()).toEqual({
      error: { code: "bad_request", message: "Bad request" },
    });
  });
});

describe("POST /auth/logout", () => {
  const logout = (cookie: string, csrf?: string) =>
    api.request("POST", "/auth/logout", {
      headers: {
        origin: API_ORIGIN,
        cookie,
        ...(csrf === undefined ? {} : { "x-csrf-token": csrf }),
      },
    });

  it("deletes the session, clears the cookie and answers 204 with no body", SLOW, async () => {
    const user = await newUser(owner);
    const session = await sessionFor(database, user.id);

    const response = await logout(session.cookie, session.token);

    expect(response.status).toBe(204);
    expect(response.body).toBe("");
    expect((response.headers["set-cookie"] ?? []).join(";")).toContain(`${COOKIE_NAME}=;`);
    expect(await sessionRows(owner, user.id)).toBe(0);
    expect((await me(session.cookie)).status).toBe(401);
  });

  it(
    "a repeat with the dead cookie gets the guard's 401, which clears the cookie too (note N221)",
    SLOW,
    async () => {
      const user = await newUser(owner);
      const session = await sessionFor(database, user.id);
      await logout(session.cookie, session.token);

      const again = await logout(session.cookie, session.token);

      expect(again.status).toBe(401);
      expect((again.headers["set-cookie"] ?? []).join(";")).toContain(`${COOKIE_NAME}=;`);
      expect(await sessionRows(owner, user.id)).toBe(0);
    },
  );

  it(
    "two concurrent logouts of one session: at least one 204, the other 204 or the guard's 401, and the row is gone",
    SLOW,
    async () => {
      // The guard's read and the handler's delete are two transactions, so the second request can be either side of the first's delete.
      const user = await newUser(owner);
      const session = await sessionFor(database, user.id);
      const statuses = (
        await Promise.all([
          logout(session.cookie, session.token),
          logout(session.cookie, session.token),
        ])
      )
        .map((response) => response.status)
        .sort();
      expect(statuses[0]).toBe(204);
      expect([204, 401]).toContain(statuses[1]);
      expect(await sessionRows(owner, user.id)).toBe(0);
    },
  );

  it("without the CSRF token it is refused and the session survives (control)", SLOW, async () => {
    const user = await newUser(owner);
    const session = await sessionFor(database, user.id);
    expect((await logout(session.cookie)).status).toBe(403);
    expect(await sessionRows(owner, user.id)).toBe(1);
  });

  it("logs out only the presented session: another of the same user stays", SLOW, async () => {
    const user = await newUser(owner);
    const first = await sessionFor(database, user.id);
    const second = await sessionFor(database, user.id);
    await logout(first.cookie, first.token);
    expect((await me(second.cookie)).status).toBe(200);
  });
});

describe("rate limits on the real routes", () => {
  const refusesAfter = async (
    max: number,
    send: () => Promise<ApiResponse>,
  ): Promise<ApiResponse> => {
    for (let i = 0; i < max; i += 1) {
      expect((await send()).status).not.toBe(429);
    }
    return send();
  };

  it("login: per account, and another account is not affected (control)", SLOW, async () => {
    await withinOneWindow(owner, async () => {
      const victim = await account();
      await owner.query("DELETE FROM rate_limits");
      const refused = await refusesAfter(RATE_LIMIT_BUCKETS["login-account"].max, () =>
        login(victim.email, goodPassword()),
      );
      expect(refused.status).toBe(429);
      expect(refused.headers["retry-after"]).toBeDefined();
      expect(refused.headers["cache-control"]).toBe("no-store");
      expect(refused.headers["x-content-type-options"]).toBe("nosniff");
      expect(refused.comparable()).toEqual({
        error: { code: "rate_limited", message: "Too many requests" },
      });
      expect((await login(uniqueAddress(), goodPassword())).status).toBe(401);
    });
  });

  it("the 429 is identical for a known and an unknown account", SLOW, async () => {
    await withinOneWindow(owner, async () => {
      const known = await account();
      await owner.query("DELETE FROM rate_limits");
      const unknown = uniqueAddress();
      for (let i = 0; i < RATE_LIMIT_BUCKETS["login-account"].max; i += 1) {
        await login(known.email, goodPassword());
        await login(unknown, goodPassword());
      }
      const knownRefused = await login(known.email, goodPassword());
      const unknownRefused = await login(unknown, goodPassword());
      expect([knownRefused.status, unknownRefused.status]).toEqual([429, 429]);
      expect(knownRefused.comparable()).toEqual(unknownRefused.comparable());
    });
  });

  it("login: per address across many accounts", SLOW, async () => {
    await withinOneWindow(owner, async () => {
      const refused = await refusesAfter(RATE_LIMIT_BUCKETS["login-address"].max, () =>
        login(uniqueAddress(), goodPassword()),
      );
      expect(refused.status).toBe(429);
    });
  });

  it("sign-up: per email, and another email is not affected (control)", SLOW, async () => {
    await withinOneWindow(owner, async () => {
      const email = uniqueAddress();
      const refused = await refusesAfter(RATE_LIMIT_BUCKETS["sign-up-account"].max, () =>
        postJson(api, "/auth/sign-up", { name: "A person", email }),
      );
      expect(refused.status).toBe(429);
      expect(
        (await postJson(api, "/auth/sign-up", { name: "A person", email: uniqueAddress() })).status,
      ).toBe(202);
    });
  });

  it("sign-up: per address across many emails", SLOW, async () => {
    await withinOneWindow(owner, async () => {
      const refused = await refusesAfter(RATE_LIMIT_BUCKETS["sign-up-address"].max, () =>
        postJson(api, "/auth/sign-up", { name: "A person", email: uniqueAddress() }),
      );
      expect(refused.status).toBe(429);
    });
  });

  it("verify: per address", SLOW, async () => {
    await withinOneWindow(owner, async () => {
      const refused = await refusesAfter(RATE_LIMIT_BUCKETS["verify-address"].max, () =>
        postJson(api, "/auth/verify", { token: "abc", password: goodPassword() }),
      );
      expect(refused.status).toBe(429);
    });
  });

  it("logout is not rate limited: it is a session route", SLOW, async () => {
    const routes = JSON.parse((await api.request("GET", "/test/routes")).body) as {
      url: string;
      rateLimit: string[];
    }[];
    expect(routes.find((route) => route.url === "/auth/logout")?.rateLimit).toEqual([]);
  });
});

describe("every real route under /auth carries no-store and nosniff (landing row of stop 3a)", () => {
  const assertHeaders = (response: ApiResponse) => {
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  };

  it("sign-up: 202, 400 and 429", SLOW, async () => {
    await withinOneWindow(owner, async () => {
      const email = uniqueAddress();
      const send = () => postJson(api, "/auth/sign-up", { name: "A person", email });
      assertHeaders(await send());
      assertHeaders(await postJson(api, "/auth/sign-up", { name: "A person" }));
      let last = await send();
      for (let i = 0; i < RATE_LIMIT_BUCKETS["sign-up-account"].max; i += 1) last = await send();
      expect(last.status).toBe(429);
      assertHeaders(last);
    });
  });

  it("verify: 429 (its 200 and 400 are in the verify suite)", SLOW, async () => {
    await withinOneWindow(owner, async () => {
      let last = await postJson(api, "/auth/verify", { token: "abc", password: goodPassword() });
      for (let i = 0; i < RATE_LIMIT_BUCKETS["verify-address"].max; i += 1) {
        last = await postJson(api, "/auth/verify", { token: "abc", password: goodPassword() });
      }
      expect(last.status).toBe(429);
      assertHeaders(last);
    });
  });

  it("logout: 204 and 401", SLOW, async () => {
    const user = await newUser(owner);
    const session = await sessionFor(database, user.id);
    const headers = { origin: API_ORIGIN, cookie: session.cookie, "x-csrf-token": session.token };
    assertHeaders(await api.request("POST", "/auth/logout", { headers }));
    assertHeaders(await api.request("POST", "/auth/logout", { headers }));
  });
});

describe("the real routes in the route table", () => {
  it("declare their policy, buckets and CSRF status", SLOW, async () => {
    const routes = JSON.parse((await api.request("GET", "/test/routes")).body) as {
      method: string;
      url: string;
      policy: string;
      csrf: string;
      rateLimit: string[];
      inOrganizationGroup: boolean;
    }[];
    const auth = routes.filter(
      (route) => route.url.startsWith("/auth/") && route.method !== "HEAD",
    );
    // Since the authorization foundation's stop 2 every entry also says whether the route is in the organization group (none of
    // these is, and none declares a permission or ownership, so those two keys are absent from the JSON).
    const outsideTheGroup = <T extends object>(route: T) => ({
      ...route,
      inOrganizationGroup: false,
    });
    expect(auth).toEqual(
      [
        { method: "GET", url: "/auth/me", policy: "session", csrf: "safe", rateLimit: [] },
        // Whether sign-up is open (going-public stop 2, ADR 0011's amendment of 2026-12-07): public, no bucket, no database.
        { method: "GET", url: "/auth/options", policy: "public", csrf: "safe", rateLimit: [] },
        {
          method: "POST",
          url: "/auth/sign-up",
          policy: "public",
          csrf: "checked",
          rateLimit: ["sign-up-address", "sign-up-account"],
        },
        {
          method: "POST",
          url: "/auth/verify",
          policy: "public",
          csrf: "checked",
          rateLimit: ["verify-address"],
        },
        {
          method: "POST",
          url: "/auth/login",
          policy: "public",
          csrf: "checked",
          rateLimit: ["login-address", "login-account"],
        },
        { method: "POST", url: "/auth/logout", policy: "session", csrf: "checked", rateLimit: [] },
        {
          method: "POST",
          url: "/auth/forgot-password",
          policy: "public",
          csrf: "checked",
          rateLimit: ["forgot-address", "forgot-account"],
        },
        {
          method: "POST",
          url: "/auth/resend-verification",
          policy: "public",
          csrf: "checked",
          rateLimit: ["resend-address", "resend-account"],
        },
        {
          method: "POST",
          url: "/auth/reset-password",
          policy: "public",
          csrf: "checked",
          rateLimit: ["reset-address"],
        },
        {
          method: "POST",
          url: "/auth/change-password",
          policy: "session",
          csrf: "checked",
          rateLimit: ["change-password-account"],
        },
        {
          method: "POST",
          url: "/auth/logout-all",
          policy: "session",
          csrf: "checked",
          rateLimit: [],
        },
      ].map(outsideTheGroup),
    );
  });
});
