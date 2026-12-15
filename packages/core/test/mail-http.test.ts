import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkHttpMailKey,
  classifyHttpMailFailure,
  classifyHttpMailResponse,
  createHttpMailer,
  HTTP_MAIL_USER_AGENT,
  MailerError,
  type MailMessage,
} from "../src/index.js";
import {
  resendError,
  startFakeMailApi,
  type FakeMailApi,
  type Reply,
} from "./support/http-mail-server.js";
import { closedPort } from "./support/smtp-server.js";

// The HTTP transport (going-public stop 7, notes N440 and N441) through its public API, against a fake of Resend's API on a loopback
// port: no case reaches the network. The answers the fake gives are Resend's, as its errors table states them and as the real API
// answered the key check on 2026-12-08 (N440). Every key is made at run time (CLAUDE.md rule 15).

const open: FakeMailApi[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((api) => api.close()));
});

async function fake(reply: (request: { method: string; path: string }) => Reply) {
  const api = await startFakeMailApi(reply);
  open.push(api);
  return api;
}

const newKey = () => `re_${randomBytes(24).toString("base64url")}`;

const message: MailMessage = {
  to: "alice@example.test",
  subject: "Hello",
  text: "plain body",
  html: "<p>html body</p>",
  messageId: "<job-1@example.test>",
};

const accepted: Reply = { status: 200, body: { id: "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794" } };

function mailerFor(api: FakeMailApi, apiKey = newKey(), timeoutMs = 2000) {
  return createHttpMailer({ apiKey, baseUrl: api.url, from: "onboarding@resend.dev", timeoutMs });
}

async function failureOf(run: Promise<unknown>): Promise<MailerError> {
  try {
    await run;
  } catch (error) {
    expect(error).toBeInstanceOf(MailerError);
    return error as MailerError;
  }
  throw new Error("expected a MailerError");
}

/** Everything an error could show when logged or printed. */
const everythingOf = (error: MailerError) =>
  `${String(error)} ${error.message} ${JSON.stringify({ ...error })} ${error.stack ?? ""}`;

describe("mail: the HTTP transport sends", () => {
  it("one POST /emails with the key as a bearer token, the user agent, the idempotency key and a JSON body", async () => {
    const api = await fake(() => accepted);
    const key = newKey();
    await mailerFor(api, key).send(message);

    expect(api.requests).toHaveLength(1);
    const [request] = api.requests;
    expect(request!.method).toBe("POST");
    expect(request!.path).toBe("/emails");
    expect(request!.headers["authorization"]).toBe(`Bearer ${key}`);
    expect(request!.headers["user-agent"]).toBe(HTTP_MAIL_USER_AGENT);
    expect(request!.headers["content-type"]).toBe("application/json");
    expect(request!.headers["idempotency-key"]).toBe(message.messageId);
    expect(JSON.parse(request!.body)).toEqual({
      from: "onboarding@resend.dev",
      to: ["alice@example.test"],
      subject: "Hello",
      text: "plain body",
      html: "<p>html body</p>",
      headers: { "Message-ID": "<job-1@example.test>" },
    });
  });

  it("a retry of the same job carries the same idempotency key, another job another key", async () => {
    const api = await fake(() => accepted);
    const mailer = mailerFor(api);
    await mailer.send(message);
    await mailer.send(message);
    await mailer.send({ ...message, messageId: "<job-2@example.test>" });
    expect(api.requests.map((request) => request.headers["idempotency-key"])).toEqual([
      "<job-1@example.test>",
      "<job-1@example.test>",
      "<job-2@example.test>",
    ]);
  });

  it.each([
    ["a CR/LF in the subject", { subject: "Hi\r\nBcc: eve@example.test" }],
    ["a display name in the address", { to: "Alice <alice@example.test>" }],
    ["an internationalized address", { to: "älice@example.test" }],
    ["a Message-ID that is not <local@domain>", { messageId: "job-1" }],
    [
      "a Message-ID longer than Resend's 256-character idempotency key",
      { messageId: `<${"a".repeat(128)}@${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(10)}>` },
    ],
  ])("refuses %s before any request: permanent INVALID_MESSAGE", async (_case, change) => {
    const api = await fake(() => accepted);
    const failure = await failureOf(mailerFor(api).send({ ...message, ...change }));
    expect(failure).toMatchObject({ kind: "permanent", code: "INVALID_MESSAGE" });
    expect(api.requests).toEqual([]);
  });

  it("CONTROL for the length rule: a Message-ID of exactly 256 characters is sent", async () => {
    const api = await fake(() => accepted);
    const id = `<${"a".repeat(128)}@${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(3)}>`;
    expect(id).toHaveLength(256);
    await mailerFor(api).send({ ...message, messageId: id });
    expect(api.requests).toHaveLength(1);
  });
});

describe("mail: how the HTTP transport classifies an answer (Resend's errors table)", () => {
  it.each([
    [429, "rate_limit_exceeded", "transient"],
    [429, "daily_quota_exceeded", "transient"],
    [429, "monthly_quota_exceeded", "transient"],
    [500, "application_error", "transient"],
    [503, "service_unavailable", "transient"],
    [408, "request_timeout", "transient"],
    [409, "concurrent_idempotent_requests", "transient"],
    [409, "invalid_idempotent_request", "permanent"],
    [400, "validation_error", "permanent"],
    [400, "invalid_idempotency_key", "permanent"],
    [401, "validation_error", "permanent"],
    [401, "missing_api_key", "permanent"],
    [401, "restricted_api_key", "permanent"],
    [403, "validation_error", "permanent"],
    [403, "suspended_api_key", "permanent"],
    [403, "invalid_permission", "permanent"],
    [422, "missing_required_field", "permanent"],
  ] as const)("%i %s: %s, with the name as the code and the status", async (status, name, kind) => {
    const api = await fake(() => resendError(status, name));
    const failure = await failureOf(mailerFor(api).send(message));
    expect(failure).toMatchObject({ kind, code: name, responseCode: status });
  });

  it("a body that is not JSON, or a name that is not a safe token, gives HTTP_<status>", async () => {
    const plain = await fake(() => ({ status: 404 }));
    expect(await failureOf(mailerFor(plain).send(message))).toMatchObject({
      kind: "permanent",
      code: "HTTP_404",
      responseCode: 404,
    });
    const odd = await fake(() => resendError(502, "a name with spaces <and markup>"));
    expect(await failureOf(mailerFor(odd).send(message))).toMatchObject({
      kind: "transient",
      code: "HTTP_502",
      responseCode: 502,
    });
  });

  it("keeps no text of the answer and never the key: the test sender's refusal quotes the recipient", async () => {
    const sentinel = `sentinel-${randomBytes(8).toString("hex")}`;
    const key = newKey();
    const api = await fake(() =>
      resendError(
        403,
        "validation_error",
        `You can only send testing emails to your own email address (${sentinel}@example.test).`,
      ),
    );
    const failure = await failureOf(
      mailerFor(api, key).send({ ...message, to: `${sentinel}@example.test` }),
    );
    expect(failure).toMatchObject({
      kind: "permanent",
      code: "validation_error",
      responseCode: 403,
    });
    expect(failure.message).toBe("mail permanent failure");
    expect(everythingOf(failure)).not.toContain(sentinel);
    expect(everythingOf(failure)).not.toContain(key);
  });
});

describe("mail: the HTTP transport when nothing answers", () => {
  it("does not follow a redirect: transient, and the other host never sees the key", async () => {
    const elsewhere = await fake(() => accepted);
    const api = await fake(() => ({
      status: 307,
      headers: { Location: `${elsewhere.url}/emails` },
    }));
    const failure = await failureOf(mailerFor(api).send(message));
    expect(failure.kind).toBe("transient");
    expect(elsewhere.requests).toEqual([]);
  });

  it("gives up at its time limit: transient ETIMEDOUT", async () => {
    const api = await fake(() => ({ hang: true }));
    const started = Date.now();
    const failure = await failureOf(mailerFor(api, newKey(), 300).send(message));
    expect(failure).toMatchObject({ kind: "transient", code: "ETIMEDOUT" });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("a dropped connection is transient", async () => {
    const api = await fake(() => ({ drop: true }));
    const failure = await failureOf(mailerFor(api).send(message));
    expect(failure.kind).toBe("transient");
    expect(failure.code).toMatch(/^[A-Za-z0-9_.:-]{1,32}$/);
  });

  it("a refused connection is transient ECONNREFUSED, and the error holds neither the key nor the URL", async () => {
    const key = newKey();
    const baseUrl = `http://127.0.0.1:${await closedPort()}`;
    const failure = await failureOf(
      createHttpMailer({ apiKey: key, baseUrl, from: "onboarding@resend.dev" }).send(message),
    );
    expect(failure).toMatchObject({ kind: "transient", code: "ECONNREFUSED" });
    expect(everythingOf(failure)).not.toContain(key);
    expect(everythingOf(failure)).not.toContain(baseUrl);
  });
});

describe("mail: the HTTP transport's configuration", () => {
  it.each([
    ["a path", "https://api.example.test/v1"],
    ["a query", "https://api.example.test/?x=1"],
    ["a fragment", "https://api.example.test/#x"],
    ["credentials", "https://user:pw@api.example.test"],
    ["another scheme", "ftp://api.example.test"],
    ["no URL at all", "api.example.test"],
  ])("refuses a base URL with %s: INVALID_BASE_URL", (_case, baseUrl) => {
    expect(() =>
      createHttpMailer({ apiKey: newKey(), baseUrl, from: "onboarding@resend.dev" }),
    ).toThrow(expect.objectContaining({ code: "INVALID_BASE_URL" }));
  });

  it("refuses a sender that is not a plain address, and an empty key", () => {
    expect(() =>
      createHttpMailer({
        apiKey: newKey(),
        baseUrl: "https://api.example.test",
        from: "Us <us@example.test>",
      }),
    ).toThrow(expect.objectContaining({ code: "INVALID_FROM" }));
    expect(() =>
      createHttpMailer({
        apiKey: "",
        baseUrl: "https://api.example.test",
        from: "onboarding@resend.dev",
      }),
    ).toThrow(expect.objectContaining({ code: "MISSING_API_KEY" }));
  });

  it("CONTROL: an origin with a trailing slash is accepted", () => {
    expect(() =>
      createHttpMailer({
        apiKey: newKey(),
        baseUrl: "https://api.example.test/",
        from: "onboarding@resend.dev",
      }),
    ).not.toThrow();
  });
});

describe("mail: the key check at start (GET /domains, sends nothing)", () => {
  const check = (api: FakeMailApi, apiKey = newKey(), timeoutMs = 2000) =>
    checkHttpMailKey({ apiKey, baseUrl: api.url, timeoutMs });

  it("a key limited to sending (401 restricted_api_key, as the real API answered): 'sending', one GET and no send", async () => {
    const api = await fake(() => resendError(401, "restricted_api_key"));
    const key = newKey();
    expect(await check(api, key)).toBe("sending");
    expect(api.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      "GET /domains",
    ]);
    expect(api.requests[0]!.headers["authorization"]).toBe(`Bearer ${key}`);
    expect(api.requests[0]!.headers["user-agent"]).toBe(HTTP_MAIL_USER_AGENT);
  });

  it("a full-access key (200): 'full'", async () => {
    const api = await fake(() => ({ status: 200, body: { data: [] } }));
    expect(await check(api)).toBe("full");
  });

  it.each([
    [400, "validation_error", "permanent"],
    [401, "missing_api_key", "permanent"],
    // Only the name restricted_api_key proves a sending key: another 401 is a refusal, not a pass.
    [401, "validation_error", "permanent"],
    [403, "restricted_api_key", "permanent"],
    [403, "suspended_api_key", "permanent"],
    [429, "rate_limit_exceeded", "transient"],
    [500, "application_error", "transient"],
  ] as const)("%i %s: throws, %s", async (status, name, kind) => {
    const api = await fake(() => resendError(status, name));
    const failure = await failureOf(check(api));
    expect(failure).toMatchObject({ kind, code: name, responseCode: status });
  });

  it("no answer in time, or no server: throws a transient failure", async () => {
    const api = await fake(() => ({ hang: true }));
    expect(await failureOf(check(api, newKey(), 300))).toMatchObject({
      kind: "transient",
      code: "ETIMEDOUT",
    });
    const nowhere = `http://127.0.0.1:${await closedPort()}`;
    expect(await failureOf(checkHttpMailKey({ apiKey: newKey(), baseUrl: nowhere }))).toMatchObject(
      { kind: "transient", code: "ECONNREFUSED" },
    );
  });
});

describe("classifyHttpMailResponse and classifyHttpMailFailure, alone", () => {
  it("statuses outside 4xx and 5xx are transient; 600 and above too", () => {
    expect(classifyHttpMailResponse(302, undefined)).toMatchObject({
      kind: "transient",
      code: "HTTP_302",
    });
    expect(classifyHttpMailResponse(600, undefined).kind).toBe("transient");
    expect(classifyHttpMailResponse(499, undefined).kind).toBe("permanent");
  });

  it("a time-out error is ETIMEDOUT, a fetch failure takes its cause's code, anything else is UNKNOWN", () => {
    expect(
      classifyHttpMailFailure(Object.assign(new Error("x"), { name: "TimeoutError" })),
    ).toMatchObject({ kind: "transient", code: "ETIMEDOUT" });
    expect(
      classifyHttpMailFailure(
        Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }),
      ),
    ).toMatchObject({ kind: "transient", code: "ENOTFOUND" });
    expect(classifyHttpMailFailure("a string")).toMatchObject({
      kind: "transient",
      code: "UNKNOWN",
    });
  });
});
