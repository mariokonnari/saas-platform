// The errors of the password module. Every message is FIXED text: none ever holds a password, a hash or any part of one (stop 2;
// rule of ADR 0013 and note N29: redaction is by key name, so a secret inside a message cannot be scrubbed afterwards). A caller
// that logs an error logs its class and `code` (`describeError` of this package does exactly that).

/** The gate is full or the wait ran out: the API turns this into 503 with Retry-After. It is not the caller's mistake and not a wrong password. */
export class PasswordBusyError extends Error {
  override name = "PasswordBusyError";
  readonly code = "PASSWORD_BUSY";
  /** `queue_full`: too many were already waiting. `wait_timeout`: the wait bound passed. */
  readonly reason: "queue_full" | "wait_timeout";

  constructor(reason: "queue_full" | "wait_timeout") {
    super("password hashing is busy");
    this.reason = reason;
  }
}

export type PasswordPolicyReason =
  "invalid_type" | "too_short" | "too_long" | "invalid_characters" | "same_as_email" | "common";

/** `hashPassword` refuses a password that fails the policy. The reasons are CODES; the password is never in the error. */
export class PasswordPolicyError extends Error {
  override name = "PasswordPolicyError";
  readonly code = "PASSWORD_POLICY";
  readonly reasons: readonly PasswordPolicyReason[];

  constructor(reasons: readonly PasswordPolicyReason[]) {
    super("the password does not meet the policy");
    this.reasons = reasons;
  }
}

/** The platform's argon2 failed (an allocation, a thread). The cause is NOT attached: it could name parameters or sizes. */
export class PasswordHashError extends Error {
  override name = "PasswordHashError";
  readonly code = "PASSWORD_HASH_FAILED";

  constructor() {
    super("password hashing failed");
  }
}
