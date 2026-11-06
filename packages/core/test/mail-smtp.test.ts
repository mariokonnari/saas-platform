import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifySmtpError,
  createSmtpMailer,
  MailerError,
  type MailMessage,
  type SmtpSecurity,
} from "../src/index.js";
import {
  closedPort,
  startSmtp,
  type ScriptedSmtp,
  type SmtpScript,
} from "./support/smtp-server.js";

// The SMTP transport through its public API, against a scripted server on a loopback port. The mapping of failures is the one
// an experiment showed (note N179): the reply code decides when a server answered, and `code` alone does not (EENVELOPE comes with
// 550 and with 451).

const open: ScriptedSmtp[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});

async function server(script: SmtpScript = {}): Promise<ScriptedSmtp> {
  const started = await startSmtp(script);
  open.push(started);
  return started;
}

const message: MailMessage = {
  to: "alice@example.test",
  subject: "Hello",
  text: "plain body",
  html: "<p>html body</p>",
  messageId: "<job-1@example.test>",
};

function mailerFor(
  port: number,
  extra: { security?: SmtpSecurity; auth?: { user: string; password: string } } = {},
) {
  return createSmtpMailer({
    host: "127.0.0.1",
    port,
    security: extra.security ?? "none",
    from: "no-reply@example.test",
    connectionTimeoutMs: 1500,
    greetingTimeoutMs: 1500,
    socketTimeoutMs: 1500,
    ...(extra.auth === undefined ? {} : { auth: extra.auth }),
  });
}

async function failureOf(run: Promise<unknown>): Promise<MailerError> {
  try {
    await run;
  } catch (error) {
    expect(error).toBeInstanceOf(MailerError);
    return error as MailerError;
  }
  throw new Error("expected the send to fail");
}

describe("mail: the SMTP transport", () => {
  it("sends the message: sender, recipient, Message-ID, subject and both bodies", async () => {
    const smtp = await server();
    await mailerFor(smtp.port).send(message);
    expect(smtp.commands).toContain("MAIL FROM:<no-reply@example.test>");
    expect(smtp.commands).toContain("RCPT TO:<alice@example.test>");
    const body = smtp.bodies[0] ?? "";
    expect(body).toContain("Message-ID: <job-1@example.test>");
    expect(body).toContain("Subject: Hello");
    expect(body).toContain("plain body");
    expect(body).toContain("html body");
  });

  it.each([
    ["a 550 at RCPT TO", "permanent", 550, { rcpt: "550 5.1.1 no such user\r\n" }],
    ["a 552 at RCPT TO", "permanent", 552, { rcpt: "552 5.2.2 mailbox full\r\n" }],
    ["a 553 at MAIL FROM", "permanent", 553, { mailFrom: "553 5.1.8 bad sender\r\n" }],
    ["a 554 at DATA", "permanent", 554, { data: "554 5.6.0 rejected\r\n" }],
    ["a 554 after the message", "permanent", 554, { afterData: "554 5.7.1 spam\r\n" }],
    ["a 451 at RCPT TO", "transient", 451, { rcpt: "451 4.3.0 try later\r\n" }],
    ["a 421 at RCPT TO", "transient", 421, { rcpt: "421 4.3.2 shutting down\r\n" }],
    ["a 451 after the message", "transient", 451, { afterData: "451 4.7.1 greylisted\r\n" }],
    ["a 421 greeting", "transient", 421, { greeting: "421 busy\r\n" }],
    ["a 554 greeting", "permanent", 554, { greeting: "554 no service\r\n" }],
  ] as const)("%s is %s (reply %i)", async (_name, kind, reply, script) => {
    const smtp = await server(script);
    const error = await failureOf(mailerFor(smtp.port).send(message));
    expect(error.kind).toBe(kind);
    expect(error.responseCode).toBe(reply);
  });

  it("a refused connection is transient", async () => {
    const error = await failureOf(mailerFor(await closedPort()).send(message));
    expect(error).toMatchObject({ kind: "transient", code: "ESOCKET" });
    expect(error.responseCode).toBeUndefined();
  });

  it("a server that never greets (a timeout) is transient", async () => {
    const smtp = await server({ greeting: "silent" });
    const error = await failureOf(mailerFor(smtp.port).send(message));
    expect(error).toMatchObject({ kind: "transient", code: "ETIMEDOUT" });
  });

  it("a server that goes silent mid-conversation (a socket timeout) is transient", async () => {
    const smtp = await server({ rcpt: "" });
    // The server writes an empty reply and waits; the client's socket timeout ends the wait.
    const error = await failureOf(mailerFor(smtp.port).send(message));
    expect(error.kind).toBe("transient");
  });

  it("a rejected login (535) is permanent, a temporary one (454) transient", async () => {
    const auth = { user: "user", password: "pw" };
    const permanent = await server({ auth: "535 5.7.8 bad credentials\r\n" });
    expect(await failureOf(mailerFor(permanent.port, { auth }).send(message))).toMatchObject({
      kind: "permanent",
      code: "EAUTH",
      responseCode: 535,
    });
    const temporary = await server({ auth: "454 4.7.0 try later\r\n" });
    expect(await failureOf(mailerFor(temporary.port, { auth }).send(message))).toMatchObject({
      kind: "transient",
      responseCode: 454,
    });
  });

  it("starttls fails when the server does not offer it, and sends nothing", async () => {
    const smtp = await server();
    const error = await failureOf(mailerFor(smtp.port, { security: "starttls" }).send(message));
    expect(error.responseCode).toBe(502);
    expect(smtp.bodies).toEqual([]);
  });

  it("refuses a CR/LF subject and a \\r\\nBcc: address before opening any connection", async () => {
    const smtp = await server();
    const mailer = mailerFor(smtp.port);
    await expect(
      mailer.send({ ...message, subject: "hi\r\nBcc: evil@example.test" }),
    ).rejects.toMatchObject({ kind: "permanent", code: "INVALID_MESSAGE" });
    await expect(
      mailer.send({ ...message, to: "alice@example.test\r\nBcc: evil@example.test" }),
    ).rejects.toMatchObject({ kind: "permanent", code: "INVALID_MESSAGE" });
    expect(smtp.connections()).toBe(0);
  });

  it("keeps nothing the server said: its reply echoes the address and the password, the error holds neither", async () => {
    const local = `u${randomBytes(6).toString("hex")}`;
    const password = randomBytes(12).toString("hex");
    const smtp = await server({
      rcpt: `550 5.1.1 <${local}@example.test> unknown, login was ${password}\r\n`,
    });
    const error = await failureOf(
      mailerFor(smtp.port, { auth: { user: "user", password } }).send({
        ...message,
        to: `${local}@example.test`,
      }),
    );
    const everything = JSON.stringify({
      ...error,
      message: error.message,
      stack: error.stack,
      cause: (error as { cause?: unknown }).cause,
    });
    expect(error).toMatchObject({ kind: "permanent", code: "EENVELOPE", responseCode: 550 });
    expect(everything).not.toContain(local);
    expect(everything).not.toContain(password);
  });

  it("refuses to be built with a sender that is not a plain address", () => {
    expect(() =>
      createSmtpMailer({
        host: "127.0.0.1",
        port: 25,
        security: "none",
        from: "No Reply <a@b.test>",
      }),
    ).toThrow(MailerError);
  });

  it("the library's own logging is off: a send with a password prints nothing to the console or the output streams", async () => {
    const password = randomBytes(12).toString("hex");
    const smtp = await server();
    const printed: string[] = [];
    const record = (...args: unknown[]) => void printed.push(args.map(String).join(" "));
    const spies = [
      vi.spyOn(console, "log").mockImplementation(record),
      vi.spyOn(console, "info").mockImplementation(record),
      vi.spyOn(console, "error").mockImplementation(record),
      vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
        record(chunk);
        return true;
      }),
    ];
    try {
      await mailerFor(smtp.port, { auth: { user: "user", password } }).send(message);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(printed.join(" ")).not.toContain(password);
    expect(printed).toEqual([]);
  });
});

describe("mail: classifySmtpError", () => {
  it("decides by the reply code when there is one, and by the library's code when there is not", () => {
    expect(classifySmtpError({ code: "EENVELOPE", responseCode: 550 })).toMatchObject({
      kind: "permanent",
      responseCode: 550,
    });
    expect(classifySmtpError({ code: "EENVELOPE", responseCode: 451 })).toMatchObject({
      kind: "transient",
      responseCode: 451,
    });
    expect(classifySmtpError({ code: "EAUTH", responseCode: 535 })).toMatchObject({
      kind: "permanent",
    });
    // No reply: the library refused the message itself (permanent), or the connection failed (transient).
    expect(classifySmtpError({ code: "EENVELOPE" })).toMatchObject({
      kind: "permanent",
      code: "EENVELOPE",
    });
    expect(classifySmtpError({ code: "EMESSAGE" })).toMatchObject({
      kind: "permanent",
      code: "EMESSAGE",
    });
    for (const code of ["ESOCKET", "ETIMEDOUT", "EDNS", "ECONNECTION", "ETLS", "EPROTOCOL"]) {
      expect(classifySmtpError({ code }), code).toMatchObject({ kind: "transient", code });
    }
  });

  it("treats a reply outside 4xx and 5xx as transient, and anything that is not a library error as transient and unknown", () => {
    expect(classifySmtpError({ code: "EPROTOCOL", responseCode: 250 }).kind).toBe("transient");
    for (const odd of [
      null,
      undefined,
      "boom",
      42,
      {},
      { code: { nested: true } },
      { code: "has a space and is long ".repeat(4) },
    ]) {
      expect(classifySmtpError(odd)).toMatchObject({ kind: "transient", code: "UNKNOWN" });
    }
  });

  it("keeps none of the library's message", () => {
    const sentinel = `u${randomBytes(6).toString("hex")}@example.test`;
    const error = classifySmtpError(
      Object.assign(new Error(`RCPT TO:<${sentinel}> refused`), {
        code: "EENVELOPE",
        responseCode: 550,
        response: sentinel,
        command: sentinel,
      }),
    );
    expect(error.message).not.toContain(sentinel);
    expect(JSON.stringify(error)).not.toContain(sentinel);
  });
});
