import {
  ALREADY_MEMBER_CODE,
  INVALID_INVITATION_CODE,
  INVITATION_FOR_ANOTHER_ACCOUNT_CODE,
  INVITATION_PENDING_CODE,
  LAST_OWNER_CODE,
  LOG_IN_TO_ACCEPT_CODE,
  PROJECT_NAME_TAKEN_CODE,
  INVALID_CREDENTIALS_CODE,
  INVALID_CURRENT_PASSWORD_CODE,
  INVALID_TOKEN_CODE,
  PASSWORD_MAX_CODE_POINTS,
  PASSWORD_MIN_CODE_POINTS,
  PASSWORD_REJECTED_CODES,
  type PasswordRejectedCode,
} from "@saas/shared";

// The ONE place the API's error shape is read (auth stop 7a). The API answers every failure as
// `{ "error": { "code", "message" }, "requestId" }` (ADR 0013, the amendment of stop 4), and the client turns it into one of the kinds below.
// The screens never read a status or a code themselves; they ask `messageFor(error)` for the sentence to show.
//
// Every message is a FIXED sentence written here. The API's own `message` is never shown (it is English for developers), and no value
// from a request (an address, a password, a token) is ever put in a message, so an error that reaches a log or a screen holds none.

export type ApiErrorKind =
  /** 401 on a route that needs a session: logged out. `GET /auth/me` turns it into "no user". */
  | "unauthorized"
  /** 401 at login: an unknown address, an unverified account and a wrong password, one answer (ADR 0013). */
  | "invalid_credentials"
  /** 400 at verify and reset: unknown, expired, reused or of another purpose, one answer (ADR 0013). */
  | "invalid_token"
  /** 400 with one of the password codes (note N221). */
  | "password"
  /**
   * 400 invalid_current_password at change-password (stop 5b, note N226): the current password was wrong, OR a reset or another change
   * replaced the password between the API's check and its write (note N227). The session is NOT ended: the cookie is left alone.
   */
  | "invalid_current_password"
  /** 400 with any other code: the body's shape. */
  | "bad_request"
  /** 403 csrf_rejected, or another 403 (a role without the permission, ADR 0004). */
  | "forbidden"
  /**
   * 404 (orgs-and-invites stop 6a). Under /organizations/:organizationId it is the ONE answer for an unknown organization, a non-member and a
   * missing item (ADR 0011), so the client cannot tell them apart and does not try: the query layer asks GET …/membership once to learn
   * whether the membership is gone (src/queries/query-client.ts, the owner's decision N373).
   */
  | "not_found"
  // Orgs-and-invites stop 6b: the fixed codes of the organization and invitation routes (packages/shared, organizations-api.ts).
  /** 409 last_owner: the change would leave the organization with no owner (ADR 0002 rule 9). */
  | "last_owner"
  /** 409 already_member: the address is a member (invite), or the person already is one (accept). */
  | "already_member"
  /** 409 invitation_pending: a live invitation to this address exists. */
  | "invitation_pending"
  /** 409 log_in_to_accept: register from a link whose address has a verified account. */
  | "log_in_to_accept"
  /** 409 project_name_taken (projects stop 4): another project of this organization has exactly this name (case included, ADR 0015). */
  | "project_name_taken"
  /** 400 invalid_or_expired_invitation: every bad, expired, revoked, used or malformed invitation link, one answer. */
  | "invalid_invitation"
  /** 403 invitation_for_another_account: accept with a session whose address is not the invited one; it never names that address. */
  | "invitation_for_another_account"
  /** 429 rate_limited, with Retry-After. */
  | "rate_limited"
  /** 503, with Retry-After: the limiter's database or a full password gate. */
  | "unavailable"
  /** fetch itself failed: no answer at all. */
  | "network"
  /** Anything else: a 5xx, an answer that is not JSON, or a body that does not match its schema. */
  | "unexpected";

export interface ApiErrorDetails {
  kind: ApiErrorKind;
  status?: number;
  /** The password rule that refused the password, when kind is "password". */
  passwordCode?: PasswordRejectedCode;
  /** Whole seconds from Retry-After, when the API sent a usable one. */
  retryAfterSeconds?: number;
}

export class ApiError extends Error {
  override name = "ApiError";
  readonly kind: ApiErrorKind;
  readonly status: number | undefined;
  readonly passwordCode: PasswordRejectedCode | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(details: ApiErrorDetails) {
    // The message is the kind and the status only: never a body, a URL or a value.
    super(details.status === undefined ? details.kind : `${details.kind} (${details.status})`);
    this.kind = details.kind;
    this.status = details.status;
    this.passwordCode = details.passwordCode;
    this.retryAfterSeconds = details.retryAfterSeconds;
  }
}

const isPasswordCode = (code: unknown): code is PasswordRejectedCode =>
  typeof code === "string" && (PASSWORD_REJECTED_CODES as readonly string[]).includes(code);

/** Retry-After as whole seconds. The API sends delta-seconds; an HTTP date or anything else is ignored. */
export function retryAfterSeconds(header: string | null): number | undefined {
  if (header === null || !/^\d{1,6}$/.test(header.trim())) return undefined;
  return Number(header.trim());
}

/** Reads a failed response. The body is read only for its `error.code`; nothing else of it is kept. */
export async function apiErrorFrom(response: Response): Promise<ApiError> {
  const status = response.status;
  let code: unknown;
  try {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && "error" in body) {
      const error = (body as { error: unknown }).error;
      if (typeof error === "object" && error !== null && "code" in error) {
        code = (error as { code: unknown }).code;
      }
    }
  } catch {
    code = undefined;
  }
  const retry = retryAfterSeconds(response.headers.get("retry-after"));
  const withRetry = retry === undefined ? {} : { retryAfterSeconds: retry };

  if (status === 401) {
    return new ApiError({
      kind: code === INVALID_CREDENTIALS_CODE ? "invalid_credentials" : "unauthorized",
      status,
    });
  }
  if (status === 409) {
    if (code === LAST_OWNER_CODE) return new ApiError({ kind: "last_owner", status });
    if (code === ALREADY_MEMBER_CODE) return new ApiError({ kind: "already_member", status });
    if (code === INVITATION_PENDING_CODE)
      return new ApiError({ kind: "invitation_pending", status });
    if (code === LOG_IN_TO_ACCEPT_CODE) return new ApiError({ kind: "log_in_to_accept", status });
    if (code === PROJECT_NAME_TAKEN_CODE)
      return new ApiError({ kind: "project_name_taken", status });
    return new ApiError({ kind: "unexpected", status });
  }
  if (status === 400) {
    if (code === INVALID_INVITATION_CODE)
      return new ApiError({ kind: "invalid_invitation", status });
    if (code === INVALID_TOKEN_CODE) return new ApiError({ kind: "invalid_token", status });
    if (code === INVALID_CURRENT_PASSWORD_CODE)
      return new ApiError({ kind: "invalid_current_password", status });
    if (isPasswordCode(code)) return new ApiError({ kind: "password", status, passwordCode: code });
    return new ApiError({ kind: "bad_request", status });
  }
  if (status === 403) {
    return new ApiError({
      kind:
        code === INVITATION_FOR_ANOTHER_ACCOUNT_CODE
          ? "invitation_for_another_account"
          : "forbidden",
      status,
    });
  }
  if (status === 404) return new ApiError({ kind: "not_found", status });
  if (status === 429) return new ApiError({ kind: "rate_limited", status, ...withRetry });
  if (status === 503) return new ApiError({ kind: "unavailable", status, ...withRetry });
  return new ApiError({ kind: "unexpected", status });
}

/** The fixed sentence for each password code. The numbers come from packages/shared, the one definition the server enforces too. */
export const PASSWORD_MESSAGES: Readonly<Record<PasswordRejectedCode, string>> = {
  password_too_short: `Use at least ${PASSWORD_MIN_CODE_POINTS} characters.`,
  password_too_long: `Use at most ${PASSWORD_MAX_CODE_POINTS} characters.`,
  password_too_common: "This password is too common. Choose a less common one.",
  password_invalid_characters:
    "This password contains a character that cannot be used. Remove it and try again.",
  password_rejected:
    "This password cannot be used for this account. Do not use your email address.",
};

/** A project name another project of this organization holds. Names are compared exactly, so the sentence says so (ADR 0015's limit). */
export const PROJECT_NAME_TAKEN_MESSAGE =
  "Another project in this organization already has this name. Names are compared exactly, capital letters included.";

/** Every bad, expired, revoked, used or malformed invitation link (ADR 0014: one 400 for all). Nothing else is said. */
export const INVALID_INVITATION_MESSAGE = "This invitation link is not valid or has expired.";

/** Every invalid, expired, reused or wrong-purpose link (ADR 0013: one 400 for all of them). A page adds where to get a new one. */
export const INVALID_LINK_MESSAGE = "This link is not valid or has expired.";

/** "in 1 minute", "in 45 seconds", or "later" when the API gave no usable number. */
function waitPhrase(seconds: number | undefined): string {
  if (seconds === undefined) return "later";
  if (seconds < 60) return `in ${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  const minutes = Math.ceil(seconds / 60);
  return `in ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

/**
 * The sentence a screen shows for an error. Anything that is not an `ApiError` is a bug in our code and gets the generic sentence, never
 * its own message (which could hold anything).
 */
export function messageFor(error: unknown): string {
  if (!(error instanceof ApiError)) return "Something went wrong. Try again.";
  switch (error.kind) {
    case "invalid_credentials":
      return "The email or password is not correct. If you have just signed up, open the link in your email first.";
    case "invalid_token":
      // The next step depends on the page (verify: sign up again; reset: ask for a new reset email), so the page adds it.
      return INVALID_LINK_MESSAGE;
    case "password":
      return PASSWORD_MESSAGES[error.passwordCode ?? "password_rejected"];
    case "invalid_current_password":
      // True in both cases the API gives this code for: a typo, and a password that a reset or another change has just replaced.
      return "This is not your current password. Check it and try again.";
    case "bad_request":
      return "Check what you entered and try again.";
    case "forbidden":
      return "The request was refused. Reload the page and try again.";
    case "last_owner":
      return "The organization must keep at least one owner. Make another member an owner first.";
    case "already_member":
      return "This person is already a member of the organization.";
    case "invitation_pending":
      return "An invitation to this address is already waiting. Revoke it first to send a new one.";
    case "log_in_to_accept":
      return "An account already uses this address. Log in, then open the invitation link again.";
    case "project_name_taken":
      return PROJECT_NAME_TAKEN_MESSAGE;
    case "invalid_invitation":
      return INVALID_INVITATION_MESSAGE;
    case "invitation_for_another_account":
      return "This invitation is for another account. Log out, then open the link again and log in with the invited account.";
    case "not_found":
      return "This is not available. It may have been removed, or you may no longer have access to it.";
    case "unauthorized":
      return "You are signed out. Log in again.";
    case "rate_limited":
      return `Too many attempts. Try again ${waitPhrase(error.retryAfterSeconds)}.`;
    case "unavailable":
      return `The service is busy right now. Try again ${waitPhrase(error.retryAfterSeconds)}.`;
    case "network":
      return "The server cannot be reached. Check your connection and try again.";
    case "unexpected":
      return "Something went wrong on our side. Try again.";
  }
}
