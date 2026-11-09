import { createHash, randomBytes } from "node:crypto";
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
