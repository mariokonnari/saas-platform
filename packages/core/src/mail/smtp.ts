import nodemailer from "nodemailer";
import {
  assertSendable,
  isPlainAddress,
  MailerError,
  safeCode,
  type MailMessage,
  type Mailer,
} from "./message.js";

// The SMTP transport, on nodemailer 10.1.7 (decision D5, note N147). This is the only file that imports the library
// (the lint tag `boundary:nodemailer` holds it to packages/core/src/mail).

/**
 * `tls`: the connection is TLS from the first byte (port 465). `starttls`: the connection upgrades and the send FAILS if the
 * server does not offer it. `none`: plain text, for a local catcher (Mailpit) only; the worker's environment refuses it in production.
 */
export type SmtpSecurity = "tls" | "starttls" | "none";

export interface SmtpMailerOptions {
  host: string;
  port: number;
  security: SmtpSecurity;
  /** Both or neither. */
  auth?: { user: string; password: string };
  /** The envelope and header sender: one plain address. */
  from: string;
  /** Milliseconds. The defaults keep one send well under the job's `expireInSeconds` (120). */
  connectionTimeoutMs?: number;
  greetingTimeoutMs?: number;
  socketTimeoutMs?: number;
}

/**
 * How a failure of the library becomes a `MailerError`. Shown by an experiment with a scripted server (note N179), because
 * the library's `code` alone does not decide it: `EENVELOPE` comes with 550 and with 451.
 *   - a server answered (`responseCode`): 4xx is transient, 5xx is permanent, anything else is transient;
 *   - no answer, and the library refused the message itself (`EENVELOPE`, `EMESSAGE`, command `API`): permanent;
 *   - no answer otherwise (`ESOCKET` for a refused or dropped connection, `ETIMEDOUT`, `EDNS`, `ETLS`, anything unknown):
 *     transient. A refused connection is `ESOCKET` in 10.1.7, not `ECONNECTION`.
 * The text of the library's error is dropped: it can quote the recipient (`RCPT TO:<address>`).
 */
export function classifySmtpError(error: unknown): MailerError {
  const fields =
    typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {};
  const code = safeCode(fields["code"]);
  const reply = fields["responseCode"];
  if (typeof reply === "number" && Number.isInteger(reply)) {
    return new MailerError({
      kind: reply >= 500 && reply < 600 ? "permanent" : "transient",
      code,
      responseCode: reply,
    });
  }
  if (code === "EENVELOPE" || code === "EMESSAGE")
    return new MailerError({ kind: "permanent", code });
  return new MailerError({ kind: "transient", code });
}

export function createSmtpMailer(options: SmtpMailerOptions): Mailer {
  if (!isPlainAddress(options.from)) {
    throw new MailerError({ kind: "permanent", code: "INVALID_FROM" });
  }
  const transport = nodemailer.createTransport({
    host: options.host,
    port: options.port,
    secure: options.security === "tls",
    requireTLS: options.security === "starttls",
    ignoreTLS: options.security === "none",
    tls: { minVersion: "TLSv1.2" },
    ...(options.auth === undefined
      ? {}
      : { auth: { user: options.auth.user, pass: options.auth.password } }),
    connectionTimeout: options.connectionTimeoutMs ?? 10_000,
    greetingTimeout: options.greetingTimeoutMs ?? 10_000,
    socketTimeout: options.socketTimeoutMs ?? 30_000,
    // The library's own logging can print the conversation, credentials included. Off, and not configurable here.
    logger: false,
    debug: false,
    // A message names no file and no URL to read: the library is never asked to open one.
    disableFileAccess: true,
    disableUrlAccess: true,
  });

  return {
    async send(message: MailMessage): Promise<void> {
      assertSendable(message);
      try {
        await transport.sendMail({
          from: options.from,
          to: message.to,
          subject: message.subject,
          text: message.text,
          html: message.html,
          messageId: message.messageId,
        });
      } catch (error) {
        throw classifySmtpError(error);
      }
    },
  };
}
