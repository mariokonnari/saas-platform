import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, inject, it } from "vitest";
import { runtimeIdentityProblems } from "../src/runtime-identity.js";
import { freePort, runApi, type ApiRun } from "./support/api-process.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { runWorker, type WorkerRun } from "./support/worker-process.js";

// The startup identity check (going-public stop 2; the landing row "The API and the worker do not check which database user they are
// connected as", note N408; register row 34). The REAL compiled programs, apps/api/dist/src/main.js and apps/worker/dist/src/main.js, are
// started against a clone with the URL of each role, as a supervisor would start them:
//   - the runtime role (CONTROL): each starts; the API answers GET /health, the worker logs "worker started";
//   - the migration role, and the server's superuser (the harness's admin): each exits 78 before it listens or takes a job, the log names
//     RUNTIME_DATABASE_URL and the problem, and no output holds the URL or its password;
//   - the runtime role with a timeout set to 0 by a URL option: 78 (the check reads the session's EFFECTIVE settings, the owner's Q1 = A);
//   - a database nothing listens on: 69, "<service> failed to start" (restartable, unlike 78).
// The exit codes are written out: packages/db may not import @saas/core (note N163), and a test that repeats them fails if either changes.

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

type Run = ApiRun | WorkerRun;
const API_ENV = () => ({
  LOG_LEVEL: "info",
  APP_BASE_URL: "http://127.0.0.1:5180",
  RATE_LIMIT_KEY_SECRET: randomBytes(32).toString("base64url"),
});
const WORKER_ENV = {
  LOG_LEVEL: "info",
  SHUTDOWN_TIMEOUT_MS: "5000",
  MAIL_TRANSPORT: "memory",
  MAIL_FROM: "no-reply@example.test",
  APP_BASE_URL: "http://127.0.0.1:5180",
};

const start = async (service: "api" | "worker", url: string): Promise<Run> =>
  service === "api"
    ? runApi({ ...API_ENV(), RUNTIME_DATABASE_URL: url }, { port: await freePort() })
    : runWorker({ ...WORKER_ENV, RUNTIME_DATABASE_URL: url }, { stopWhen: "worker started" });

const messages = (run: Run) => run.log.map((line) => line["msg"]);
const refusal = (run: Run) =>
  run.log.find((line) =>
    String(line["msg"]).startsWith("RUNTIME_DATABASE_URL names a database user"),
  );

/** The start's phase lines in order, each with its milliseconds since the process started (stop 4, the owner's refinement 3). */
const phases = (run: Run) =>
  run.log
    .filter((line) => line["msg"] === "startup phase")
    .map((line) => [line["phase"], line["elapsedMs"]] as const);

/** Started: the API answered /health and the worker said it started; both were then killed by the test, not ended by themselves. */
function expectStarted(service: "api" | "worker", run: Run) {
  expect(refusal(run)).toBeUndefined();
  // The phases logged before the test's kill: the last one (listening, started) can race with it, so it is not required.
  const seen = phases(run);
  expect(seen.map(([phase]) => phase).slice(0, service === "api" ? 3 : 2)).toEqual(
    service === "api"
      ? ["built", "database-identity-checked", "passwords-warmed-up"]
      : ["built", "database-identity-checked"],
  );
  const times = seen.map(([, ms]) => ms as number);
  expect(
    times.every((ms, i) => Number.isInteger(ms) && ms > 0 && (i === 0 || ms >= times[i - 1]!)),
  ).toBe(true);
  if (service === "api")
    expect((run as ApiRun).served).toEqual({ status: 200, body: '{"status":"ok"}' });
  else expect(messages(run)).toContain("worker started");
  expect(run.signal).toBe("SIGKILL");
}

/** Refused with 78 before serving anything, naming the variable and these problems, and printing no secret of the URL. */
function expectRefused(service: "api" | "worker", run: Run, url: string, problems: string[]) {
  expect(run.code).toBe(EXIT_CONFIG);
  expect(messages(run)).not.toContain(
    service === "api" ? "Server listening at http://127.0.0.1" : "worker started",
  );
  expect(run.stdout).not.toContain("Server listening");
  if (service === "api") expect((run as ApiRun).served).toBeUndefined();
  expect(refusal(run)).toMatchObject({ level: 50, variable: "RUNTIME_DATABASE_URL", problems });
  const output = run.stdout + run.stderr;
  const { password } = new URL(url);
  expect(password.length).toBeGreaterThan(0);
  expect(output).not.toContain(password);
  expect(output).not.toContain(url);
}

const OTHER_USER = "connects as a user other than the runtime role (saas_runtime)";
const SUPERUSER = "connects as a superuser";
const NO_STATEMENT_TIMEOUT =
  "connects with no statement_timeout (run ops bootstrap: it sets it on the runtime role)";
const NO_IDLE_TIMEOUT =
  "connects with no idle_in_transaction_session_timeout (run ops bootstrap: it sets it on the runtime role)";

/** The same runtime URL with a session option that overrides one setting (pg sends `options` at connection start). */
const withOption = (url: string, option: string) => {
  const parsed = new URL(url);
  parsed.searchParams.set("options", `-c ${option}`);
  return parsed.toString();
};

describe.each(["api", "worker"] as const)("the compiled %s at startup", (service) => {
  it(
    "CONTROL: with the runtime role it starts",
    async () => {
      expectStarted(service, await start(service, (await clone()).url.runtime));
    },
    SLOW.timeout,
  );

  it(
    "with the migration role's URL: exit 78, nothing served, the problem named, no secret",
    async () => {
      const url = (await clone()).url.migration;
      // The migration role has neither timeout either: ops bootstrap sets them on the runtime role only (N435).
      expectRefused(service, await start(service, url), url, [
        OTHER_USER,
        NO_STATEMENT_TIMEOUT,
        NO_IDLE_TIMEOUT,
      ]);
    },
    SLOW.timeout,
  );

  it(
    "with a superuser's URL: exit 78, and the superuser half is named on its own",
    async () => {
      const url = (await clone()).url.admin;
      const run = await start(service, url);
      // A superuser has no role setting either, so its session has both timeouts at 0 unless the server's defaults set them.
      expect(refusal(run)?.["problems"]).toEqual(expect.arrayContaining([OTHER_USER, SUPERUSER]));
      expectRefused(service, run, url, refusal(run)?.["problems"] as string[]);
    },
    SLOW.timeout,
  );

  it.each([
    ["statement_timeout", NO_STATEMENT_TIMEOUT],
    ["idle_in_transaction_session_timeout", NO_IDLE_TIMEOUT],
  ])(
    "with the runtime role but %s set to 0 for the session: exit 78, that one problem",
    async (setting, problem) => {
      const url = withOption((await clone()).url.runtime, `${setting}=0`);
      expectRefused(service, await start(service, url), url, [problem]);
    },
    SLOW.timeout,
  );

  it(
    "with a database nothing listens on: exit 69, '<service> failed to start', not the 78 of a refusal",
    async () => {
      const url = `postgres://saas_runtime:${randomBytes(12).toString("hex")}@127.0.0.1:${await freePort()}/nothing`;
      const run = await start(service, url);
      expect(run.code).toBe(EXIT_UNAVAILABLE);
      expect(refusal(run)).toBeUndefined();
      // A refused connection is a network failure: tried again within the service's policy (stop 4, N445 (11)), the API twice and the
      // worker four times, one warn line before each new attempt, then the 69 naming the check and the cause.
      const attempts = service === "api" ? 2 : 4;
      expect(run.log.find((line) => line["msg"] === `${service} failed to start`)).toMatchObject({
        level: 50,
        errorCode: "ECONNREFUSED",
        check: "database-identity",
        cause: "refused",
        attempts,
      });
      expect(
        run.log.filter((line) => line["msg"] === "startup check failed, trying again"),
      ).toHaveLength(attempts - 1);
      expect(run.stdout + run.stderr).not.toContain(new URL(url).password);
    },
    SLOW.timeout,
  );
});

// What a superuser NAMED saas_runtime would get. That role cannot be made in this suite: roles belong to the server, and every test file
// connects as the one saas_runtime. So the rule is shown on the function the check runs, with each half on its own.
describe("runtimeIdentityProblems, each half alone", () => {
  const ok = {
    name: "saas_runtime",
    superuser: false,
    statementTimeoutMs: 15_000,
    idleInTransactionTimeoutMs: 30_000,
  };

  it("CONTROL: saas_runtime, not a superuser, both timeouts set: no problem", () => {
    expect(runtimeIdentityProblems(ok)).toEqual([]);
  });

  it.each([
    ["the right name but a superuser", { superuser: true }, [SUPERUSER]],
    ["another name, not a superuser", { name: "saas_migration" }, [OTHER_USER]],
    ["statement_timeout 0", { statementTimeoutMs: 0 }, [NO_STATEMENT_TIMEOUT]],
    ["idle_in_transaction_session_timeout 0", { idleInTransactionTimeoutMs: 0 }, [NO_IDLE_TIMEOUT]],
    ["a timeout that is not a number", { statementTimeoutMs: Number.NaN }, [NO_STATEMENT_TIMEOUT]],
  ])("%s", (_case, change, problems) => {
    expect(runtimeIdentityProblems({ ...ok, ...change })).toEqual(problems);
  });
});
