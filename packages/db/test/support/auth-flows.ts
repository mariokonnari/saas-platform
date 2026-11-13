import { createHash, randomBytes } from "node:crypto";
import { INVALID_CURRENT_PASSWORD_CODE } from "@saas/shared";
import type pg from "pg";
import { withUnscoped, type Database } from "../../src/index.js";
import { API_ORIGIN, COOKIE_NAME, type ApiResponse, type ApiServer } from "./api-server.js";

// Test support for the auth flows of stop 5a. Every password, token and address is made at run time (CLAUDE.md rule 15).

/** A password that passes the policy, new on every call. */
export const goodPassword = (): string => randomBytes(18).toString("base64url");
export const emailToken = (): string => randomBytes(32).toString("base64url");
export const tokenDigest = (token: string): Buffer => createHash("sha256").update(token).digest();
export const uniqueAddress = (): string => `u${randomBytes(8).toString("hex")}@example.test`;

const SAME_ORIGIN_JSON = { origin: API_ORIGIN, "content-type": "application/json" };

export const postJson = (
  api: ApiServer,
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<ApiResponse> =>
  api.request("POST", url, {
    headers: { ...SAME_ORIGIN_JSON, ...headers },
    body: JSON.stringify(body),
  });

/** The value the response set for the session cookie, or undefined. */
export function sessionCookieOf(response: ApiResponse): string | undefined {
  const line = (response.headers["set-cookie"] ?? []).find((cookie) =>
    cookie.startsWith(`${COOKIE_NAME}=`),
  );
  return line?.split(";")[0]?.slice(COOKIE_NAME.length + 1);
}

export const hasSetCookie = (response: ApiResponse): boolean =>
  (response.headers["set-cookie"] ?? []).length > 0;

export const derivationsOf = async (api: ApiServer): Promise<number> =>
  (JSON.parse((await api.request("GET", "/test/derivations")).body) as { derivations: number })
    .derivations;

/** Stores a token as the worker would: only its hash. */
export async function issueToken(
  database: Database,
  userId: string,
  purpose: "email_verification" | "password_reset" = "email_verification",
): Promise<string> {
  const token = emailToken();
  await withUnscoped(database, (scope) =>
    scope.authTokens.issue({ userId, purpose, tokenHash: tokenDigest(token), ttlSeconds: 3600 }),
  );
  return token;
}

/** Makes a user verified with a real credential through the real route, and returns the password. */
export async function verifyUser(
  api: ApiServer,
  database: Database,
  userId: string,
): Promise<string> {
  const password = goodPassword();
  const token = await issueToken(database, userId);
  const response = await postJson(api, "/auth/verify", { token, password });
  if (response.status !== 200) throw new Error(`verify failed: ${response.status}`);
  return password;
}

export const storedHash = async (owner: pg.Client, userId: string): Promise<string | undefined> =>
  (
    await owner.query<{ password_hash: string }>(
      "SELECT password_hash FROM user_credentials WHERE user_id = $1",
      [userId],
    )
  ).rows[0]?.password_hash;

export const sessionRows = async (owner: pg.Client, userId: string): Promise<number> =>
  Number(
    (
      await owner.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM sessions WHERE user_id = $1",
        [userId],
      )
    ).rows[0]?.n,
  );

// Stop 5b (notes N226 and N227).

/** The two token purposes, named once, so a test passes `PURPOSE.reset` and not a literal to a token-named helper (CLAUDE.md rule 15, N225). */
export const PURPOSE = { verification: "email_verification", reset: "password_reset" } as const;

/** A user with a verified address and a real credential, made through the real verify route. */
export async function verifiedUser(
  owner: pg.Client,
  api: ApiServer,
  database: Database,
): Promise<{ id: string; email: string; password: string }> {
  const { rows } = await owner.query<{ id: string; email: string }>(
    "INSERT INTO users (email, name) VALUES ($1, 'A person') RETURNING id, email",
    [uniqueAddress()],
  );
  const user = rows[0]!;
  const password = await verifyUser(api, database, user.id);
  return { id: user.id, email: user.email, password };
}

export interface LoggedIn {
  rawId: string;
  cookie: string;
  csrfToken: string;
}

/** Logs in through the real route and returns the cookie and the CSRF token. */
export async function loginAs(api: ApiServer, email: string, password: string): Promise<LoggedIn> {
  const response = await postJson(api, "/auth/login", { email, password });
  if (response.status !== 200) throw new Error(`login failed: ${response.status}`);
  const rawId = sessionCookieOf(response) as string;
  const { csrfToken } = JSON.parse(response.body) as { csrfToken: string };
  return { rawId, cookie: `${COOKIE_NAME}=${rawId}`, csrfToken };
}

/** A POST of a session route: same origin, JSON, the cookie and the CSRF token. */
export const postAs = (api: ApiServer, url: string, session: LoggedIn, body?: unknown) =>
  api.request("POST", url, {
    headers: {
      origin: API_ORIGIN,
      cookie: session.cookie,
      "x-csrf-token": session.csrfToken,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** The templates of the `email.send` jobs enqueued for a user, oldest first. */
export async function jobTemplates(owner: pg.Client, userId: string): Promise<string[]> {
  const { rows } = await owner.query<{ template: string }>(
    "SELECT data->>'template' AS template FROM pgboss.job WHERE name = 'email.send' AND data->>'userId' = $1 ORDER BY created_on, id",
    [userId],
  );
  return rows.map((row) => row.template);
}

export const emailJobCount = async (owner: pg.Client): Promise<number> =>
  Number(
    (
      await owner.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM pgboss.job WHERE name = 'email.send'",
      )
    ).rows[0]?.n,
  );

/** The password gate of the child server: hold every new derivation, count them, run only the newest, or let all go. */
export const derivationGate = (api: ApiServer) => ({
  hold: () => api.request("POST", "/test/gate/hold", { headers: SAME_ORIGIN_JSON, body: "{}" }),
  held: async () =>
    (JSON.parse((await api.request("GET", "/test/gate/held")).body) as { held: number }).held,
  releaseLast: () =>
    api.request("POST", "/test/gate/release-last", { headers: SAME_ORIGIN_JSON, body: "{}" }),
  releaseAll: () =>
    api.request("POST", "/test/gate/release", { headers: SAME_ORIGIN_JSON, body: "{}" }),
});

export const INVALID_TOKEN_BODY = {
  error: { code: "invalid_or_expired_token", message: "Invalid or expired token" },
};
/** An error body of the API, as the routes build it: the code from @saas/shared, a fixed message. */
const errorBodyOf = (code: string, message: string) => ({ error: { code, message } });
export const INVALID_CURRENT_PASSWORD_BODY = errorBodyOf(
  INVALID_CURRENT_PASSWORD_CODE,
  "The current password is not correct",
);
export const CHECK_EMAIL_BODY = { status: "check_email" };
