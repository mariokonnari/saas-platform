// The mail contract (jobs-and-email sub-step 6; decision D5, note N147): what a message is, what a mailer does, and the one
// error a mailer throws. Nothing here knows SMTP; the transports implement `Mailer` and every transport runs the same guard
// (`assertSendable`), so the in-memory fake refuses what the real one refuses.

/** What the caller gives. The sender (`From`) belongs to the mailer's configuration, not to a message. */
export interface MailMessage {
  /** One plain address, `name@host`. */
  to: string;
  subject: string;
  text: string;
  html: string;
  /** The `Message-ID` header: `<local@domain>`. The worker derives it from the job id, so a resend of the same job is recognizable. */
  messageId: string;
}

export interface Mailer {
  /** Resolves when the server accepted the message. Rejects with a `MailerError` and nothing else. */
  send(message: MailMessage): Promise<void>;
}

/**
 * `transient`: trying again may work (a connection error, a timeout, an SMTP 4xx). `permanent`: trying again cannot work
 * (an SMTP 5xx, or a message the guard or the library refuses before sending).
 */
export type MailerErrorKind = "transient" | "permanent";

export interface MailerErrorFields {
  kind: MailerErrorKind;
  /** A short token (`ESOCKET`, `EENVELOPE`, `INVALID_MESSAGE`): never text from a server. */
  code: string;
  /** The SMTP reply code (550, 451) when a server answered. */
  responseCode?: number;
}

/**
 * The only error a mailer throws. Its message is a fixed sentence and it keeps NO text from the server: an SMTP reply echoes
 * `RCPT TO:<address>`, so the library's message can hold the recipient's address (note N162). It carries the kind, a short code and
 * the reply code, which is everything that may be logged.
 */
export class MailerError extends Error {
  override name = "MailerError";
  readonly kind: MailerErrorKind;
  readonly code: string;
  readonly responseCode?: number;

  constructor({ kind, code, responseCode }: MailerErrorFields) {
    super(`mail ${kind} failure`);
    this.kind = kind;
    this.code = code;
    if (responseCode !== undefined) this.responseCode = responseCode;
  }
}

const CODE = /^[A-Za-z0-9_.:-]{1,32}$/;

/** A code that is safe to log; anything else becomes `UNKNOWN`. */
export function safeCode(value: unknown): string {
  return typeof value === "string" && CODE.test(value) ? value : "UNKNOWN";
}

// A line break or any other control character in a header value is how a header is injected: a subject or an address with
// CR/LF can add a `Bcc:` line (note N179 shows what the library does with one). Rejected, never cleaned.
/** True when the text holds a CR, an LF or any other ASCII control character (code below 32, or 127). */
export function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

const LOCAL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const MAX_ADDRESS_LENGTH = 254;
const MAX_LOCAL_LENGTH = 64;
const MAX_SUBJECT_LENGTH = 998;

/**
 * A plain address: ASCII only, no display name, no group, no comment, no quoted local part. That is narrower than RFC 5322 on
 * purpose: the library's address parser has had many advisories (quoted strings, comments, groups, IDN), and a recipient is
 * either one of these or refused. An internationalized address is refused too (a known limit, note N179).
 */
export function isPlainAddress(address: string): boolean {
  if (address.length > MAX_ADDRESS_LENGTH) return false;
  const at = address.lastIndexOf("@");
  if (at < 1) return false;
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  if (local.length > MAX_LOCAL_LENGTH || !LOCAL.test(local)) return false;
  const labels = domain.split(".");
  return labels.length >= 2 && labels.every((label) => LABEL.test(label));
}

const MESSAGE_ID = /^<[A-Za-z0-9._-]{1,128}@[A-Za-z0-9.-]{1,253}>$/;

/** The guard of every transport. A message it refuses is a `permanent` failure: the same message fails the same way again. */
export function assertSendable(message: MailMessage): void {
  const refuse = (): never => {
    throw new MailerError({ kind: "permanent", code: "INVALID_MESSAGE" });
  };
  if (!isPlainAddress(message.to)) refuse();
  if (hasControlCharacter(message.subject) || message.subject.length > MAX_SUBJECT_LENGTH) refuse();
  if (!MESSAGE_ID.test(message.messageId)) refuse();
  // The bodies are strings. The library also accepts `{ path }` and `{ href }` there and would then read a file or fetch a
  // URL; the types forbid it, and this refuses it at run time for a caller that casts around them (and `disableFileAccess`
  // and `disableUrlAccess` on the transport are the second layer).
  if (typeof message.text !== "string" || typeof message.html !== "string") refuse();
}

/** The `Message-ID` of a job: the same job id gives the same header on every attempt. */
export function messageIdFor(jobId: string, domain: string): string {
  const id = `<${jobId}@${domain}>`;
  if (!MESSAGE_ID.test(id)) throw new MailerError({ kind: "permanent", code: "INVALID_MESSAGE" });
  return id;
}
