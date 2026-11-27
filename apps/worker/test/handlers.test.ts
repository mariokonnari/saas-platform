import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  createLogger,
  createMemoryMailer,
  createSmtpMailer,
  MailerError,
  type Mailer,
  type MemoryMailer,
} from "@saas/core";
import { PermanentJobError, type SystemHandlerContext, type User } from "@saas/db";
import type { EmailTemplate } from "@saas/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  createHandlers,
  MailRejectedError,
  RecipientGoneError,
  type HandlerDeps,
} from "../src/handlers.js";
import { startSmtp, type ScriptedSmtp } from "./support/smtp-server.js";

// The real email.send handler (sub-step 6), through its public function with the in-memory mailer and the REAL redacting
// logger. What pg-boss does with the error it throws (retry, or the dead-letter queue for a PermanentJobError) is proven in
// packages/db/test/jobs-worker.test.ts; here the claim is which error the handler throws and what it logs.

const FROM = "no-reply@example.test";

function capture() {
  const lines: string[] = [];
  const log = createLogger({
    service: "worker",
    level: "info",
    stream: { write: (line: string) => lines.push(line) },
    now: () => 1_700_000_000_000,
  });
  return {
    log,
    text: () => lines.join(""),
    parsed: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

function user(overrides: Partial<User> = {}): User {
  return {
    id: randomUUID(),
    email: `u${randomBytes(6).toString("hex")}@example.test`,
    name: "Alice",
    createdAt: new Date(),
    ...overrides,
  } as User;
}

interface Setup {
  mailer: MemoryMailer;
  deps: HandlerDeps;
  run: (job?: {
    jobId?: string;
    attempt?: number;
    signal?: AbortSignal;
    userId?: string;
  }) => Promise<void>;
  events: string[];
  logs: ReturnType<typeof capture>;
}

interface IssueCall {
  userId: string;
  purpose: string;
  tokenHash: Uint8Array;
  ttlSeconds: number;
}

function setup(
  found: User | null,
  mailerOverride?: Mailer,
  template: EmailTemplate = "test-email",
): Setup & { issued: IssueCall[] } {
  const issued: IssueCall[] = [];
  const logs = capture();
  const mailer = createMemoryMailer({ from: FROM });
  const events: string[] = [];
  const effective: Mailer = mailerOverride ?? {
    send: async (message) => {
      events.push("send");
      await mailer.send(message);
    },
  };
  const deps: HandlerDeps = {
    log: logs.log,
    mailer: effective,
    baseUrl: "https://app.example.test",
    production: true,
    messageIdDomain: "example.test",
  };
  const context = {
    unscoped: async (use: (scope: unknown) => Promise<unknown>) => {
      try {
        return await use({
          users: { findById: async () => found },
          authTokens: {
            issue: async (input: IssueCall) => {
              events.push("issue");
              issued.push(input);
            },
          },
        });
      } finally {
        events.push("transaction closed");
      }
    },
  } as unknown as SystemHandlerContext<never>;
  const handler = createHandlers(deps)["email.send"] as unknown as (
    job: object,
    context: SystemHandlerContext<never>,
  ) => Promise<void>;
  return {
    mailer,
    deps,
    events,
    logs,
    issued,
    run: (job = {}) => {
      const correlationId = randomUUID();
      const userId = job.userId ?? found?.id ?? randomUUID();
      return handler(
        {
          jobId: job.jobId ?? randomUUID(),
          attempt: job.attempt ?? 1,
          correlationId,
          signal: job.signal ?? new AbortController().signal,
          payload: { v: 1, correlationId, userId, template },
        },
        context,
      );
    },
  };
}

async function thrown(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (error) {
    return error;
  }
  throw new Error("expected the handler to throw");
}

describe("the verify-email template of the handler (ADR 0013, ADR 0005)", () => {
  const tokenIn = (text: string) =>
    new URLSearchParams(new URL(/https:\/\/\S+/.exec(text)?.[0] ?? "").hash.slice(1)).get("token");

  it("stores only the hash of the token, for 24 hours, and puts the raw one in the fragment", async () => {
    const found = user();
    const { mailer, run, issued } = setup(found, undefined, "verify-email");
    await run();
    const sent = mailer.sent[0]!;
    const token = tokenIn(sent.text) as string;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new URL(/https:\/\/\S+/.exec(sent.text)?.[0] ?? "").search).toBe("");
    expect(issued).toHaveLength(1);
    expect(issued[0]).toMatchObject({
      userId: found.id,
      purpose: "email_verification",
      ttlSeconds: 86_400,
    });
    expect(Buffer.from(issued[0]!.tokenHash)).toEqual(createHash("sha256").update(token).digest());
  });

  it("issues the token and closes the transaction BEFORE it sends", async () => {
    const { run, events } = setup(user(), undefined, "verify-email");
    await run();
    expect(events).toEqual(["issue", "transaction closed", "send"]);
  });

  it("a retry makes a new token: the second link is not the first", async () => {
    const { mailer, run, issued } = setup(user(), undefined, "verify-email");
    await run();
    await run();
    expect(tokenIn(mailer.sent[1]!.text)).not.toBe(tokenIn(mailer.sent[0]!.text));
    expect(issued).toHaveLength(2);
  });

  it("never logs the token, the link or the address", async () => {
    const found = user();
    const { mailer, run, logs } = setup(found, undefined, "verify-email");
    await run();
    const token = tokenIn(mailer.sent[0]!.text) as string;
    expect(logs.text()).not.toContain(token);
    expect(logs.text()).not.toContain("/verify");
    expect(logs.text()).not.toContain(found.email);
    expect(logs.text()).toContain("email sent"); // the control
  });

  it("account-exists issues no token and holds none", async () => {
    const { mailer, run, issued } = setup(user(), undefined, "account-exists");
    await run();
    expect(issued).toEqual([]);
    expect(mailer.sent[0]!.text).toContain("https://app.example.test/login");
    expect(mailer.sent[0]!.text).toContain("https://app.example.test/forgot-password");
    expect(mailer.sent[0]!.text).not.toContain("#");
  });

  it("password-reset stores only the hash of a RESET token, for 1 hour, and links to /reset with the token in the fragment", async () => {
    const found = user();
    const { mailer, run, issued, events } = setup(found, undefined, "password-reset");
    await run();
    const sent = mailer.sent[0]!;
    expect(sent.subject).toBe("Reset your password");
    const url = new URL(/https:\/\/\S+/.exec(sent.text)?.[0] ?? "");
    expect(url.pathname).toBe("/reset");
    expect(url.search).toBe("");
    const token = tokenIn(sent.text) as string;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(issued).toHaveLength(1);
    expect(issued[0]).toMatchObject({
      userId: found.id,
      purpose: "password_reset",
      ttlSeconds: 3600,
    });
    expect(Buffer.from(issued[0]!.tokenHash)).toEqual(createHash("sha256").update(token).digest());
    expect(events).toEqual(["issue", "transaction closed", "send"]);
  });

  it("password-reset never logs the token, the link or the address", async () => {
    const found = user();
    const { mailer, run, logs } = setup(found, undefined, "password-reset");
    await run();
    const token = tokenIn(mailer.sent[0]!.text) as string;
    expect(logs.text()).not.toContain(token);
    expect(logs.text()).not.toContain("/reset");
    expect(logs.text()).not.toContain(found.email);
    expect(logs.text()).toContain("email sent");
  });

  it("verify-email issues a VERIFICATION token, never a reset one (the template fixes the purpose)", async () => {
    const { run, issued } = setup(user(), undefined, "verify-email");
    await run();
    expect(issued.map((call) => call.purpose)).toEqual(["email_verification"]);
  });

  it("password-changed issues no token and links only to /login and /forgot-password", async () => {
    const { mailer, run, issued } = setup(user(), undefined, "password-changed");
    await run();
    expect(issued).toEqual([]);
    const sent = mailer.sent[0]!;
    expect(sent.subject).toBe("Your password was changed");
    const links = [...sent.text.matchAll(/https:\/\/\S+/g)].map((match) => match[0]);
    expect(links).toEqual([
      "https://app.example.test/login",
      "https://app.example.test/forgot-password",
    ]);
    expect(sent.text).not.toContain("#");
    expect(sent.html).not.toContain("token");
  });
});

describe("the email.send handler", () => {
  it("sends the test email to the user's address, from the configured sender", async () => {
    const found = user({ name: "Alice" });
    const { mailer, run } = setup(found);
    await run();
    expect(mailer.sent).toHaveLength(1);
    const sent = mailer.sent[0]!;
    expect(sent).toMatchObject({ to: found.email, from: FROM, subject: "Test email" });
    expect(sent.text).toContain("Hello Alice,");
    expect(sent.text).toContain("https://app.example.test/");
    expect(sent.html).toContain('<a href="https://app.example.test/">Open the app</a>');
  });

  it("escapes a hostile user name in the html body", async () => {
    const { mailer, run } = setup(user({ name: '<script>alert("x")</script>' }));
    await run();
    expect(mailer.sent[0]!.html).not.toContain("<script>");
    expect(mailer.sent[0]!.html).toContain("&lt;script&gt;");
  });

  it("closes the database transaction BEFORE it sends, so a slow mail server holds no connection", async () => {
    const { run, events } = setup(user());
    await run();
    expect(events).toEqual(["transaction closed", "send"]);
  });

  it("derives the Message-ID from the job id: a retry of the same job repeats it, another job does not", async () => {
    const found = user();
    const { mailer, run } = setup(found);
    const jobId = randomUUID();
    await run({ jobId, attempt: 1 });
    await run({ jobId, attempt: 2 });
    await run({ jobId: randomUUID() });
    const ids = mailer.sent.map((sent) => sent.messageId);
    expect(ids[0]).toBe(`<${jobId}@example.test>`);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("logs 'email sent' with ids only: no address, subject, body or link", async () => {
    const found = user({ name: `name-${randomBytes(6).toString("hex")}` });
    const { run, logs } = setup(found);
    await run();
    const [line] = logs.parsed();
    expect(line).toMatchObject({
      level: 30,
      service: "worker",
      msg: "email sent",
      template: "test-email",
      userId: found.id,
    });
    for (const secret of [found.email, found.name, "Test email", "https://app.example.test"]) {
      expect(logs.text()).not.toContain(secret);
    }
  });

  it("a transient mail failure is rethrown as it is, so the policy retries it; the log has the kind, class, code and reply code", async () => {
    const found = user();
    const { mailer, run, logs } = setup(found);
    mailer.failNext(new MailerError({ kind: "transient", code: "ESOCKET", responseCode: 451 }));
    const error = await thrown(run({ attempt: 2 }));
    expect(error).toBeInstanceOf(MailerError);
    expect(error).not.toBeInstanceOf(PermanentJobError);
    expect(error).toMatchObject({ kind: "transient", code: "ESOCKET" });
    expect(logs.parsed()).toEqual([
      expect.objectContaining({
        level: 40,
        msg: "email send failed",
        kind: "transient",
        errorClass: "MailerError",
        errorCode: "ESOCKET",
        responseCode: 451,
        attempt: 2,
      }),
    ]);
    expect(logs.text()).not.toContain(found.email);
    expect(mailer.sent).toEqual([]);
  });

  it("a permanent mail failure becomes a PermanentJobError (dead-letter queue, no retries) whose code names the reply", async () => {
    const found = user();
    const { mailer, run, logs } = setup(found);
    mailer.failNext(new MailerError({ kind: "permanent", code: "EENVELOPE", responseCode: 550 }));
    const error = await thrown(run());
    expect(error).toBeInstanceOf(PermanentJobError);
    expect(error).toBeInstanceOf(MailRejectedError);
    expect(error).toMatchObject({ name: "MailRejectedError", code: "EENVELOPE:550" });
    expect((error as Error).message).not.toContain(found.email);
    expect(logs.parsed()[0]).toMatchObject({
      kind: "permanent",
      errorCode: "EENVELOPE",
      responseCode: 550,
    });
  });

  it("a user that no longer exists is a permanent failure with its own class, and nothing is sent", async () => {
    const { mailer, run, logs } = setup(null);
    const error = await thrown(run());
    expect(error).toBeInstanceOf(PermanentJobError);
    expect(error).toBeInstanceOf(RecipientGoneError);
    expect(error).toMatchObject({ name: "RecipientGoneError", code: "RECIPIENT_GONE" });
    expect(mailer.sent).toEqual([]);
    expect(logs.parsed()).toEqual([
      expect.objectContaining({ level: 40, msg: "email recipient no longer exists" }),
    ]);
  });

  it("an address the guard refuses is permanent too (the same message fails the same way again)", async () => {
    const { run } = setup(user({ email: "not an address" }));
    const error = await thrown(run());
    expect(error).toBeInstanceOf(MailRejectedError);
    expect(error).toMatchObject({ code: "INVALID_MESSAGE" });
  });

  it("does not send when the job's time has already run out", async () => {
    const { mailer, run } = setup(user());
    const controller = new AbortController();
    controller.abort();
    await expect(run({ signal: controller.signal })).rejects.toBeDefined();
    expect(mailer.sent).toEqual([]);
  });

  it("an error that is not a MailerError is not logged by the handler and is rethrown unchanged", async () => {
    const sentinel = `sentinel-${randomBytes(8).toString("hex")}`;
    const failure = new Error(`boom ${sentinel}`);
    const { run, logs } = setup(user(), {
      send: async () => {
        throw failure;
      },
    });
    expect(await thrown(run())).toBe(failure);
    expect(logs.text()).not.toContain(sentinel);
  });

  it("THE DUPLICATE WINDOW (ADR 0005, decision D6): a job that runs twice sends twice, with the SAME Message-ID", async () => {
    // A worker that sends and dies before the job is recorded as completed runs the job again on the retry. There is no
    // ledger (note N144): nothing stops the second send, and the Message-ID is what makes the copy recognizable.
    const { mailer, run } = setup(user());
    const jobId = randomUUID();
    await run({ jobId, attempt: 1 });
    await run({ jobId, attempt: 2 });
    expect(mailer.sent).toHaveLength(2);
    expect(mailer.sent[1]!.messageId).toBe(mailer.sent[0]!.messageId);
  });
});

describe("the email.send handler: no secret in a log, through the real SMTP transport", () => {
  const open: ScriptedSmtp[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((server) => server.close()));
  });

  it("a server that echoes the recipient and the password in its reply leaves neither in the log or in the thrown error", async () => {
    const local = `u${randomBytes(6).toString("hex")}`;
    const password = randomBytes(12).toString("hex");
    const smtp = await startSmtp({
      rcpt: `550 5.1.1 <${local}@example.test> unknown, login was ${password}\r\n`,
    });
    open.push(smtp);
    const mailer = createSmtpMailer({
      host: "127.0.0.1",
      port: smtp.port,
      security: "none",
      from: FROM,
      auth: { user: "user", password },
      connectionTimeoutMs: 1500,
      greetingTimeoutMs: 1500,
      socketTimeoutMs: 1500,
    });
    const found = user({ email: `${local}@example.test` });
    const { run, logs } = setup(found, mailer);
    const error = await thrown(run());
    expect(error).toBeInstanceOf(MailRejectedError);
    expect(error).toMatchObject({ code: "EENVELOPE:550" });
    const everything = `${logs.text()}${JSON.stringify({ ...(error as object), message: (error as Error).message })}`;
    expect(everything).not.toContain(local);
    expect(everything).not.toContain(password);
    expect(logs.parsed()[0]).toMatchObject({ errorCode: "EENVELOPE", responseCode: 550 });
  });
});
