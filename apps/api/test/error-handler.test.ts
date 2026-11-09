import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildTestApp, SAME_ORIGIN } from "./support/test-app.js";
import { createLogCapture } from "./log-capture.js";

let app: FastifyInstance;

afterEach(async () => {
  await app.close();
});

// An error that carries exactly what must not reach a client: a file path, a credential in the
// message, and a secret property.
const SECRET_MESSAGE = `connection to db failed: password=${randomBytes(12).toString("hex")} at /srv/app/db.ts`;
function boom(): never {
  throw Object.assign(new Error(SECRET_MESSAGE), { token: randomBytes(8).toString("hex") });
}

function build() {
  const capture = createLogCapture();
  app = buildTestApp({ logLevel: "info", logStream: capture.stream });
  return capture;
}

describe("ADR 0007: the global error handler", () => {
  it("answers a thrown error with a generic 500 and no stack, message or internal detail", async () => {
    build();
    app.get("/boom", { config: { policy: "public" } }, async () => boom());

    const response = await app.inject({ method: "GET", url: "/boom" });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: { code: "internal_error", message: "Internal server error" },
      requestId: expect.any(String),
    });
    for (const leak of [
      "hunter2",
      "/srv/app",
      "db.ts",
      "connection to db",
      "tok-SECRET",
      "stack",
      "    at ",
    ]) {
      expect(response.body, `the response must not contain "${leak}"`).not.toContain(leak);
    }
  });

  it("writes the full error, with message and stack, to the server log, with its secret property redacted", async () => {
    const capture = build();
    app.get("/boom", { config: { policy: "public" } }, async () => boom());

    const response = await app.inject({ method: "GET", url: "/boom" });
    const requestId = (response.json() as { requestId: string }).requestId;

    const failed = capture.lines().find((line) => line["msg"] === "request failed");
    expect(failed, "a 'request failed' log line").toBeDefined();
    expect(failed).toMatchObject({ level: 50, reqId: requestId });
    const err = failed?.["err"] as Record<string, unknown>;
    expect(err["message"]).toBe(SECRET_MESSAGE);
    expect(err["stack"]).toEqual(expect.stringContaining("Error: connection to db failed"));
    expect(err["stack"]).toEqual(expect.stringContaining("error-handler.test"));
    expect(err["token"]).toBe("[REDACTED]");
    expect(capture.raw()).not.toContain("tok-SECRET");
  });

  it("keeps the status of a client error but never sends its own message", async () => {
    build();
    app.get("/forbidden", { config: { policy: "public" } }, async () => {
      throw Object.assign(new Error("user 42 may not read invoice 7 of org 9"), {
        statusCode: 403,
      });
    });

    const response = await app.inject({ method: "GET", url: "/forbidden" });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: "forbidden", message: "Forbidden" } });
    expect(response.body).not.toContain("invoice");
  });

  it("turns a 5xx status into a generic 500 and does not pass the status through", async () => {
    build();
    app.get("/unavailable", { config: { policy: "public" } }, async () => {
      throw Object.assign(new Error("redis at 10.0.0.5 is down"), { statusCode: 503 });
    });

    const response = await app.inject({ method: "GET", url: "/unavailable" });

    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("redis");
    expect(response.body).not.toContain("10.0.0.5");
  });

  it("answers malformed JSON with a generic 400, not the parser's message", async () => {
    build();
    app.post("/echo", { config: { policy: "public" } }, async (request) => request.body);

    const response = await app.inject({
      method: "POST",
      url: "/echo",
      headers: { ...SAME_ORIGIN, "content-type": "application/json" },
      payload: '{"broken": ',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: { code: "bad_request", message: "Bad request" },
      requestId: expect.any(String),
    });
  });

  it("answers an unknown route with the same generic body", async () => {
    build();
    const response = await app.inject({ method: "GET", url: "/no-such-route?token=abc" });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: { code: "not_found", message: "Not found" },
      requestId: expect.any(String),
    });
    expect(response.body).not.toContain("no-such-route");
  });
});
