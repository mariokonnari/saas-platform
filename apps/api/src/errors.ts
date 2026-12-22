import {
  CSRF_REJECTED_CODE,
  DEMO_ACCOUNT_CODE,
  DEMO_FULL_CODE,
  INVALID_CREDENTIALS_CODE,
  INVALID_CURRENT_PASSWORD_CODE,
  INVALID_TOKEN_CODE,
  type PasswordRejectedCode,
} from "@saas/shared";
import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";

export interface ErrorBody {
  error: { code: string; message: string };
  /** Ties the response to the server log line that holds the full error. */
  requestId: string;
}

// What a client is told. These are static strings: an error's own message is never sent, because it
// can name a file, a table or a value.
const CLIENT_ERRORS: Readonly<Record<number, { code: string; message: string }>> = {
  400: { code: "bad_request", message: "Bad request" },
  401: { code: "unauthorized", message: "Authentication required" },
  403: { code: "forbidden", message: "Forbidden" },
  404: { code: "not_found", message: "Not found" },
  405: { code: "method_not_allowed", message: "Method not allowed" },
  408: { code: "request_timeout", message: "Request timeout" },
  413: { code: "payload_too_large", message: "Payload too large" },
  415: { code: "unsupported_media_type", message: "Unsupported media type" },
  429: { code: "too_many_requests", message: "Too many requests" },
};
const OTHER_CLIENT_ERROR = { code: "request_error", message: "The request could not be processed" };
const INTERNAL_ERROR = { code: "internal_error", message: "Internal server error" };

export function errorBody(status: number, requestId: string): ErrorBody {
  const entry = status >= 500 ? INTERNAL_ERROR : (CLIENT_ERRORS[status] ?? OTHER_CLIENT_ERROR);
  return { error: { ...entry }, requestId };
}

/** The one body of every CSRF failure: it does not say which check refused the request (ADR 0013 D3). */
export function csrfRejectedBody(requestId: string): ErrorBody {
  return { error: { code: CSRF_REJECTED_CODE, message: "Request rejected" }, requestId };
}

/** The 429 of the limiter: a fixed message, and the same for every account. */
export function rateLimitedBody(requestId: string): ErrorBody {
  return { error: { code: "rate_limited", message: "Too many requests" }, requestId };
}

/**
 * The "demo is full" 429 (going-public stop 6.2): the global cap for today, with the time it reopens (the next UTC day), or the storage
 * fuse, with null (no time can be promised). The same code for both, so the start screen has one "full" screen (6.4).
 */
export function demoFullBody(
  requestId: string,
  reopensAt: Date | null,
): ErrorBody & { reopensAt: string | null } {
  return {
    error: { code: DEMO_FULL_CODE, message: "The demo is full" },
    reopensAt: reopensAt?.toISOString() ?? null,
    requestId,
  };
}

/** What only a demo account is refused (change password: it has none; create an organization): a clear answer, not "wrong password". */
export function demoAccountBody(requestId: string): ErrorBody {
  return {
    error: { code: DEMO_ACCOUNT_CODE, message: "A demo account cannot do this" },
    requestId,
  };
}

/** Every failed login (ADR 0013): the same for every account, so it says nothing about which of them failed. */
export function invalidCredentialsBody(requestId: string): ErrorBody {
  return { error: { code: INVALID_CREDENTIALS_CODE, message: "Invalid credentials" }, requestId };
}

/** Every invalid token (ADR 0013): it does not say whether the token was unknown, expired, reused or of another purpose. */
export function invalidTokenBody(requestId: string): ErrorBody {
  return { error: { code: INVALID_TOKEN_CODE, message: "Invalid or expired token" }, requestId };
}

/**
 * A wrong current password at change-password, and a current password that is no longer current because a reset or another change replaced
 * it in between (note N226). One body for both. The account is the session's own, so there is nothing to enumerate; the cookie is left alone,
 * because a 401 would tell the client its session is over.
 */
export function invalidCurrentPasswordBody(requestId: string): ErrorBody {
  return {
    error: { code: INVALID_CURRENT_PASSWORD_CODE, message: "The current password is not correct" },
    requestId,
  };
}

/** A new password the policy refused. The code is the rule, and the message is one fixed sentence, so the password is never echoed. */
export function passwordRejectedBody(code: PasswordRejectedCode, requestId: string): ErrorBody {
  return { error: { code, message: "The password does not meet the requirements" }, requestId };
}

/** The 503 when a dependency cannot answer: the limiter's database, or a full password-hashing gate. */
export function temporarilyUnavailableBody(requestId: string): ErrorBody {
  return {
    error: { code: "temporarily_unavailable", message: "Temporarily unavailable" },
    requestId,
  };
}

function clientStatus(error: FastifyError): number | undefined {
  const status = error.statusCode;
  return status !== undefined && Number.isInteger(status) && status >= 400 && status < 500
    ? status
    : undefined;
}

/**
 * The one error handler for the whole app. A 4xx that Fastify or a handler raised keeps its status;
 * anything else is a 500. Either way the body is generic, and the full error, with its stack, goes
 * to the server log (which redacts it, see logger.ts).
 */
export function errorHandler(
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply,
): FastifyReply {
  const status = clientStatus(error);
  if (status === undefined) request.log.error({ err: error }, "request failed");
  else request.log.warn({ err: error }, "request rejected");
  const code = status ?? 500;
  return reply.code(code).send(errorBody(code, request.id));
}

/** Unknown routes get the same generic body as every other error. */
export function notFoundHandler(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return reply.code(404).send(errorBody(404, request.id));
}
