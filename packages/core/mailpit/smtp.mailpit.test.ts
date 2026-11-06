import { randomBytes } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { createSmtpMailer, testEmail } from "../src/index.js";

// The contract between the SMTP transport and a real mail server: what is sent is what Mailpit received. Run by
// `pnpm --filter @saas/core test:mailpit` (see vitest.mailpit.config.ts), never by `pnpm test`.

const host = process.env["MAILPIT_HOST"] ?? "127.0.0.1";
const smtpPort = Number(process.env["MAILPIT_SMTP_PORT"] ?? "1025");
const uiPort = Number(process.env["MAILPIT_UI_PORT"] ?? "8025");
const api = `http://${host}:${uiPort}/api/v1`;

interface Summary {
  ID: string;
  MessageID: string;
  Subject: string;
  From: { Address: string };
  To: { Address: string }[];
}
interface Detail extends Summary {
  Text: string;
  HTML: string;
}

async function json<T>(path: string): Promise<T> {
  const response = await fetch(`${api}${path}`);
  if (!response.ok) throw new Error(`Mailpit answered ${response.status} for ${path}`);
  return (await response.json()) as T;
}

async function waitFor(subject: string): Promise<Summary | undefined> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const { messages } = await json<{ messages: Summary[] }>("/messages");
    const found = messages.find((message) => message.Subject === subject);
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return undefined;
}

const mailer = createSmtpMailer({
  host,
  port: smtpPort,
  security: "none",
  from: "no-reply@saas.example.test",
});

beforeAll(async () => {
  try {
    await json("/info");
  } catch (error) {
    throw new Error(
      `Mailpit is not running at ${host}:${uiPort} (SMTP ${smtpPort}). Start it with: docker compose up -d --wait mailpit  (${(error as Error).name})`,
      { cause: error },
    );
  }
});

describe("the SMTP transport against a real Mailpit", () => {
  it("delivers the message with its sender, recipient, Message-ID, subject and both bodies", async () => {
    const subject = `contract ${randomBytes(6).toString("hex")}`;
    const to = `u${randomBytes(6).toString("hex")}@example.test`;
    const messageId = `<${randomBytes(8).toString("hex")}@saas.example.test>`;
    const mail = testEmail({
      name: 'Al<i>ce "q"',
      link: (path) => `https://app.example.test${path}`,
    });
    await mailer.send({ to, subject, text: mail.text, html: mail.html, messageId });

    const found = await waitFor(subject);
    expect(found, "Mailpit received no message with this subject").toBeDefined();
    const detail = await json<Detail>(`/message/${found!.ID}`);
    expect(detail.From.Address).toBe("no-reply@saas.example.test");
    expect(detail.To.map((recipient) => recipient.Address)).toEqual([to]);
    expect(detail.Subject).toBe(subject);
    expect(`<${detail.MessageID}>`).toBe(messageId);
    expect(detail.Text).toContain('Hello Al<i>ce "q",');
    expect(detail.HTML).toContain("Al&lt;i&gt;ce &quot;q&quot;");
    expect(detail.HTML).toContain('<a href="https://app.example.test/">Open the app</a>');
  });

  it("refuses a CR/LF subject: nothing reaches Mailpit", async () => {
    const marker = randomBytes(6).toString("hex");
    const to = `u${marker}@example.test`;
    await expect(
      mailer.send({
        to,
        subject: `injected ${marker}\r\nBcc: evil@example.test`,
        text: "t",
        html: "<p>t</p>",
        messageId: `<${marker}@saas.example.test>`,
      }),
    ).rejects.toMatchObject({ kind: "permanent", code: "INVALID_MESSAGE" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const { messages } = await json<{ messages: Summary[] }>("/messages");
    expect(messages.some((message) => message.To.some((r) => r.Address === to))).toBe(false);
  });
});
