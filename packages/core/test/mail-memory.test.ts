import { describe, expect, it } from "vitest";
import { createMemoryMailer, MailerError, type MailMessage } from "../src/index.js";

const message: MailMessage = {
  to: "alice@example.test",
  subject: "Hello",
  text: "text",
  html: "<p>html</p>",
  messageId: "<job-1@example.test>",
};

describe("mail: the in-memory transport", () => {
  it("keeps what it sends, in order, with the sender", async () => {
    const mailer = createMemoryMailer({ from: "no-reply@example.test" });
    await mailer.send(message);
    await mailer.send({ ...message, subject: "Second" });
    expect(mailer.sent.map((sent) => sent.subject)).toEqual(["Hello", "Second"]);
    expect(mailer.sent[0]).toMatchObject({
      from: "no-reply@example.test",
      to: "alice@example.test",
    });
  });

  it("fails the next send once, then recovers", async () => {
    const mailer = createMemoryMailer({ from: "no-reply@example.test" });
    const failure = new MailerError({ kind: "transient", code: "ESOCKET" });
    mailer.failNext(failure);
    await expect(mailer.send(message)).rejects.toBe(failure);
    await mailer.send(message);
    expect(mailer.sent).toHaveLength(1);
  });

  it("fails every send until told to succeed", async () => {
    const mailer = createMemoryMailer({ from: "no-reply@example.test" });
    const failure = new MailerError({ kind: "permanent", code: "EENVELOPE", responseCode: 550 });
    mailer.failAlways(failure);
    await expect(mailer.send(message)).rejects.toBe(failure);
    await expect(mailer.send(message)).rejects.toBe(failure);
    mailer.succeedFromNowOn();
    await mailer.send(message);
    expect(mailer.sent).toHaveLength(1);
  });

  it("refuses a sender that is not a plain address", () => {
    expect(() => createMemoryMailer({ from: "nope" })).toThrow(MailerError);
  });
});
