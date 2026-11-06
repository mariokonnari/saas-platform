import {
  assertSendable,
  isPlainAddress,
  MailerError,
  type MailMessage,
  type Mailer,
} from "./message.js";

// The in-memory transport: for tests, and for the worker's signals check, which has no mail server. It runs the same guard as
// the SMTP transport, keeps what it "sent" and can be told to fail. The worker's environment refuses it in production.

export interface MemoryMailer extends Mailer {
  /** Every message accepted, in order, with the sender it would have used. */
  readonly sent: readonly (MailMessage & { from: string })[];
  /** The next `count` sends (default 1) fail with this error instead of being kept. */
  failNext(error: MailerError, count?: number): void;
  /** Every send fails with this error from now on, until `succeedFromNowOn`. */
  failAlways(error: MailerError): void;
  succeedFromNowOn(): void;
}

export function createMemoryMailer({ from }: { from: string }): MemoryMailer {
  if (!isPlainAddress(from)) throw new MailerError({ kind: "permanent", code: "INVALID_FROM" });
  const sent: (MailMessage & { from: string })[] = [];
  const queued: MailerError[] = [];
  let always: MailerError | undefined;

  return {
    sent,
    failNext(error, count = 1) {
      for (let i = 0; i < count; i += 1) queued.push(error);
    },
    failAlways(error) {
      always = error;
    },
    succeedFromNowOn() {
      always = undefined;
      queued.length = 0;
    },
    async send(message) {
      assertSendable(message);
      const failure = queued.shift() ?? always;
      if (failure !== undefined) throw failure;
      sent.push({ ...message, from });
    },
  };
}
