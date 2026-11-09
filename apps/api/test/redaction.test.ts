import { randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildTestApp } from "./support/test-app.js";
import { createLoggerOptions } from "../src/logger.js";
import { createLogCapture } from "./log-capture.js";

// Generated on every run (CLAUDE.md rule 15, note N225): no source file holds a value that looks like a credential.
const SENTINEL_PASSWORD = randomBytes(12).toString("hex");
const SENTINEL_RESET_TOKEN = randomBytes(12).toString("hex");
const SENTINEL_CLIENT_SECRET = randomBytes(12).toString("hex");
const SENTINEL_API_KEY = randomBytes(12).toString("hex");
const SENTINEL_UPPER_PASSWORD = randomBytes(12).toString("hex");
const SENTINEL_ERROR_PASSWORD = randomBytes(12).toString("hex");
const SENTINEL_ERROR_TOKEN = randomBytes(12).toString("hex");
const SENTINEL_CYCLE_PASSWORD = randomBytes(12).toString("hex");

let app: FastifyInstance;

afterEach(async () => {
  await app.close();
});

const REDACTED = "[REDACTED]";

describe("ADR 0007: log redaction, through the real logger", () => {
  it("redacts authorization, cookie and set-cookie headers and keys named password, token or secret, at any depth", () => {
    const capture = createLogCapture();
    app = buildTestApp({ logLevel: "info", logStream: capture.stream });

    app.log.info(
      {
        headers: {
          Authorization: "Bearer abc123-LEAK",
          Cookie: "sid=cookie-LEAK",
          "Set-Cookie": "sid=setcookie-LEAK; HttpOnly",
          "x-request-id": "visible-request-id",
        },
        user: { name: "visible-name", password: SENTINEL_PASSWORD },
        deeply: {
          nested: [{ items: [{ resetToken: SENTINEL_RESET_TOKEN }] }],
          client_secret: SENTINEL_CLIENT_SECRET,
        },
        API_KEY_TOKEN: SENTINEL_API_KEY,
        PASSWORD: SENTINEL_UPPER_PASSWORD,
        status: "visible-status",
      },
      "something happened",
    );

    const raw = capture.raw();
    for (const leak of [
      "abc123-LEAK",
      "cookie-LEAK",
      "setcookie-LEAK",
      SENTINEL_PASSWORD,
      SENTINEL_RESET_TOKEN,
      SENTINEL_CLIENT_SECRET,
      SENTINEL_API_KEY,
      SENTINEL_UPPER_PASSWORD,
    ]) {
      expect(raw, `the log must not contain "${leak}"`).not.toContain(leak);
    }

    const line = capture.lines().find((l) => l["msg"] === "something happened")!;
    expect(line["headers"]).toEqual({
      Authorization: REDACTED,
      Cookie: REDACTED,
      "Set-Cookie": REDACTED,
      "x-request-id": "visible-request-id",
    });
    expect(line["user"]).toEqual({ name: "visible-name", password: REDACTED });
    expect(line["deeply"]).toEqual({
      nested: [{ items: [{ resetToken: REDACTED }] }],
      client_secret: REDACTED,
    });
    expect(line["API_KEY_TOKEN"]).toBe(REDACTED);
    expect(line["PASSWORD"]).toBe(REDACTED);
    // Everything else is left alone: redaction must not blank the log.
    expect(line["status"]).toBe("visible-status");
  });

  it("redacts the request and response headers that a serializer puts in the request log lines", async () => {
    // Fastify's default serializers log no headers. This app adds serializers that do, to prove the
    // path-based layer works on the lines Fastify itself writes for every request.
    const capture = createLogCapture();
    app = Fastify({
      logger: {
        ...createLoggerOptions("info", randomBytes(32).toString("base64url")),
        stream: capture.stream,
        serializers: {
          req: (request) => ({ method: request.method, headers: request.headers }),
          res: (reply) => ({ statusCode: reply.statusCode, headers: reply.getHeaders?.() ?? {} }),
        },
      },
    });
    app.get("/login", async (_request, reply) => {
      void reply.header("set-cookie", "sid=response-cookie-LEAK; HttpOnly");
      return { ok: true };
    });

    await app.inject({
      method: "GET",
      url: "/login",
      headers: {
        authorization: "Bearer request-auth-LEAK",
        cookie: "sid=request-cookie-LEAK",
        "x-trace": "visible-trace",
      },
    });

    const raw = capture.raw();
    for (const leak of ["request-auth-LEAK", "request-cookie-LEAK", "response-cookie-LEAK"]) {
      expect(raw, `the log must not contain "${leak}"`).not.toContain(leak);
    }
    const incoming = capture.lines().find((l) => l["msg"] === "incoming request")!;
    const completed = capture.lines().find((l) => l["msg"] === "request completed")!;
    const requestHeaders = (incoming["req"] as { headers: Record<string, unknown> }).headers;
    const responseHeaders = (completed["res"] as { headers: Record<string, unknown> }).headers;
    expect(requestHeaders["authorization"]).toBe(REDACTED);
    expect(requestHeaders["cookie"]).toBe(REDACTED);
    expect(requestHeaders["x-trace"]).toBe("visible-trace");
    expect(responseHeaders["set-cookie"]).toBe(REDACTED);
  });

  it("keeps a secret in a query string out of the request log lines", async () => {
    // Key-based redaction cannot see inside a URL, so the request serializer drops the query.
    const capture = createLogCapture();
    app = buildTestApp({ logLevel: "info", logStream: capture.stream });

    await app.inject({ method: "GET", url: "/health?token=abc123-QUERYLEAK&email=a%40b.example" });
    await app.inject({ method: "GET", url: "/no-such-route?reset=xyz789-QUERYLEAK" });

    const raw = capture.raw();
    expect(raw).not.toContain("QUERYLEAK");
    expect(raw).not.toContain("a%40b.example");
    const urls = capture
      .lines()
      .filter((line) => line["msg"] === "incoming request")
      .map((line) => (line["req"] as { url: string }).url);
    expect(urls).toEqual(["/health?[query omitted]", "/no-such-route?[query omitted]"]);
  });

  it("redacts a secret property on an error, and still logs its message and stack", () => {
    const capture = createLogCapture();
    app = buildTestApp({ logLevel: "info", logStream: capture.stream });
    const error = Object.assign(new Error("upstream call failed"), {
      config: { headers: { Authorization: "Bearer err-LEAK" }, password: SENTINEL_ERROR_PASSWORD },
      apiToken: SENTINEL_ERROR_TOKEN,
    });

    app.log.error({ err: error }, "call failed");

    expect(capture.raw()).not.toMatch(/err-LEAK/);
    expect(capture.raw()).not.toContain(SENTINEL_ERROR_PASSWORD);
    expect(capture.raw()).not.toContain(SENTINEL_ERROR_TOKEN);
    const err = capture.lines().find((l) => l["msg"] === "call failed")!["err"] as Record<
      string,
      unknown
    >;
    expect(err["message"]).toBe("upstream call failed");
    expect(err["stack"]).toEqual(expect.stringContaining("Error: upstream call failed"));
    expect(err["apiToken"]).toBe(REDACTED);
    expect(err["config"]).toEqual({ headers: { Authorization: REDACTED }, password: REDACTED });
  });

  it("logs an error's real class name as its type, not 'Object'", () => {
    class UpstreamError extends Error {}
    const capture = createLogCapture();
    app = buildTestApp({ logLevel: "info", logStream: capture.stream });

    app.log.error({ err: new TypeError("bad input") }, "a type error");
    app.log.error({ err: new UpstreamError("gateway said no") }, "a custom error");

    const types = capture
      .lines()
      .filter((line) => line["err"] !== undefined)
      .map((line) => (line["err"] as { type: string }).type);
    expect(types).toEqual(["TypeError", "UpstreamError"]);
  });

  it("does not crash on a circular object", () => {
    const capture = createLogCapture();
    app = buildTestApp({ logLevel: "info", logStream: capture.stream });
    const loop: Record<string, unknown> = { name: "loop", password: SENTINEL_CYCLE_PASSWORD };
    loop["self"] = loop;

    app.log.info({ loop }, "circular");

    expect(capture.raw()).not.toContain(SENTINEL_CYCLE_PASSWORD);
    expect(capture.lines().find((l) => l["msg"] === "circular")).toBeDefined();
  });
});

// Auth stop 3a, item 4 (note N206): `csrf`, `session` and `sid` are redaction keys. The values are made at run time, so no file
// holds a string that looks like a credential (CLAUDE.md rule 15, note N84), and each key has its own test, so removing one
// pattern from packages/core/src/logging/redact.ts fails exactly the test of that key.
describe("auth stop 3a: csrf, session and sid are redacted through the real logger", () => {
  const sentinel = (label: string) => `${label}-${randomBytes(12).toString("hex")}`;

  function logAndRead(fields: Record<string, unknown>) {
    const capture = createLogCapture();
    app = buildTestApp({ logLevel: "info", logStream: capture.stream });
    app.log.info(fields, "auth fields");
    return { raw: capture.raw(), line: capture.lines().find((l) => l["msg"] === "auth fields")! };
  }

  it("redacts a field named csrf, at any depth and in any spelling", () => {
    const [a, b, c, d] = ["a", "b", "c", "d"].map(sentinel) as [string, string, string, string];
    const { raw, line } = logAndRead({
      csrf: a,
      nested: { deeper: [{ csrfValue: b }] },
      headers: { "x-csrf-token": c },
      CSRF_COOKIE: d,
    });
    for (const value of [a, b, c, d]) expect(raw).not.toContain(value);
    expect(line["csrf"]).toBe(REDACTED);
    expect(line["headers"]).toEqual({ "x-csrf-token": REDACTED });
    expect(line["CSRF_COOKIE"]).toBe(REDACTED);
  });

  it("redacts a field named session, at any depth and in any spelling", () => {
    const [a, b, c, d] = ["a", "b", "c", "d"].map(sentinel) as [string, string, string, string];
    const { raw, line } = logAndRead({
      session: a,
      nested: { sessionId: b },
      sessions: [{ value: c }],
      user_session: d,
    });
    for (const value of [a, b, c, d]) expect(raw).not.toContain(value);
    expect(line["session"]).toBe(REDACTED);
    expect(line["sessions"]).toBe(REDACTED);
    expect(line["user_session"]).toBe(REDACTED);
  });

  it("redacts a field named sid, at any depth and in any spelling", () => {
    const [a, b, c] = ["a", "b", "c"].map(sentinel) as [string, string, string];
    const { raw, line } = logAndRead({ sid: a, nested: { cookieSid: b }, SID: c });
    for (const value of [a, b, c]) expect(raw).not.toContain(value);
    expect(line["sid"]).toBe(REDACTED);
    expect(line["SID"]).toBe(REDACTED);
  });

  it("control: a key that only contains sid or session is not redacted, so the log is not blanked", () => {
    const visible = sentinel("visible");
    const { line } = logAndRead({ side: visible, inside: visible, sessionless: visible });
    expect(line["side"]).toBe(visible);
    expect(line["inside"]).toBe(visible);
    expect(line["sessionless"]).toBe(visible);
  });

  it("redacts them on an error's own properties too", () => {
    const [a, b, c] = ["a", "b", "c"].map(sentinel) as [string, string, string];
    const capture = createLogCapture();
    app = buildTestApp({ logLevel: "info", logStream: capture.stream });
    app.log.error(
      { err: Object.assign(new Error("failed"), { csrf: a, session: b, sid: c }) },
      "boom",
    );
    for (const value of [a, b, c]) expect(capture.raw()).not.toContain(value);
  });
});

describe("auth stop 4: the rate limiter's key is redacted through the real logger (note N218)", () => {
  it("under its variable name and its other spellings", () => {
    const value = `rl-${randomBytes(12).toString("hex")}`;
    const capture = createLogCapture();
    app = buildTestApp({ logLevel: "info", logStream: capture.stream });
    app.log.info(
      { RATE_LIMIT_KEY_SECRET: value, rateLimitKey: value, RATE_LIMIT_KEY: value },
      "rl key",
    );
    expect(capture.raw()).toContain("rl key");
    expect(capture.raw()).not.toContain(value);
  });
});
