import {
  assertSendable,
  isPlainAddress,
  MailerError,
  safeCode,
  type MailMessage,
  type Mailer,
} from "./message.js";

// The HTTP transport (going-public stop 7, notes N440 and N441; ADR 0016's amendment of 2026-12-08). It speaks Resend's email API,
// the provider the owner chose, with Node's own `fetch` and no SDK: one request per message, so the library surface is the runtime's.
// Render's free web services block outbound SMTP ports (N430), so production uses this transport and nothing else (the owner's Q1 = A).
//
//   POST {baseUrl}/emails      Authorization: Bearer <key>, a JSON body; 200 with {"id": ...} when the message is accepted;
//   GET  {baseUrl}/domains     the key check at start: a key limited to sending is answered 401 `restricted_api_key` (shown against the
//                              real API on 2026-12-08, N440), a full-access key 200, a wrong key 400 `validation_error`, no key 401.
//
// What is never kept: the key (it is in a header and nowhere else), and the text of a response (Resend's messages can quote the
// recipient: "You can only send testing emails to your own email address (...)"). An error carries the response's `name`, which is a
// fixed token in Resend's errors table, through `safeCode`, and the HTTP status: everything that may be logged (note N162).

export interface HttpMailerOptions {
  /** The provider's API key. Sent as `Authorization: Bearer`, never logged, never part of an error. */
  apiKey: string;
  /** The API's origin, `https://api.resend.com` in production; a local fake in tests. No path, no query. */
  baseUrl: string;
  /** The sender: one plain address (`onboarding@resend.dev` until the project has its own domain, N440). */
  from: string;
  /** Milliseconds for the whole request. The default keeps one send well under the job's `expireInSeconds` (120). */
  timeoutMs?: number;
}

/** Resend refuses a request without one (its API introduction); it names the program, never a version or a host. */
export const HTTP_MAIL_USER_AGENT = "saas-platform-worker";

/** Resend keeps an idempotency key for 24 hours and refuses one longer than 256 characters. */
const MAX_IDEMPOTENCY_KEY_LENGTH = 256;

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * How an answer of the API becomes a `MailerError` (the errors table of Resend, read on 2026-12-08, N440):
 *   - 429 (`rate_limit_exceeded`, `daily_quota_exceeded`, `monthly_quota_exceeded`), 408, any 5xx, and 409
 *     `concurrent_idempotent_requests` (the same job is still being sent): transient, trying again may work;
 *   - any other 4xx: permanent. That covers a refused key (400 or 401 `validation_error`, 401 `missing_api_key`, 401
 *     `restricted_api_key`, 403 `suspended_api_key`), a recipient the test sender may not reach (403 `validation_error`), a body the API
 *     refuses (422), and 409 `invalid_idempotent_request` (the same key with another body): the same request fails the same way again;
 *   - anything else (a 1xx or 3xx that `fetch` did not follow): transient.
 * The code is the response's `name` when it is a safe token, otherwise `HTTP_<status>`; the status is the `responseCode`.
 */
export function classifyHttpMailResponse(status: number, name: unknown): MailerError {
  const fromName = safeCode(name);
  const code = fromName === "UNKNOWN" ? `HTTP_${status}` : fromName;
  const transient =
    status === 429 ||
    status === 408 ||
    (status >= 500 && status < 600) ||
    (status === 409 && fromName === "concurrent_idempotent_requests") ||
    status < 400 ||
    status >= 600;
  return new MailerError({
    kind: transient ? "transient" : "permanent",
    code,
    responseCode: status,
  });
}

/**
 * A request that got no answer: a refused or dropped connection, a name that does not resolve, a TLS failure, a redirect (refused by
 * `redirect: "error"`) or the time limit. Always transient; the code is the cause's (`ECONNREFUSED`, `ENOTFOUND`) or `ETIMEDOUT`, and
 * never the message, which can hold the URL.
 */
export function classifyHttpMailFailure(error: unknown): MailerError {
  const fields =
    typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {};
  if (fields["name"] === "TimeoutError" || fields["name"] === "AbortError") {
    return new MailerError({ kind: "transient", code: "ETIMEDOUT" });
  }
  const cause =
    typeof fields["cause"] === "object" && fields["cause"] !== null
      ? (fields["cause"] as Record<string, unknown>)
      : {};
  const code = safeCode(cause["code"]);
  return new MailerError({
    kind: "transient",
    code: code === "UNKNOWN" ? safeCode(fields["code"]) : code,
  });
}

/** The `name` of an error body, or undefined; the rest of the body is read and dropped. */
async function errorName(response: Response): Promise<unknown> {
  try {
    const body: unknown = await response.json();
    return typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)["name"]
      : undefined;
  } catch {
    return undefined;
  }
}

/** The origin given, checked: http or https, no credentials, no path, query or fragment. Throws a fixed `MailerError` otherwise. */
function checkedBaseUrl(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new MailerError({ kind: "permanent", code: "INVALID_BASE_URL" });
  }
  const plain =
    (url.protocol === "https:" || url.protocol === "http:") &&
    url.username === "" &&
    url.password === "" &&
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === "";
  if (!plain) throw new MailerError({ kind: "permanent", code: "INVALID_BASE_URL" });
  return url.origin;
}

interface Endpoint {
  origin: string;
  apiKey: string;
  timeoutMs: number;
}

function endpointFor(options: { apiKey: string; baseUrl: string; timeoutMs?: number }): Endpoint {
  if (options.apiKey === "") throw new MailerError({ kind: "permanent", code: "MISSING_API_KEY" });
  return {
    origin: checkedBaseUrl(options.baseUrl),
    apiKey: options.apiKey,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
}

/** One request; a failure with no answer is classified here, an answer is returned as it is. */
async function call(
  endpoint: Endpoint,
  method: "GET" | "POST",
  path: string,
  extra: { headers?: Record<string, string>; body?: string } = {},
): Promise<Response> {
  try {
    return await fetch(`${endpoint.origin}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${endpoint.apiKey}`,
        "User-Agent": HTTP_MAIL_USER_AGENT,
        Accept: "application/json",
        ...extra.headers,
      },
      ...(extra.body === undefined ? {} : { body: extra.body }),
      // A redirect would take the Authorization header somewhere this configuration did not name: refused, never followed.
      redirect: "error",
      signal: AbortSignal.timeout(endpoint.timeoutMs),
    });
  } catch (error) {
    throw classifyHttpMailFailure(error);
  }
}

export function createHttpMailer(options: HttpMailerOptions): Mailer {
  if (!isPlainAddress(options.from)) {
    throw new MailerError({ kind: "permanent", code: "INVALID_FROM" });
  }
  const endpoint = endpointFor(options);

  return {
    async send(message: MailMessage): Promise<void> {
      assertSendable(message);
      // The Message-ID comes from the job id (`messageIdFor`), so a retry of the same job carries the same key and the provider sends it
      // once: a send that succeeded but whose answer was lost is not repeated (24 hours, Resend's idempotency keys).
      if (message.messageId.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
        throw new MailerError({ kind: "permanent", code: "INVALID_MESSAGE" });
      }
      const response = await call(endpoint, "POST", "/emails", {
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": message.messageId,
        },
        body: JSON.stringify({
          from: options.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          html: message.html,
          headers: { "Message-ID": message.messageId },
        }),
      });
      if (response.ok) {
        // The body ({"id": ...}) is not needed: the job id already identifies the message in the log.
        await response.body?.cancel();
        return;
      }
      throw classifyHttpMailResponse(response.status, await errorName(response));
    },
  };
}

/** What the key check found: a key that can only send (the one production should hold), or one that can do more. */
export type HttpMailKeyAccess = "sending" | "full";

/**
 * The worker's key check at start, which sends nothing (the landing row "A wrong SMTP login (535)", restated for an HTTP API, N424 F5):
 * `GET /domains` is answered 401 `restricted_api_key` for a key limited to sending, and 200 for a full-access key. Any other answer, or
 * none, throws the `MailerError` of `classifyHttpMailResponse` or `classifyHttpMailFailure`.
 */
export async function checkHttpMailKey(options: {
  apiKey: string;
  baseUrl: string;
  timeoutMs?: number;
}): Promise<HttpMailKeyAccess> {
  const endpoint = endpointFor(options);
  const response = await call(endpoint, "GET", "/domains");
  if (response.status === 200) {
    await response.body?.cancel();
    return "full";
  }
  const name = await errorName(response);
  if (response.status === 401 && name === "restricted_api_key") return "sending";
  throw classifyHttpMailResponse(response.status, name);
}
