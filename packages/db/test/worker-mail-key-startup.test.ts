import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, inject, it } from "vitest";
import { withUnscoped } from "../src/index.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { openDatabase } from "./support/seed.js";
import { runWorker, type WorkerRun } from "./support/worker-process.js";

// The worker's mail key check at start (going-public stop 7, notes N440 and N441; the required test of ADR 0016's amendment of
// 2026-12-04: "a wrong API key exits 69 and takes no job"). The REAL compiled worker, apps/worker/dist/src/main.js, is started with
// MAIL_TRANSPORT=http against a clone and a FAKE of the provider's API on a loopback port, which answers GET /domains the way Resend
// answered it on 2026-12-08 (N440): 401 `restricted_api_key` for a key limited to sending, 400 `validation_error` for a wrong key, 200 for
// a full-access key. No case reaches the network, and every key is made at run time (CLAUDE.md rule 15).
//
// An email.send job is queued before each run: a worker that is refused must leave it untouched, which is "takes no job" shown on the
// queue itself, not only by the missing "worker started" line. The exit codes are written out (packages/db may not import @saas/core).

const EXIT_CONFIG = 78;
const EXIT_UNAVAILABLE = 69;
const SLOW = { timeout: 120_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
let shared: CloneDatabase | undefined;
const clone = async () => (shared ??= await clones.create());

afterAll(async () => {
  await clones.finish();
}, SLOW.timeout);

interface Seen {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
}

/** A fake of the provider's API that answers GET /domains with `status` and `name`, and anything else with 404. */
async function fakeApi(
  status: number,
  name?: string,
): Promise<{ url: string; seen: Seen[]; close(): Promise<void> }> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    seen.push({ method: request.method ?? "", path: request.url ?? "", headers: request.headers });
    request.resume();
    request.on("end", () => {
      const domains = request.method === "GET" && request.url === "/domains";
      const code = domains ? status : 404;
      const body =
        domains && name !== undefined
          ? { statusCode: code, name, message: "a provider message" }
          : { data: [] };
      response.writeHead(code, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const newKey = () => `re_${randomBytes(24).toString("base64url")}`;

/** Queues one email.send job for a user id nobody has, as the API would, and returns that id. */
async function queueJob(target: CloneDatabase): Promise<string> {
  const userId = randomUUID();
  const app = openDatabase(clones, target, 1);
  try {
    await withUnscoped(app.database, (scope) =>
      scope.jobs.enqueue("email.send", { userId, template: "test-email" }),
    );
  } finally {
    await app.close();
  }
  return userId;
}

/** The state of that job in pg-boss's table, read as the migration role (the table's owner). */
async function jobState(target: CloneDatabase, userId: string): Promise<string | undefined> {
  const client = await target.connect("migration");
  try {
    const result = await client.query<{ state: string }>(
      "SELECT state FROM pgboss.job WHERE name = 'email.send' AND data->>'userId' = $1",
      [userId],
    );
    return result.rows[0]?.state;
  } finally {
    await client.end();
  }
}

const start = async (target: CloneDatabase, apiUrl: string, apiKey: string, stopWhen?: string) =>
  runWorker(
    {
      LOG_LEVEL: "info",
      SHUTDOWN_TIMEOUT_MS: "5000",
      RUNTIME_DATABASE_URL: target.url.runtime,
      APP_BASE_URL: "http://127.0.0.1:5180",
      MAIL_TRANSPORT: "http",
      MAIL_API_URL: apiUrl,
      MAIL_API_KEY: apiKey,
      MAIL_FROM: "onboarding@resend.dev",
    },
    stopWhen === undefined ? {} : { stopWhen },
  );

const messages = (run: WorkerRun) => run.log.map((line) => line["msg"]);
const requestsOf = (seen: Seen[]) => seen.map((request) => `${request.method} ${request.path}`);

/** Nothing the process wrote holds the key, the database URL or its password. */
function expectNoSecret(run: WorkerRun, key: string, target: CloneDatabase) {
  const output = run.stdout + run.stderr;
  expect(output).not.toContain(key);
  expect(output).not.toContain(target.url.runtime);
  expect(output).not.toContain(new URL(target.url.runtime).password);
}

describe("the compiled worker's mail key check at start (MAIL_TRANSPORT=http)", () => {
  it(
    "CONTROL: a key limited to sending (401 restricted_api_key): the worker starts after one GET /domains with the key, and TAKES the queued job",
    async () => {
      const target = await clone();
      const userId = await queueJob(target);
      expect(await jobState(target, userId)).toBe("created");
      const api = await fakeApi(401, "restricted_api_key");
      const key = newKey();
      try {
        // The user does not exist, so the handler sends nothing and logs this line: the job was taken (the negative cases below then
        // show something real when the job stays "created").
        const run = await start(target, api.url, key, "email recipient no longer exists");
        expect(messages(run)).toContain("worker started");
        expect(messages(run)).toContain("email recipient no longer exists");
        // The start's phases, in order, the mail key's included (stop 4, the owner's refinement 3).
        expect(
          run.log.filter((line) => line["msg"] === "startup phase").map((line) => line["phase"]),
        ).toEqual(["built", "database-identity-checked", "mail-key-checked", "started"]);
        expect(messages(run)).not.toContain("worker failed to start");
        expect(run.signal).toBe("SIGKILL");
        expect(await jobState(target, userId)).not.toBe("created");
        expect(requestsOf(api.seen)).not.toContain("POST /emails");
        expect(requestsOf(api.seen)[0]).toBe("GET /domains");
        expect(api.seen[0]!.headers["authorization"]).toBe(`Bearer ${key}`);
        expectNoSecret(run, key, target);
      } finally {
        await api.close();
      }
    },
    SLOW.timeout,
  );

  it(
    "a wrong key (400 validation_error): exit 69, 'worker failed to start', no email sent and the queued job untouched",
    async () => {
      const target = await clone();
      const userId = await queueJob(target);
      expect(await jobState(target, userId)).toBe("created");
      const api = await fakeApi(400, "validation_error");
      const key = newKey();
      try {
        const run = await start(target, api.url, key);
        expect(run.code).toBe(EXIT_UNAVAILABLE);
        expect(messages(run)).not.toContain("worker started");
        expect(run.log.find((line) => line["msg"] === "worker failed to start")).toMatchObject({
          level: 50,
          errorClass: "MailerError",
          errorCode: "validation_error",
          responseCode: 400,
          variable: "MAIL_API_KEY",
          check: "mail-key",
          cause: "http",
          attempts: 1,
        });
        // Only the check reached the API, ONCE: an HTTP answer is never tried again (stop 4, the owner's refinement 2), and nothing was
        // sent.
        expect(requestsOf(api.seen)).toEqual(["GET /domains"]);
        expect(messages(run)).not.toContain("startup check failed, trying again");
        expect(await jobState(target, userId)).toBe("created");
        expectNoSecret(run, key, target);
      } finally {
        await api.close();
      }
    },
    SLOW.timeout,
  );

  it(
    "a key that can do more than send (200): exit 78, naming MAIL_API_KEY, and the queued job untouched",
    async () => {
      const target = await clone();
      const userId = await queueJob(target);
      const api = await fakeApi(200);
      const key = newKey();
      try {
        const run = await start(target, api.url, key);
        expect(run.code).toBe(EXIT_CONFIG);
        expect(messages(run)).not.toContain("worker started");
        expect(
          run.log.find((line) =>
            String(line["msg"]).startsWith("MAIL_API_KEY can do more than send email"),
          ),
        ).toMatchObject({ level: 50, variable: "MAIL_API_KEY" });
        expect(requestsOf(api.seen)).toEqual(["GET /domains"]);
        expect(await jobState(target, userId)).toBe("created");
        expectNoSecret(run, key, target);
      } finally {
        await api.close();
      }
    },
    SLOW.timeout,
  );

  it(
    "the provider cannot be reached: exit 69 with the connection's code, not the 78 of a refusal",
    async () => {
      const target = await clone();
      const api = await fakeApi(401, "restricted_api_key");
      const url = api.url;
      await api.close();
      const key = newKey();
      const run = await start(target, url, key);
      expect(run.code).toBe(EXIT_UNAVAILABLE);
      expect(run.log.find((line) => line["msg"] === "worker failed to start")).toMatchObject({
        errorClass: "MailerError",
        errorCode: "ECONNREFUSED",
        variable: "MAIL_API_KEY",
        check: "mail-key",
        cause: "refused",
        attempts: 4,
      });
      // A network failure: tried four times within MAIL_KEY_RETRY (stop 4, the owner's refinement 2), one warn line before each retry.
      expect(
        run.log.filter(
          (line) =>
            line["msg"] === "startup check failed, trying again" && line["check"] === "mail-key",
        ),
      ).toHaveLength(3);
      expectNoSecret(run, key, target);
    },
    SLOW.timeout,
  );

  it(
    "no key at all: exit 78 from the environment check, before any logger or request, naming MAIL_API_KEY",
    async () => {
      const target = await clone();
      const api = await fakeApi(401, "restricted_api_key");
      try {
        const run = await runWorker({
          LOG_LEVEL: "info",
          RUNTIME_DATABASE_URL: target.url.runtime,
          APP_BASE_URL: "http://127.0.0.1:5180",
          MAIL_TRANSPORT: "http",
          MAIL_API_URL: api.url,
          MAIL_FROM: "onboarding@resend.dev",
        });
        expect(run.code).toBe(EXIT_CONFIG);
        expect(run.stderr).toContain("MAIL_API_KEY: is required when MAIL_TRANSPORT is http");
        expect(run.log).toEqual([]);
        expect(api.seen).toEqual([]);
      } finally {
        await api.close();
      }
    },
    SLOW.timeout,
  );
});
