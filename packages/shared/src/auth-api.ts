import { z } from "zod";
import { authMeDemoSchema } from "./demo.js";

// The wire contract of the auth API (auth stop 3b; ADR 0013 "The flows"). Pure Zod and constants: the API validates against these and
// the web client will read the same types.

/** The header that carries the CSRF token on every state-changing request of a session (ADR 0013 D3). */
export const CSRF_HEADER = "x-csrf-token";

/** The one error code of every CSRF failure, whichever check refused the request (ADR 0013 D3). */
export const CSRF_REJECTED_CODE = "csrf_rejected";

/** `GET /auth/me` takes nothing. */
export const authMeQuerySchema = z.object({}).strict();

/** What `GET /auth/me` answers (ADR 0013: `200 {user, csrfToken}`). The CSRF token is 32 random bytes as 43 base64url characters. */
export const authMeResponseSchema = z
  .object({
    user: z
      .object({
        id: z.uuid(),
        name: z.string(),
        email: z.string(),
        emailVerifiedAt: z.iso.datetime().nullable(),
      })
      .strict(),
    csrfToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    // The caller's demo, or null for a real account (going-public stop 6.2): the web shows the demo bar and the time left from it.
    demo: authMeDemoSchema,
  })
  .strict();

export type AuthMeResponse = z.infer<typeof authMeResponseSchema>;

/** Control characters are refused in a name or an address: a NUL cannot be stored in PostgreSQL text, and a line break is how a header is forged. */
const NO_CONTROL_CHARACTERS = /^\P{Cc}*$/u;

/** The longest address the mailer accepts (RFC 5321). */
const EMAIL_MAX_LENGTH = 254;
export const USER_NAME_MAX_LENGTH = 100;

/** `POST /auth/sign-up`: a name and an email and NOTHING else. A password here is refused, because it is set at the link (ADR 0013 D1). */
export const signUpBodySchema = z
  .object({
    name: z.string().trim().min(1).max(USER_NAME_MAX_LENGTH).regex(NO_CONTROL_CHARACTERS),
    email: z.string().trim().min(1).max(EMAIL_MAX_LENGTH).regex(NO_CONTROL_CHARACTERS),
  })
  .strict();

/** The one answer of sign-up, for every account (ADR 0013). */
export const signUpResponseSchema = z.object({ status: z.literal("check_email") }).strict();

/**
 * `GET /auth/options` (going-public stop 2; ADR 0016 D4, the owner's choice Q2 = A): whether public sign-up is open on this server. The web
 * shows the sign-up link and page only when this answer says `true`; a failed call or any other answer shows neither (fail closed).
 */
// `demo` (going-public stop 6.2): whether the demo route is registered (DEMO_ENABLED), so the start screen offers it.
export const authOptionsResponseSchema = z
  .object({ signUp: z.boolean(), demo: z.boolean() })
  .strict();

/**
 * `POST /auth/verify`. The token is `unknown` on purpose: a missing or malformed token gets the same answer as an unknown one, so it is not
 * a shape error. The password must be a string, and the policy decides the rest.
 */
export const verifyBodySchema = z
  .object({ token: z.unknown().optional(), password: z.string() })
  .strict();

export const verifyResponseSchema = z.object({ status: z.literal("verified") }).strict();

/** `POST /auth/login`. Any address within the size limit is looked up: an address that could not exist is an unknown account, not a shape error. */
export const loginBodySchema = z
  .object({
    email: z.string().min(1).max(EMAIL_MAX_LENGTH).regex(NO_CONTROL_CHARACTERS),
    password: z.string(),
  })
  .strict();

/** `POST /auth/forgot-password` and `POST /auth/resend-verification`: an address and nothing else. Any address within the size limit is
 * looked up, as at login: one that could not exist is an unknown account and gets the same 202, not a shape error. */
export const emailOnlyBodySchema = z
  .object({ email: z.string().min(1).max(EMAIL_MAX_LENGTH).regex(NO_CONTROL_CHARACTERS) })
  .strict();

/** The one answer of forgot-password and resend-verification, for every case (ADR 0013): the same body as sign-up's. */
export const checkEmailResponseSchema = signUpResponseSchema;

/** `POST /auth/reset-password`: the same shape as verify, and for the same reason the token is `unknown`. */
export const resetPasswordBodySchema = verifyBodySchema;

export const resetPasswordResponseSchema = z
  .object({ status: z.literal("password_reset") })
  .strict();

/**
 * `POST /auth/change-password`. The flow table writes `{current, new}`; the fields are named `currentPassword` and `newPassword` so that the
 * logger's key-based redaction (`password` is one of its words) covers both if a body is ever logged.
 */
export const changePasswordBodySchema = z
  .object({ currentPassword: z.string(), newPassword: z.string() })
  .strict();

/** What a successful change answers: the NEW CSRF token, rotated with the session id (ADR 0013 D3 rule 5). */
export const changePasswordResponseSchema = z
  .object({ csrfToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/) })
  .strict();

/** A wrong current password at change-password (note N226). The account is the session's, so there is nothing to enumerate. */
export const INVALID_CURRENT_PASSWORD_CODE = "invalid_current_password";

/** Every invalid token: unknown, expired, reused, of another purpose, malformed, or a credential already exists (ADR 0013). */
export const INVALID_TOKEN_CODE = "invalid_or_expired_token";

/** Every failed login: an unknown address, an unverified account and a wrong password (ADR 0013). */
export const INVALID_CREDENTIALS_CODE = "invalid_credentials";

/** Refusals of a new password that do not depend on the account, and the generic one for the rule that does (note N221). */
export const PASSWORD_REJECTED_CODES = [
  "password_too_short",
  "password_too_long",
  "password_too_common",
  "password_invalid_characters",
  "password_rejected",
] as const;
export type PasswordRejectedCode = (typeof PASSWORD_REJECTED_CODES)[number];
