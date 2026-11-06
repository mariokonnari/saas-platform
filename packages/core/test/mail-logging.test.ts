import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createLogger, createMemoryMailer, MailerError } from "../src/index.js";

// Mail data must not reach a log line (ADR 0005 rule 3, notes N29 and N162). Redaction is by KEY NAME, so this pushes run-time
// sentinels through the REAL logger under the keys a mail handler would plausibly use, and through a failing transport.

function capture() {
  const lines: string[] = [];
  const log = createLogger({
    service: "worker",
    level: "info",
    stream: { write: (line: string) => lines.push(line) },
    now: () => 1_700_000_000_000,
  });
  return { log, text: () => lines.join("") };
}

const sentinel = () => `sentinel-${randomBytes(8).toString("hex")}`;

describe("mail: nothing personal in a log line", () => {
  it.each([
    "to",
    "cc",
    "bcc",
    "recipient",
    "email",
    "userEmail",
    "subject",
    "text",
    "html",
    "body",
    "link",
    "resetLink",
    "url",
    "smtpPassword",
    "SMTP_PASSWORD",
    "SMTP_USER",
    "smtpHost",
    "password",
    "token",
  ])("redacts the key %s", (key) => {
    const { log, text } = capture();
    const value = sentinel();
    log.info({ [key]: value }, "fixed message");
    expect(text()).not.toContain(value);
    expect(text()).toContain("[REDACTED]");
  });

  it("redacts the same keys nested in an object and attached to an error", () => {
    const { log, text } = capture();
    const nested = sentinel();
    const onError = sentinel();
    const error = Object.assign(new Error("boom"), { to: onError });
    log.error({ message: { to: nested, html: nested }, err: error }, "send failed");
    expect(text()).not.toContain(nested);
    expect(text()).not.toContain(onError);
  });

  it("a failing transport's error, logged as class, code and reply code, holds no recipient", async () => {
    const { log, text } = capture();
    const address = `${sentinel()}@example.test`;
    const mailer = createMemoryMailer({ from: "no-reply@example.test" });
    mailer.failNext(new MailerError({ kind: "transient", code: "ESOCKET", responseCode: 451 }));
    try {
      await mailer.send({
        to: address,
        subject: sentinel(),
        text: sentinel(),
        html: sentinel(),
        messageId: "<job-1@example.test>",
      });
    } catch (error) {
      const failure = error as MailerError;
      log.warn(
        { errorClass: failure.name, errorCode: failure.code, responseCode: failure.responseCode },
        "email send failed",
      );
    }
    expect(text()).not.toContain(address);
    expect(JSON.parse(text())).toMatchObject({
      errorClass: "MailerError",
      errorCode: "ESOCKET",
      responseCode: 451,
      msg: "email send failed",
    });
  });
});
