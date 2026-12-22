import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { withUnscoped, type Database } from "../../src/index.js";
import type { CloneDatabase, trackClones } from "./harness.js";
import { buildProblems } from "./ops-cli.js";

// Test support: the real API as a child process, reached over real HTTP (auth stop 3b; the owner's decision, note N214). apps/api cannot
// import this harness or `pg`, so its database tests live here and run the compiled program `apps/api/dist/test/support/session-test-server.js`:
// one process per test FILE, its log lines kept and printed only when a test fails. Like `runWorker`, it refuses a stale build.
//
// Every cookie and token is made from random bytes at run time (CLAUDE.md rule 15), and the digest is computed HERE, independently of
// the API, so a test notices when the API hashes differently.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const ENTRY = path.join(
  repoRoot,
  "apps",
  "api",
  "dist",
  "test",
  "support",
  "session-test-server.js",
);
const TSCONFIG = path.join(repoRoot, "apps", "api", "tsconfig.json");

export const API_ORIGIN = "http://app.example.test";
export const COOKIE_NAME = "__Host-sid";
/** The connections of the child's pool. Its budget adds one for the job sender, which opens on the first enqueue. */
export const API_POOL = 4;

const CREDENTIAL_VARIABLES = [
  "ADMIN_DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "ERASURE_DATABASE_URL",
];

export interface ApiResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  /** The body with its `requestId` removed, so two answers can be compared. */
  comparable(): unknown;
}

export interface ApiServer {
  request(
    method: string,
    url: string,
    options?: { headers?: Record<string, string>; body?: string },
  ): Promise<ApiResponse>;
  /** Every line the child has written so far. */
  logs(): string;
  /**
   * Has the child log a line with a fresh marker and waits until it has arrived. A log line reaches this process through a pipe and can
   * arrive after the HTTP response, so a test that asserts on the log calls this first: the stream is ordered, so everything the child
   * wrote before the marker has arrived too. Without it, "the secret is not in the log" could pass by reading too early.
   */
  flushLogs(): Promise<void>;
  stop(): Promise<void>;
  /** The key this child's limiter hashes with, so a test can recompute what the table should hold. */
  rateLimitKey: string;
  /** The child's port on 127.0.0.1, for a test that writes the request itself on a raw socket. */
  port: number;
}

export async function startApiServer(
  clones: ReturnType<typeof trackClones>,
  clone: CloneDatabase,
  options: {
    trustedProxyHops?: number;
    /** Another runtime connection string for the child, e.g. a statement counter in front of the clone (statement-counter.ts). */
    runtimeUrl?: string;
    /** DEMO_ENABLED for the child (going-public stop 6.2). Absent: the default, off. */
    demo?: boolean;
    /** The storage fuse's reading in the child: a size in bytes, or "fail". Absent: the real reading of the clone. */
    demoStorage?: number | "fail";
  } = {},
): Promise<ApiServer> {
  if (!existsSync(ENTRY)) throw new Error("apps/api is not built. Run `pnpm build` from the root.");
  const problems = buildProblems(TSCONFIG);
  if (problems.length > 0) throw new Error(`apps/api is out of date: ${problems.join("; ")}`);

  const give = clones.reserve(API_POOL + 1, "the API child process and its job sender");
  const rateLimitKey = randomBytes(32).toString("base64url");
  const env: Record<string, string | undefined> = { ...process.env, NO_COLOR: "1" };
  for (const name of [...CREDENTIAL_VARIABLES, "DEMO_ENABLED", "TEST_DEMO_STORAGE"])
    delete env[name];
  Object.assign(env, {
    NODE_ENV: "test",
    LOG_LEVEL: "trace",
    RUNTIME_DATABASE_URL: options.runtimeUrl ?? clone.url.runtime,
    APP_BASE_URL: API_ORIGIN,
    RATE_LIMIT_KEY_SECRET: rateLimitKey,
    ...(options.trustedProxyHops === undefined
      ? {}
      : { TRUSTED_PROXY_HOPS: String(options.trustedProxyHops) }),
    TEST_SERVER_POOL_MAX: String(API_POOL),
    ...(options.demo === undefined ? {} : { DEMO_ENABLED: String(options.demo) }),
    ...(options.demoStorage === undefined
      ? {}
      : { TEST_DEMO_STORAGE: String(options.demoStorage) }),
  });
  const child = spawn(process.execPath, [ENTRY], {
    cwd: repoRoot,
    env: env as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`the API did not start; output: ${output.slice(-800)}`)),
      30_000,
    );
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      const match = /"testServerPort":(\d+)/.exec(output);
      if (match !== null) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      reject(new Error(`the API exited with ${code}; output: ${output.slice(-800)}`));
    });
  });

  let markers = 0;
  const server: ApiServer = {
    rateLimitKey,
    port,
    logs: () => output,
    async flushLogs() {
      markers += 1;
      const marker = `log-marker-${markers}-${randomBytes(6).toString("hex")}`;
      await server.request("POST", "/test/log", {
        headers: { origin: API_ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ marker }),
      });
      for (let waited = 0; !output.includes(marker); waited += 1) {
        if (waited >= 500) throw new Error("the marker line never reached the log");
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
    },
    request(method, url, options = {}) {
      return new Promise((resolve, reject) => {
        const body = options.body;
        const request = http.request(
          {
            host: "127.0.0.1",
            port,
            method,
            path: url,
            // `agent: false`, so a request is one connection and nothing is shared between tests.
            agent: false,
            headers: {
              ...options.headers,
              ...(body === undefined ? {} : { "content-length": String(Buffer.byteLength(body)) }),
            },
          },
          (response) => {
            const chunks: Buffer[] = [];
            response.on("data", (chunk: Buffer) => chunks.push(chunk));
            response.on("end", () => {
              const text = Buffer.concat(chunks).toString();
              resolve({
                status: response.statusCode ?? 0,
                headers: response.headers,
                body: text,
                comparable() {
                  const parsed = JSON.parse(text) as Record<string, unknown>;
                  delete parsed["requestId"];
                  return parsed;
                },
              });
            });
          },
        );
        request.on("error", reject);
        if (body !== undefined) request.write(body);
        request.end();
      });
    },
    stop() {
      return new Promise<void>((resolve) => {
        child.removeAllListeners("close");
        child.once("close", () => {
          give();
          resolve();
        });
        child.kill("SIGKILL");
      });
    },
  };
  return server;
}

export const rawSessionId = (): string => randomBytes(32).toString("base64url");
export const csrfToken = (): string => randomBytes(32).toString("base64url");
export const digestOf = (rawId: string): Buffer => createHash("sha256").update(rawId).digest();
export const cookieFor = (rawId: string): string => `${COOKIE_NAME}=${rawId}`;

/** A session made through the data layer, as the runtime role, with the ADR's lifetimes. */
export async function sessionFor(
  database: Database,
  userId: string,
): Promise<{ rawId: string; token: string; cookie: string; idHash: Buffer }> {
  const rawId = rawSessionId();
  const token = csrfToken();
  const idHash = digestOf(rawId);
  await withUnscoped(database, (scope) =>
    scope.sessions.create({
      idHash,
      userId,
      csrfToken: token,
      idleSeconds: 7 * 24 * 3600,
      absoluteSeconds: 30 * 24 * 3600,
    }),
  );
  return { rawId, token, idHash, cookie: cookieFor(rawId) };
}

/** A fingerprint of every row of every table of the public schema, read as the migration role. Equal means nothing changed. */
export async function fingerprint(owner: pg.Client): Promise<Record<string, string>> {
  const tables = await owner.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
  );
  const result: Record<string, string> = {};
  for (const { tablename } of tables.rows) {
    const { rows } = await owner.query<{ digest: string | null }>(
      `SELECT md5(string_agg(t::text, '|' ORDER BY t::text)) AS digest FROM public.${JSON.stringify(tablename)} t`,
    );
    result[tablename] = rows[0]!.digest ?? "empty";
  }
  return result;
}

/**
 * Runs a test of the limiter so that a wall-clock window boundary cannot decide it (note N220). A fixed window turns over at fixed times,
 * and hits on both sides of one count in two windows, so a test can fail for no reason but the moment it ran. There is no sleep and no
 * blanket retry: a failure is repeated ONCE, and only when the table proves that one key has counters in two windows. Any other failure,
 * and a second failure, is the test's result.
 */
export async function withinOneWindow(owner: pg.Client, test: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    await owner.query("DELETE FROM rate_limits");
    try {
      await test();
      return;
    } catch (error) {
      const { rows } = await owner.query(
        "SELECT 1 FROM rate_limits GROUP BY bucket, key_hash HAVING count(*) > 1 LIMIT 1",
      );
      if (rows.length === 0 || attempt >= 2) throw error;
    }
  }
}
