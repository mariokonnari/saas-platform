import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import { createServer as createHttpsServer } from "node:https";

// A fake of the mail provider's HTTP API for `pnpm image` (going-public stop 7, the owner's Q1 = A: production accepts the http transport
// only, so the image check can no longer send through Mailpit). The check runs this file's compiled output with the image's own Node, in a
// throwaway container on the check's network (alias `mail`), with the run's certificate for `mail`, so the worker in the app container
// reaches it over HTTPS and verifies its certificate against the run's CA, exactly as it will verify Resend's against Node's own store.
//
// It answers the way Resend did on 2026-12-08 (N440): GET /domains 401 `restricted_api_key` for the right key (a key limited to sending)
// and 400 `validation_error` for any other; POST /emails 200 with an id, the same id again for a repeated Idempotency-Key; no
// User-Agent 403. On a second, plain-HTTP port, GET /received lists what was accepted, for the check to read from the host. It prints
// no key and no message body.

const PORT_HTTPS = 8443;
const PORT_LIST = 8025;

const key = process.env["MAIL_API_KEY"] ?? "";
if (key === "") {
  console.error("fake-mail-api: MAIL_API_KEY is required");
  process.exit(78);
}

interface Received {
  from: unknown;
  to: unknown;
  subject: unknown;
  messageIdHeader: unknown;
  idempotencyKey: string | undefined;
  userAgent: string | undefined;
}

const received: Received[] = [];
const ids = new Map<string, string>();

const readBody = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

const error = (status: number, name: string) => ({
  status,
  body: { statusCode: status, name, message: "fake-mail-api" },
});

async function answer(request: IncomingMessage): Promise<{ status: number; body: unknown }> {
  const body = await readBody(request);
  if (request.headers["user-agent"] === undefined) return error(403, "missing_user_agent");
  const authorization = request.headers["authorization"];
  const route = `${request.method ?? ""} ${request.url ?? ""}`;
  if (authorization === undefined) return error(401, "missing_api_key");
  if (authorization !== `Bearer ${key}`) {
    return route === "POST /emails"
      ? error(401, "validation_error")
      : error(400, "validation_error");
  }
  if (route === "GET /domains") return error(401, "restricted_api_key");
  if (route !== "POST /emails") return error(404, "not_found");

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return error(422, "invalid_parameter");
  }
  if (
    parsed["from"] === undefined ||
    parsed["to"] === undefined ||
    parsed["subject"] === undefined
  ) {
    return error(422, "missing_required_field");
  }
  const idempotencyKey = request.headers["idempotency-key"];
  const keyText = typeof idempotencyKey === "string" ? idempotencyKey : undefined;
  const earlier = keyText === undefined ? undefined : ids.get(keyText);
  if (earlier !== undefined) return { status: 200, body: { id: earlier } };
  const id = randomUUID();
  if (keyText !== undefined) ids.set(keyText, id);
  const headers = parsed["headers"];
  received.push({
    from: parsed["from"],
    to: parsed["to"],
    subject: parsed["subject"],
    messageIdHeader:
      typeof headers === "object" && headers !== null
        ? (headers as Record<string, unknown>)["Message-ID"]
        : undefined,
    idempotencyKey: keyText,
    userAgent: request.headers["user-agent"],
  });
  return { status: 200, body: { id } };
}

const api = createHttpsServer(
  { cert: readFileSync("/certs/mail.pem"), key: readFileSync("/certs/mail.key") },
  (request, response) => {
    void answer(request).then(({ status, body }) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    });
  },
);

const list = createHttpServer((request, response) => {
  const found = request.method === "GET" && request.url === "/received";
  response.writeHead(found ? 200 : 404, { "Content-Type": "application/json" });
  response.end(JSON.stringify(found ? received : { error: "not found" }));
});

api.listen(PORT_HTTPS, "0.0.0.0", () => {
  list.listen(PORT_LIST, "0.0.0.0", () => {
    console.log(`fake-mail-api: listening on ${PORT_HTTPS} (https) and ${PORT_LIST} (list)`);
  });
});
