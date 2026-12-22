import { z } from "zod";
import { DEMO_GLOBAL_PER_DAY } from "./demo.js";

// The session and cookie settings of the API (auth stop 3a, item 8; ADR 0013 "Further rules" and D4 "Client IP"). Pure Zod fragments
// and constants, like env.ts: nothing here reads `process.env`; the API composes them in its own env.ts.
//
// The ADR (and ADR 0003) fix the VALUES: 7 days idle, 30 days absolute, a 5-minute touch interval, the cookie `__Host-sid`. They
// are the defaults below. They can be set in the environment so a deployment (or the real-browser stop) can change one without a
// release, and PRODUCTION REFUSES to be more generous than the ADR: a longer lifetime in production is an ADR change, not a
// variable. Every message names a variable and a rule and never a value (the value could be a cookie name chosen by a deployer,
// and the habit is the same as for a URL with a password).

/**
 * The password length bounds, in code points after NFKC (ADR 0013; the policy is length, not composition). The ONE definition:
 * packages/core enforces them and the web form will show them. The hashing parameters and the size cap stay in packages/core, so a
 * browser bundle cannot import the Argon2 cost from here.
 */
export const PASSWORD_MIN_CODE_POINTS = 12;
export const PASSWORD_MAX_CODE_POINTS = 128;

export const SESSION_COOKIE_NAME_DEFAULT = "__Host-sid";
export const SESSION_IDLE_SECONDS_DEFAULT = 7 * 24 * 60 * 60;
export const SESSION_ABSOLUTE_SECONDS_DEFAULT = 30 * 24 * 60 * 60;
export const SESSION_TOUCH_SECONDS_DEFAULT = 5 * 60;

/** The limits of any environment: a lifetime of seconds or years is a typo. */
export const SESSION_MIN_SECONDS = 60;
export const SESSION_MAX_SECONDS = 365 * 24 * 60 * 60;

/** What production may not exceed or go below (see the file comment). */
export const SESSION_PRODUCTION = {
  maxIdleSeconds: SESSION_IDLE_SECONDS_DEFAULT,
  maxAbsoluteSeconds: SESSION_ABSOLUTE_SECONDS_DEFAULT,
  /** A touch on every request would write to the database on every request. */
  minTouchSeconds: 60,
  cookiePrefix: "__Host-",
} as const;

/** The most proxies a deployment can name. More than a handful is a mistake that would let a client choose its own address. */
export const TRUSTED_PROXY_HOPS_MAX = 10;

/** A cookie name is an RFC 6265 token: no space, no `=`, no `;`, no control character. */
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;

export const sessionCookieNameSchema = z
  .string()
  .regex(
    COOKIE_NAME,
    "must be 1 to 64 cookie-name characters (letters, digits and !#$%&'*+-.^_`|~)",
  );

/** Whole seconds written as plain digits: no sign, no exponent, no space, no leading zero ("1e3", "0x10" and " 5" are refused). */
const secondsText = z
  .string()
  .regex(/^[1-9]\d{0,9}$/, "must be a whole number of seconds written as plain digits")
  .transform(Number)
  .pipe(
    z
      .number()
      .int()
      .min(SESSION_MIN_SECONDS, `must be at least ${SESSION_MIN_SECONDS} seconds`)
      .max(SESSION_MAX_SECONDS, `must be at most ${SESSION_MAX_SECONDS} seconds`),
  );

export const sessionIdleSecondsSchema = secondsText;
export const sessionAbsoluteSecondsSchema = secondsText;
/** The touch interval may be shorter than a minute in a test environment, so its floor is 1, not the lifetime floor. */
export const sessionTouchSecondsSchema = z
  .string()
  .regex(/^[1-9]\d{0,9}$/, "must be a whole number of seconds written as plain digits")
  .transform(Number)
  .pipe(
    z
      .number()
      .int()
      .min(1)
      .max(SESSION_MAX_SECONDS, `must be at most ${SESSION_MAX_SECONDS} seconds`),
  );

/** How many reverse proxies stand between the client and the API: an integer, or absent (then no proxy header is trusted). */
export const trustedProxyHopsSchema = z
  .string()
  .regex(/^(?:0|[1-9]\d?)$/, "must be a whole number written as plain digits")
  .transform(Number)
  .pipe(z.number().int().max(TRUSTED_PROXY_HOPS_MAX, `must be at most ${TRUSTED_PROXY_HOPS_MAX}`));

export interface SessionSettings {
  cookieName: string;
  idleSeconds: number;
  absoluteSeconds: number;
  touchSeconds: number;
}

export interface SettingProblem {
  /** The environment variable the sentence is about. */
  variable:
    | "SESSION_COOKIE_NAME"
    | "SESSION_IDLE_SECONDS"
    | "SESSION_ABSOLUTE_SECONDS"
    | "SESSION_TOUCH_SECONDS";
  message: string;
}

/**
 * The rules that need two settings at once, and the production refinements. Fixed sentences: no value is ever put in one.
 * The idle lifetime is clamped to the absolute one by the database, but a configuration that asks for idle > absolute is a
 * mistake worth failing on.
 */
export function sessionSettingsProblems(
  settings: SessionSettings,
  production: boolean,
): SettingProblem[] {
  const problems: SettingProblem[] = [];
  if (settings.idleSeconds > settings.absoluteSeconds) {
    problems.push({
      variable: "SESSION_IDLE_SECONDS",
      message: "must not be longer than SESSION_ABSOLUTE_SECONDS",
    });
  }
  if (settings.touchSeconds > settings.idleSeconds) {
    problems.push({
      variable: "SESSION_TOUCH_SECONDS",
      message: "must not be longer than SESSION_IDLE_SECONDS",
    });
  }
  if (production) {
    if (!settings.cookieName.startsWith(SESSION_PRODUCTION.cookiePrefix)) {
      problems.push({
        variable: "SESSION_COOKIE_NAME",
        message: `must start with ${SESSION_PRODUCTION.cookiePrefix} in production (the browser then refuses it without Secure, Path=/ and a missing Domain)`,
      });
    }
    if (settings.idleSeconds > SESSION_PRODUCTION.maxIdleSeconds) {
      problems.push({
        variable: "SESSION_IDLE_SECONDS",
        message: `must be at most ${SESSION_PRODUCTION.maxIdleSeconds} seconds in production (ADR 0013)`,
      });
    }
    if (settings.absoluteSeconds > SESSION_PRODUCTION.maxAbsoluteSeconds) {
      problems.push({
        variable: "SESSION_ABSOLUTE_SECONDS",
        message: `must be at most ${SESSION_PRODUCTION.maxAbsoluteSeconds} seconds in production (ADR 0013)`,
      });
    }
    if (settings.touchSeconds < SESSION_PRODUCTION.minTouchSeconds) {
      problems.push({
        variable: "SESSION_TOUCH_SECONDS",
        message: `must be at least ${SESSION_PRODUCTION.minTouchSeconds} seconds in production (a shorter interval writes to the database on almost every request)`,
      });
    }
  }
  return problems;
}

// Rate limits (auth stop 4; ADR 0013 D4). The ONE place their numbers live. `key` says what a bucket counts: the client's address, the
// submitted account (the email in the body), the signed-in user (the session's user id, for a route whose body names no email), or the
// organization of an organization route (orgs-and-invites stop 5). Sign-up has an account bucket although D4 lists it per address only: it sends an email even for an existing account, so
// without one, many addresses could flood one inbox (note N220).
const MINUTES_15 = 15 * 60;
const HOUR = 60 * 60;
const DAY = 24 * HOUR;
export const RATE_LIMIT_BUCKETS = {
  "login-address": { key: "address", max: 30, windowSeconds: MINUTES_15 },
  "login-account": { key: "account", max: 10, windowSeconds: MINUTES_15 },
  "sign-up-address": { key: "address", max: 10, windowSeconds: HOUR },
  "sign-up-account": { key: "account", max: 3, windowSeconds: HOUR },
  // Not in D4. The body has no email, so it counts per address only, and each attempt costs one password hash, like a login (note N221).
  "verify-address": { key: "address", max: 30, windowSeconds: MINUTES_15 },
  "forgot-address": { key: "address", max: 10, windowSeconds: HOUR },
  "forgot-account": { key: "account", max: 3, windowSeconds: HOUR },
  "resend-address": { key: "address", max: 10, windowSeconds: HOUR },
  "resend-account": { key: "account", max: 3, windowSeconds: HOUR },
  // Not in D4, like verify: each attempt costs one password hash (the owner's decision, note N226).
  "reset-address": { key: "address", max: 30, windowSeconds: MINUTES_15 },
  // Not in D4 (the owner's decision, note N226). Counted per USER, so a stolen session cannot guess the current password faster than 5 an
  // hour: far below the 40 an hour of login per account, so it is never a better oracle than the login form. Every attempt counts.
  "change-password-account": { key: "user", max: 5, windowSeconds: HOUR },
  // Orgs and invites (ADR 0014 "Rate limits", orgs-and-invites stop 5). An invitation sends an email to an address the caller chooses, so
  // it is bounded per organization (the `organization` key: the path's organization, after the membership hook proved it) and per actor.
  "invitation-create-organization": { key: "organization", max: 50, windowSeconds: DAY },
  "invitation-create-actor": { key: "user", max: 20, windowSeconds: HOUR },
  "organization-create-user": { key: "user", max: 10, windowSeconds: DAY },
  // ONE bucket for preview, accept and register (the ADR's one row): each answers whether a token is live, so together they are bounded
  // per client address; register also costs a password hash.
  "invitation-link-address": { key: "address", max: 30, windowSeconds: MINUTES_15 },
  // Projects (ADR 0015 D3 = A, projects step stop 3): ONE bucket for create, rename and delete, per user. Every write records an audit
  // event, and nothing else bounds how fast one member can fill the log; the number is a guess with no traffic data (the ADR's stated con).
  "project-write-user": { key: "user", max: 120, windowSeconds: HOUR },
  // The demo (going-public stop 6.2; ADR 0016's amendments of 2026-12-22; N449 Q3, N450). POST /demo: 3 an hour and 10 a day per client
  // address (the address of stop 5b). The global cap is NOT declared by any route: POST /demo counts it in its handler, only after these
  // two passed and the storage fuse said not full, so one address cannot use up the day's places (the owner's choice, N451); the route
  // policy refuses a route that declares a `global` bucket.
  "demo-start-address": { key: "address", max: 3, windowSeconds: HOUR },
  "demo-start-address-day": { key: "address", max: 10, windowSeconds: DAY },
  "demo-start-global": { key: "global", max: DEMO_GLOBAL_PER_DAY, windowSeconds: DAY },
  // Every audited write of a demo, keyed by the caller's demo organization (the `demo` key, the owner's choice, N451): 50 a UTC day, and at
  // most 10 invitations (N450). It counts REQUESTS, as 6.1's measurement assumed (the heavier). A real account has no demo, so these count
  // nothing for it.
  "demo-write": { key: "demo", max: 50, windowSeconds: DAY },
  "demo-invitation": { key: "demo", max: 10, windowSeconds: DAY },
} as const;

export type RateLimitBucket = keyof typeof RATE_LIMIT_BUCKETS;

/** How long a counter must be kept: the longest window, derived, so the cleanup of stop 6 cannot delete a live one. */
export const RATE_LIMIT_RETENTION_SECONDS = Math.max(
  ...Object.values(RATE_LIMIT_BUCKETS).map((bucket) => bucket.windowSeconds),
);

/**
 * The cleanup of stop 6 deletes a window this long after it STARTED: the longest window plus a margin, derived, never a second number.
 * The margin is not needed for correctness (a window and the cleanup both read the database's clock, and a window is aligned to its own
 * length, so a window that started more than its length ago has ended); it is the instruction's belt, and costs five minutes of rows.
 */
export const RATE_LIMIT_CLEANUP_MARGIN_SECONDS = 5 * 60;
export const RATE_LIMIT_CLEANUP_AFTER_SECONDS =
  RATE_LIMIT_RETENTION_SECONDS + RATE_LIMIT_CLEANUP_MARGIN_SECONDS;

/**
 * How many rows one cleanup statement deletes, at most (stop 6, note N229). Each batch is its own short transaction on one table, so a
 * backlog never holds many locks or one long transaction; the measurement behind the number is in N229.
 */
export const AUTH_CLEANUP_BATCH_SIZE = 1000;

/** What `Retry-After` says when the limiter itself cannot answer. */
export const RATE_LIMIT_FAILURE_RETRY_SECONDS = 30;

/** What `Retry-After` says when every password-hashing slot is busy (a full gate, ADR 0013 stop 2). */
export const PASSWORD_BUSY_RETRY_SECONDS = 5;

/** How long a verification link stays valid (ADR 0013 D1 rule 4). */
export const EMAIL_VERIFICATION_TTL_SECONDS = 24 * 60 * 60;

/** How long a password-reset link stays valid (ADR 0013 D1 rule 4). */
export const PASSWORD_RESET_TTL_SECONDS = 60 * 60;

/** The value in .env.example. Production refuses it. */
export const RATE_LIMIT_KEY_SECRET_DEV_VALUE = "dev-only-not-a-secret-rate-limit-key-0123456789";

/** At least 32 random bytes, as base64url (43 characters or more). Generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))" */
export const rateLimitKeySecretSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_-]{43,}$/,
    "must be at least 32 random bytes as base64url (43 characters or more)",
  );
