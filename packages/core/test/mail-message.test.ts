import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  assertSendable,
  createMemoryMailer,
  hasControlCharacter,
  isPlainAddress,
  MailerError,
  messageIdFor,
  type MailMessage,
} from "../src/index.js";

const good: MailMessage = {
  to: "alice@example.test",
  subject: "Hello",
  text: "text",
  html: "<p>html</p>",
  messageId: "<job-1@example.test>",
};

function refusal(message: MailMessage): MailerError {
  try {
    assertSendable(message);
  } catch (error) {
    if (error instanceof MailerError) return error;
    throw error;
  }
  throw new Error("expected the message to be refused");
}

describe("mail: the guard every transport runs", () => {
  it("accepts a plain message", () => {
    expect(() => assertSendable(good)).not.toThrow();
  });

  it.each([
    ["a CR in the subject", { subject: "hi\rthere" }],
    ["an LF in the subject", { subject: "hi\nthere" }],
    ["a CRLF and a Bcc header in the subject", { subject: "hi\r\nBcc: evil@example.test" }],
    ["a NUL in the subject", { subject: "hi\u0000there" }],
    ["a subject longer than a header line may be", { subject: "a".repeat(999) }],
    ["an address with CRLF and a Bcc line", { to: "alice@example.test\r\nBcc: evil@example.test" }],
    ["an address with only an LF", { to: "alice@example.test\nevil@example.test" }],
    ["an address with a trailing CR", { to: "alice@example.test\r" }],
    [
      "a Message-ID with CRLF and a Bcc line",
      { messageId: "<x@example.test>\r\nBcc: evil@example.test" },
    ],
    ["a Message-ID without angle brackets", { messageId: "x@example.test" }],
  ])("refuses %s as a permanent failure", (_name, change) => {
    const error = refusal({ ...good, ...change });
    expect(error.kind).toBe("permanent");
    expect(error.code).toBe("INVALID_MESSAGE");
  });

  it.each([
    "no-at-sign",
    "@example.test",
    "alice@",
    "alice@localhost",
    "Alice <alice@example.test>",
    '"quoted local"@example.test',
    "alice@example.test, bob@example.test",
    "group: alice@example.test;",
    "alice@example.test;",
    "alice (comment)@example.test",
    "alice@exa mple.test",
    "alice@-example.test",
    "alice@example..test",
    "alíce@example.test",
    "alice@exämple.test",
    `${"a".repeat(65)}@example.test`,
    `alice@${"a".repeat(64)}.test`,
  ])("refuses the address %j", (address) => {
    expect(isPlainAddress(address)).toBe(false);
    expect(refusal({ ...good, to: address }).code).toBe("INVALID_MESSAGE");
  });

  it.each([
    "alice@example.test",
    "first.last+tag@mail.example.co.uk",
    "a_b-c@sub-domain.example.test",
  ])("accepts the address %j", (address) => {
    expect(isPlainAddress(address)).toBe(true);
  });

  it("detects every ASCII control character, and not plain text with spaces", () => {
    for (let code = 0; code < 32; code += 1) {
      expect(hasControlCharacter(`a${String.fromCharCode(code)}b`)).toBe(true);
    }
    expect(hasControlCharacter("a\u007fb")).toBe(true);
    expect(hasControlCharacter("plain text, with spaces")).toBe(false);
  });

  it("refuses a body that is not a string: the library would read a file or fetch a URL for { path } or { href }", () => {
    for (const body of [
      { path: "/etc/passwd" },
      { href: "http://127.0.0.1/x" },
      Buffer.from("x"),
      42,
    ]) {
      expect(refusal({ ...good, text: body as unknown as string }).code).toBe("INVALID_MESSAGE");
      expect(refusal({ ...good, html: body as unknown as string }).code).toBe("INVALID_MESSAGE");
    }
  });

  it("the fake transport refuses what the real one refuses, and keeps nothing", async () => {
    const mailer = createMemoryMailer({ from: "no-reply@example.test" });
    await expect(
      mailer.send({ ...good, subject: "x\r\nBcc: evil@example.test" }),
    ).rejects.toMatchObject({ kind: "permanent", code: "INVALID_MESSAGE" });
    await expect(
      mailer.send({ ...good, to: "alice@example.test\r\nBcc: evil@example.test" }),
    ).rejects.toMatchObject({ kind: "permanent", code: "INVALID_MESSAGE" });
    expect(mailer.sent).toEqual([]);
  });

  it("derives the Message-ID from the job id: the same job gives the same header", () => {
    const jobId = "0b39d3ce-32d6-4406-a7f9-b688c604c96d";
    expect(messageIdFor(jobId, "example.test")).toBe(`<${jobId}@example.test>`);
    expect(messageIdFor(jobId, "example.test")).toBe(messageIdFor(jobId, "example.test"));
    expect(messageIdFor(jobId, "example.test")).not.toBe(messageIdFor(`${jobId}1`, "example.test"));
    expect(() => messageIdFor(jobId, "example.test>\r\nBcc: evil@example.test")).toThrow(
      MailerError,
    );
  });

  it("a MailerError carries a kind, a code and a reply code, and a fixed message", () => {
    const sentinel = `sentinel-${randomBytes(8).toString("hex")}`;
    const error = new MailerError({ kind: "transient", code: "ESOCKET", responseCode: 451 });
    expect(error).toMatchObject({
      name: "MailerError",
      kind: "transient",
      code: "ESOCKET",
      responseCode: 451,
    });
    expect(error.message).toBe("mail transient failure");
    expect(error.message).not.toContain(sentinel);
  });
});
