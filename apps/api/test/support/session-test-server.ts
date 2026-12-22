import nodeCrypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { checkPassword, warmUpPasswords } from "@saas/core";
import { createDatabase, withOrganization } from "@saas/db";
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { buildApp } from "../../src/app.js";
import { issueSession, setSessionCookie } from "../../src/auth/session.js";
import { appOriginFrom, loadProcessEnv, sessionSettingsFrom } from "../../src/env.js";
import { authorizeOwnedResource } from "../../src/organizations/membership-hook.js";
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
  // OUTSIDE the organization group (the control of the retired spike S9, authorization foundation stop 4, brief note N316): a
  // session route that answers with whatever organization it can see. The group decorates `organization` and adds its hook in
  // its own scope only, so here nothing runs the membership check and nothing is visible.
  scope.get("/test/outside-group", { config: { policy: "session" } }, async (request) => ({
    organization: request.organization ?? null,
  }));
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
  // A SECOND list of the routes, kept by this program's own `onRoute` hook (below), not by the registry: the generated leak
  // test of stop 3 compares the two, so a route the registry's table failed to list cannot escape the attacks.
  scope.get("/test/fastify-routes", { config: { policy: "public" } }, async () => fastifyRoutes);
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

// Test-only organization routes (authorization foundation stop 2), registered INSIDE the real organization group through the
// seam `organizationPlugins`, so the real membership hook, the real permission check and the real ownership guard run on them.
// Each answers with what the hook put on the request, so a test sees the context the handler would get.
const organizationTestRoutes: FastifyPluginAsync = async (group) => {
  const context = (request: { organization: unknown }) => ({ organization: request.organization });
  // audit:read: owners and admins only, so members and viewers are the 403 case.
  group.get(
    "/test/audit",
    { config: { policy: "organization", permission: "audit:read" } },
    async (r) => context(r),
  );
  group.post(
    "/test/audit",
    { config: { policy: "organization", permission: "audit:read" } },
    async (r) => ({
      ...context(r),
      body: r.body,
    }),
  );
  // Stop 3: the CONTROL of "the read has committed before the answer is sent". The same read as the real audit route, but it
  // answers from INSIDE its transaction, so a test that holds the COMMIT on the wire sees this answer arrive anyway.
  group.get(
    "/test/answer-before-commit",
    { config: { policy: "organization", permission: "audit:read" } },
    async (request, reply) => {
      const organization = request.organization;
      if (organization === null) throw new Error("no context");
      await withOrganization(database, organization, async (scope) => {
        const page = await scope.audit.list({ limit: 1 });
        void reply.send({ events: page.events.length });
      });
      return reply;
    },
  );
  // member:read: every role.
  group.get(
    "/test/members",
    { config: { policy: "organization", permission: "member:read" } },
    async (r) => ({
      ...context(r),
      frozen: Object.isFrozen(r.organization),
    }),
  );
  // project:create: owners, admins and members; a viewer is refused. The body comes back as the handler parsed it.
  group.post(
    "/test/echo",
    { config: { policy: "organization", permission: "project:create" } },
    async (r) => ({
      body: r.body,
    }),
  );
  // An own-scoped route (decision D5): the "resource" is named by the path, as a loaded row's creator would be.
  group.get<{ Params: { creatorId: string } }>(
    "/test/owned/:creatorId",
    { config: { policy: "organization", permission: "project:update:own", ownership: "resource" } },
    async (request, reply) =>
      authorizeOwnedResource(request, { createdByUserId: request.params.creatorId })
        ? { allowed: true }
        : reply
            .code(403)
            .send({ error: { code: "forbidden", message: "Forbidden" }, requestId: request.id }),
  );
  // The same declaration, with a handler that FORGETS the resource check: the ownership guard must turn its 200 into a 500.
  group.get(
    "/test/owned-forgetful",
    { config: { policy: "organization", permission: "project:update:own", ownership: "resource" } },
    async () => ({ allowed: true }),
  );
  // Decision D2, made deterministic at the owner's approval of stop 2 (note N308): a nested scope's own `preParsing` hook runs
  // AFTER the group's membership hook (Fastify runs a parent's hooks first), receives the stream that hook handed on, and
  // records its state before anything else touches it: never put in flowing mode (`readableFlowing` still null: no resume,
  // pipe or "data" listener), never read from (`readableDidRead` false), and no listener attached. The second route adds a
  // hook BEFORE the probe that resumes the stream: the control that shows the probe can see a touch.
  const streamStates = new WeakMap<object, unknown>();
  const probe = async (request: object, _reply: unknown, payload: NodeJS.ReadableStream) => {
    const stream = payload as NodeJS.ReadableStream & {
      readableFlowing: boolean | null;
      readableDidRead: boolean;
    };
    streamStates.set(request, {
      flowing: stream.readableFlowing,
      didRead: stream.readableDidRead,
      dataListeners: stream.listenerCount("data"),
      readableListeners: stream.listenerCount("readable"),
    });
    return payload;
  };
  const probeRoute = (scope: FastifyInstance, url: string) =>
    scope.post(
      url,
      { config: { policy: "organization", permission: "member:read" } },
      async (request) => ({ stream: streamStates.get(request), body: request.body }),
    );
  await group.register(async (scope) => {
    scope.addHook("preParsing", probe);
    probeRoute(scope, "/test/stream-probe");
  });
  await group.register(async (scope) => {
    scope.addHook("preParsing", async (_request, _reply, payload) => {
      payload.resume();
      return payload;
    });
    scope.addHook("preParsing", probe);
    probeRoute(scope, "/test/stream-probe-touched");
  });
};

function demoStorageSeam(value: string | undefined) {
  if (value === undefined) return {};
  if (value === "fail") {
    return {
      demoStorageRead: () => Promise.reject(new Error("the test's storage read fails")),
    };
  }
  const bytes = Number(value);
  return { demoStorageRead: () => Promise.resolve({ bytes, databases: 1 }) };
}

const root: FastifyInstance = buildApp({
  logLevel: env.LOG_LEVEL,
  trustProxyHops: env.TRUSTED_PROXY_HOPS,
  database,
  session,
  appOrigin: appOriginFrom(env),
  rateLimitKey: env.RATE_LIMIT_KEY_SECRET,
  signUp: env.SIGNUP_ENABLED,
  demo: env.DEMO_ENABLED,
  // The storage fuse's seam (going-public stop 6.2): TEST_DEMO_STORAGE, a variable of this program only (never of the API's schema),
  // makes the reading a fixed size in bytes, or a read that fails ("fail"); absent, the real reading runs against the clone.
  ...demoStorageSeam(process.env["TEST_DEMO_STORAGE"]),
  plugins: [testRoutes],
  organizationPlugins: [organizationTestRoutes],
});

// Every route Fastify registers from here on, one entry per method, as Fastify hands it to an `onRoute` hook. buildApp
// registers its route plugins (the auth routes, the organization group and the seams) with `register`, which runs them at
// `listen`, after this hook is added, so each of them is seen; only `/health`, added at the root inside buildApp itself, is
// not, and it is outside the organization prefix.
const fastifyRoutes: { method: string; url: string }[] = [];
root.addHook("onRoute", (options) => {
  for (const method of Array.isArray(options.method) ? options.method : [options.method]) {
    fastifyRoutes.push({ method, url: options.url });
  }
});

// As main.ts does before it listens, so the first unknown-account login costs what the others cost.
await warmUpPasswords();
await root.listen({ host: "127.0.0.1", port: 0 });
const address = root.server.address();
if (address === null || typeof address === "string") throw new Error("no port");
process.stdout.write(`${JSON.stringify({ testServerPort: address.port })}\n`);
