import { randomBytes } from "node:crypto";
import { sha256 } from "@saas/core";
import { withUnscoped, type Database, type UnscopedScope } from "@saas/db";
import type { SessionSettings } from "@saas/shared";
import type { FastifyReply } from "fastify";

// The session cookie and the session id (auth stop 3b; ADR 0003 rules 2 and 4, ADR 0013 "Further rules").
//
// The cookie holds 32 random bytes as base64url; the database holds only their SHA-256, so a leak of the table does not yield usable
// cookies. This file is the ONE place that sets the cookie and the ONE place that clears it, so the attributes cannot differ between
// them: a browser only overwrites or removes a `__Host-` cookie when the attributes match.
//
// Max-Age is the ABSOLUTE lifetime, set once (decided by the owner, 2026-11-08, note N214). The database alone decides whether a session is
// alive, so the browser's copy of the expiry never needs to follow the idle slide; a cookie that outlives its idle window is refused
// and cleared by the first 401.
//
// NOT PROVEN HERE: that Chromium accepts a `Secure` cookie from http://127.0.0.1 in development. That is proven in stop 8 (ADR 0013); if
// it does not, a development-only cookie name is the fallback. A test of this stop reads the header, which says nothing about a browser.

export const SESSION_ID_BYTES = 32;

/** 32 bytes in base64url is exactly 43 characters. Anything else is not a session id, and is refused without a database read. */
const SESSION_ID_TEXT = /^[A-Za-z0-9_-]{43}$/;

export const newSessionId = (): string => randomBytes(SESSION_ID_BYTES).toString("base64url");
export const newCsrfToken = (): string => randomBytes(SESSION_ID_BYTES).toString("base64url");

export const isWellFormedSessionId = (value: string): boolean => SESSION_ID_TEXT.test(value);

/** What reaches the database in place of the id. */
export const sessionDigest = (rawId: string): Buffer => sha256(rawId);

const ATTRIBUTES = { httpOnly: true, secure: true, sameSite: "lax", path: "/" } as const;

export function setSessionCookie(
  reply: FastifyReply,
  rawId: string,
  settings: SessionSettings,
): void {
  void reply.setCookie(settings.cookieName, rawId, {
    ...ATTRIBUTES,
    maxAge: settings.absoluteSeconds,
  });
}

export function clearSessionCookie(reply: FastifyReply, settings: SessionSettings): void {
  void reply.clearCookie(settings.cookieName, ATTRIBUTES);
}

/**
 * Creates a session in the caller's transaction and returns what only the caller may hold: the raw id for the cookie and the CSRF token.
 * Only its digest ever reaches the database.
 */
export async function createSessionIn(
  scope: Pick<UnscopedScope, "sessions">,
  userId: string,
  settings: SessionSettings,
): Promise<{ rawId: string; csrfToken: string }> {
  const rawId = newSessionId();
  const csrfToken = newCsrfToken();
  await scope.sessions.create({
    idHash: sessionDigest(rawId),
    userId,
    csrfToken,
    idleSeconds: settings.idleSeconds,
    absoluteSeconds: settings.absoluteSeconds,
  });
  return { rawId, csrfToken };
}

/** The same in a transaction of its own. */
export function issueSession(
  database: Database,
  userId: string,
  settings: SessionSettings,
): Promise<{ rawId: string; csrfToken: string }> {
  return withUnscoped(database, (scope) => createSessionIn(scope, userId, settings));
}
