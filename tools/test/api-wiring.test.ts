import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  apiBuildAppProblems,
  apiWarmUpProblems,
  buildAppCallers,
  workerWarmUpProblems,
} from "../src/policy/api-wiring.js";

// Auth stop 3a, item 6: the API awaits the password warm-up before it listens; the worker never touches the password module.
// In-memory samples (the controls), then the real files.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string) => readFileSync(path.join(repoRoot, file), "utf8");

const IMPORT = 'import { warmUpPasswords } from "@saas/core";';
const WARM = "await warmUpOrExit({ warmUp: warmUpPasswords, log: app.log, exit });";
const LISTEN = "await app.listen({ port: 1 });";
const sample = (...lines: string[]) => lines.join("\n");

describe("apiWarmUpProblems", () => {
  it("accepts the warm-up awaited before listen", () => {
    expect(apiWarmUpProblems(sample(IMPORT, WARM, LISTEN))).toEqual([]);
  });

  it.each([
    ["no warm-up at all", sample(IMPORT, LISTEN)],
    ["the warm-up not awaited", sample(IMPORT, WARM.replace("await ", "void "), LISTEN)],
    ["a warm-up after listen", sample(IMPORT, LISTEN, WARM)],
    ["the import missing", sample(WARM, LISTEN)],
    [
      "another function passed as the warm-up",
      sample(IMPORT, WARM.replace("warmUpPasswords,", "async () => undefined,"), LISTEN),
    ],
    ["a commented-out warm-up", sample(IMPORT, `// ${WARM}`, LISTEN)],
    ["no listen", sample(IMPORT, WARM)],
  ])("flags %s", (_name, source) => {
    expect(apiWarmUpProblems(source).length).toBeGreaterThan(0);
  });
});

describe("workerWarmUpProblems", () => {
  it("accepts a main.ts that does not use the password module, flags one that does", () => {
    expect(workerWarmUpProblems('import { createShutdown } from "@saas/core";')).toEqual([]);
    expect(workerWarmUpProblems(`${IMPORT} await warmUpPasswords();`)).toHaveLength(1);
    expect(workerWarmUpProblems("await hashPassword(x);")).toHaveLength(1);
    expect(workerWarmUpProblems("// warmUpPasswords is not used here")).toEqual([]);
  });
});

describe("the real entry points", () => {
  it("apps/api/src/main.ts awaits the warm-up before app.listen", () => {
    expect(apiWarmUpProblems(read("apps/api/src/main.ts"))).toEqual([]);
  });

  it("apps/worker/src/main.ts never uses the password module", () => {
    expect(workerWarmUpProblems(read("apps/worker/src/main.ts"))).toEqual([]);
  });
});

// The owner's conditions before the commit of stop 3a (note N211): the seam `buildApp({ plugins })` is not reachable from production
// configuration, and TRUSTED_PROXY_HOPS really reaches Fastify. `main.ts` has no test of its own, so its one call is read.
describe("apiBuildAppProblems: what main.ts passes to buildApp", () => {
  const call = (options: string) => `const app = buildApp(${options});`;
  const GOOD =
    "{ logLevel: env.LOG_LEVEL, trustProxyHops: env.TRUSTED_PROXY_HOPS, database, session: sessionSettingsFrom(env), appOrigin: appOriginFrom(env), rateLimitKey: env.RATE_LIMIT_KEY_SECRET, signUp: env.SIGNUP_ENABLED, demo: env.DEMO_ENABLED }";

  it("accepts exactly the eight settings, on one line or several", () => {
    expect(apiBuildAppProblems(call(GOOD))).toEqual([]);
    expect(apiBuildAppProblems(call(GOOD.replaceAll(" ", "\n  ")))).toEqual([]);
  });

  it.each([
    ["the test seam passed", `${GOOD.slice(0, -2)}, plugins: [] }`],
    ["the proxy count dropped", "{ logLevel: env.LOG_LEVEL }"],
    ["the proxy count hard-coded", "{ logLevel: env.LOG_LEVEL, trustProxyHops: 1 }"],
    ["a spread, which could carry plugins", "{ ...options }"],
    ["a variable, which could carry plugins", "options"],
    ["a log stream, which is a test seam too", `${GOOD.slice(0, -2)}, logStream: s }`],
    ["sign-up hard-coded on (going-public stop 2)", GOOD.replace("env.SIGNUP_ENABLED", "true")],
    ["sign-up dropped", GOOD.replace(", signUp: env.SIGNUP_ENABLED", "")],
    // Going-public stop 6.2: the demo's setting from the environment, and never the storage fuse's test seam.
    ["the demo hard-coded on", GOOD.replace("env.DEMO_ENABLED", "true")],
    ["the demo dropped", GOOD.replace(", demo: env.DEMO_ENABLED", "")],
    [
      "the storage fuse's seam passed",
      `${GOOD.slice(0, -2)}, demoStorageRead: () => Promise.resolve({ bytes: 1, databases: 1 }) }`,
    ],
  ])("flags %s", (_name, options) => {
    expect(apiBuildAppProblems(call(options))).toHaveLength(1);
  });

  it("flags a main.ts with no call, and does not read a commented-out one", () => {
    expect(apiBuildAppProblems("const a = 1;")).toHaveLength(1);
    expect(apiBuildAppProblems(`// ${call(GOOD)}`)).toHaveLength(1);
  });
});

describe("the seam in the real tree", () => {
  it("apps/api/src/main.ts passes exactly the eight settings: no plugins, the real proxy count, the real sign-up setting and the real demo setting", () => {
    expect(apiBuildAppProblems(read("apps/api/src/main.ts"))).toEqual([]);
  });

  it("main.ts is the only shipped file that calls buildApp", () => {
    expect(buildAppCallers(repoRoot)).toEqual(["apps/api/src/main.ts"]);
  });

  it("no environment variable can supply plugins or the storage fuse's reading: env.ts names neither", () => {
    expect(read("apps/api/src/env.ts")).not.toMatch(/plugins/i);
    expect(read("apps/api/src/env.ts")).not.toMatch(/TEST_DEMO_STORAGE|demoStorageRead/);
  });
});
