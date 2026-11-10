import nodeCrypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { checkPassword, warmUpPasswords } from "@saas/core";
import { createDatabase } from "@saas/db";
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { buildApp } from "../../src/app.js";
import { issueSession, setSessionCookie } from "../../src/auth/session.js";
import { appOriginFrom, loadProcessEnv, sessionSettingsFrom } from "../../src/env.js";
import { routeTable } from "../../src/route-policy.js";

// The real app with a few test-only routes, run as a child process by packages/db/test (the owner's decision, note N214). The database
// harness and `pg` cannot be imported from apps/api, so the tests live where the harness is and talk to this program over real HTTP,
// one process per test FILE. It is the same `buildApp` as production, reached through the seam `buildApp({ plugins })`, which
// `tools/test/api-wiring.test.ts` proves production cannot use.

const env = loadProcessEnv();
const session = sessionSettingsFrom(env);
const database = createDatabase({
  connectionString: env.RUNTIME_DATABASE_URL,
  max: Number(process.env["TEST_SERVER_POOL_MAX"]),
  onError: () => undefined,
});

let limitedRuns = 0;

// The real derivation, counted and able to be held (auth stop 5a). `syncBuiltinESMExports` updates the live binding that the password module
// imported, so no seam exists in production code and the production path is the one that is counted: "exactly one verification on every
// login path" is read here, never measured by time (ADR 0013). Holding the callbacks fills the gate for the 503 test.
let derivations = 0;
let holding = false;
const held: (() => void)[] = [];
const realArgon2 = nodeCrypto.argon2;
nodeCrypto.argon2 = ((...args: Parameters<typeof realArgon2>) => {
  derivations += 1;
  if (holding) held.push(() => realArgon2(...args));
  else realArgon2(...args);
}) as typeof realArgon2;
syncBuiltinESMExports();
const fillers: Promise<unknown>[] = [];
// Generated on every run (CLAUDE.md rule 15, note N225). Its value does not matter: the derivation it starts is what fills the gate.
const fillerInput = nodeCrypto.randomBytes(12).toString("hex");

const testRoutes: FastifyPluginAsync = async (scope) => {
  // The rate limiter on test-only routes (auth stop 4): the real routes attach it in stop 5.
  scope.post(
    "/test/limited/login",
    { config: { policy: "public", rateLimit: ["login-address", "login-account"] } },
    async () => {
      limitedRuns += 1;
      return { ran: true };
    },
  );
  scope.post(
    "/test/limited/sign-up",
    { config: { policy: "public", rateLimit: ["sign-up-address", "sign-up-account"] } },
    async () => ({ ran: true }),
  );
  scope.post(
    "/test/limited/fail",
    { config: { policy: "public", rateLimit: ["forgot-address", "forgot-account"] } },
    async () => {
      throw new Error("a handler that fails");
    },
  );
  scope.get("/test/limited/runs", { config: { policy: "public" } }, async () => ({
    runs: limitedRuns,
  }));
  // The one route that makes a real session through the real code, so the test can read the real Set-Cookie.
  scope.post<{ Body: { userId: string } }>(
    "/test/session",
    { config: { policy: "public" } },
    async (request, reply) => {
      const issued = await issueSession(database, request.body.userId, session);
      setSessionCookie(reply, issued.rawId, session);
      return { csrfToken: issued.csrfToken };
    },
  );
  scope.route({
    method: ["POST", "PUT", "PATCH", "DELETE"],
    url: "/test/guarded",
    config: { policy: "session" },
    handler: async (request) => ({ userId: request.identity?.userId }),
  });
  scope.post("/test/public", { config: { policy: "public" } }, async () => ({ reached: true }));
  scope.get("/test/derivations", { config: { policy: "public" } }, async () => ({ derivations }));
  // Fills the password gate with derivations that wait: two running and 32 queued (the constants of packages/core).
  scope.post("/test/gate/fill", { config: { policy: "public" } }, async () => {
    holding = true;
    for (let filled = 0; filled < 34; filled += 1) {
      fillers.push(checkPassword(fillerInput, null).catch(() => undefined));
    }
    return { filled: fillers.length };
  });
  scope.post("/test/gate/release", { config: { policy: "public" } }, async () => {
    holding = false;
    for (const run of held.splice(0)) run();
    // The derivations start again and finish; nothing new is held. Waiting for every filler is what empties the gate's queue.
    await Promise.all(fillers.splice(0));
    return { released: true };
  });
  // Stop 5b: the forced interleavings of change password (note N226, decision (8)). `hold` makes every new derivation wait, `held` says how
  // many wait, and `release-last` runs only the most recent one, so a test can let a reset (whose derivation came second) finish while a
  // change password still waits in its check of the current password. `release` above then lets the rest go.
  scope.post("/test/gate/hold", { config: { policy: "public" } }, async () => {
    holding = true;
    return { holding };
  });
  scope.get("/test/gate/held", { config: { policy: "public" } }, async () => ({
    held: held.length,
  }));
  scope.post("/test/gate/release-last", { config: { policy: "public" } }, async () => {
    const last = held.pop();
    last?.();
    return { released: last === undefined ? 0 : 1 };
  });
  scope.get("/test/routes", { config: { policy: "public" } }, async () => routeTable(root));
  // Whatever the real logger does with these names, the test reads it from this process's standard output.
  scope.post<{ Body: Record<string, string> }>(
    "/test/log",
    { config: { policy: "public" } },
    async (request) => {
      request.log.info({ ...request.body }, "test log fields");
      return { logged: true };
    },
  );
};

const root: FastifyInstance = buildApp({
  logLevel: env.LOG_LEVEL,
  trustProxyHops: env.TRUSTED_PROXY_HOPS,
  database,
  session,
  appOrigin: appOriginFrom(env),
  rateLimitKey: env.RATE_LIMIT_KEY_SECRET,
  plugins: [testRoutes],
});

// As main.ts does before it listens, so the first unknown-account login costs what the others cost.
await warmUpPasswords();
await root.listen({ host: "127.0.0.1", port: 0 });
const address = root.server.address();
if (address === null || typeof address === "string") throw new Error("no port");
process.stdout.write(`${JSON.stringify({ testServerPort: address.port })}\n`);
