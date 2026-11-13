import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { apiChildEnv, missingRequired, workerChildEnv } from "../src/signals/child-env.js";

// The signals check starts each compiled app with an explicit, minimal environment, and it runs only on Linux, in its own CI job. So a
// variable an app's schema starts to require breaks that job and nothing else (note N217: stop 3b made APP_BASE_URL required, and the
// job failed after the push). This test asks the REAL compiled schema what it requires and compares it with what the check provides.
//
// It runs each app's compiled `loadEnv` in a separate process, because nothing in tools may import an app (the same boundary as the signals
// check itself, which runs the compiled programs). It needs a build, which `pnpm test` does first.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const envModule = (app: "api" | "worker") =>
  pathToFileURL(path.join(repoRoot, "apps", app, "dist", "src", "env.js")).href;

const RUN_LOAD_ENV = `
const { loadEnv } = await import(process.argv[1]);
try {
  loadEnv(JSON.parse(process.argv[2]));
  process.stdout.write(JSON.stringify({ ok: true, message: "" }));
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, message: String(error.message) }));
}
`;

function loadEnvOf(
  app: "api" | "worker",
  source: Record<string, string>,
): { ok: boolean; message: string } {
  const output = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", RUN_LOAD_ENV, envModule(app), JSON.stringify(source)],
    { encoding: "utf8" },
  );
  return JSON.parse(output) as { ok: boolean; message: string };
}

/** The variables the schema names when it is given nothing: exactly the ones with no default. */
function requiredBy(app: "api" | "worker"): string[] {
  const { message } = loadEnvOf(app, {});
  return [...message.matchAll(/^\s+- ([A-Z0-9_]+):/gm)].map((match) => match[1]!).sort();
}

// Each test runs an app's compiled `loadEnv` in a child process, synchronously. Alone a child takes about 0.7 s; in the whole tools workspace,
// whose files run in parallel, a test took up to 4783 ms and once timed out at Vitest's default 5000 ms (auth stop 7a, note N238). An
// explicit limit, as the other process and database tests have; the assertions are unchanged.
const PROCESS_TEST_TIMEOUT_MS = 60_000;

const OPTIONS = { path: "/usr/bin", runtimeUrl: "postgres://u:p@127.0.0.1:5432/d", port: 4000 };
const CASES = [
  ["api", () => apiChildEnv(OPTIONS)],
  ["worker", () => workerChildEnv(OPTIONS)],
] as const;

describe(
  "what the signals check gives each app covers what its schema requires (note N217)",
  { timeout: PROCESS_TEST_TIMEOUT_MS },
  () => {
    it.each(CASES)("%s: every required variable is provided", (app, environment) => {
      const required = requiredBy(app);
      expect(required.length).toBeGreaterThan(0);
      expect(missingRequired(required, environment())).toEqual([]);
    });

    it.each(CASES)(
      "%s: the compiled schema accepts exactly that environment",
      (app, environment) => {
        expect(loadEnvOf(app, environment())).toEqual({ ok: true, message: "" });
      },
    );

    it("the derivation reads the real schemas: both name the variables known to be required today", () => {
      expect(requiredBy("api")).toEqual(
        expect.arrayContaining(["APP_BASE_URL", "RUNTIME_DATABASE_URL"]),
      );
      expect(requiredBy("worker")).toEqual(
        expect.arrayContaining(["APP_BASE_URL", "MAIL_FROM", "RUNTIME_DATABASE_URL"]),
      );
    });

    it("control: a variable with a default is not listed as required", () => {
      expect(requiredBy("api")).not.toContain("LOG_LEVEL");
      expect(requiredBy("api")).not.toContain("API_PORT");
    });

    it("control: without APP_BASE_URL the API refuses, which is what the signals job saw", () => {
      const environment = apiChildEnv(OPTIONS);
      delete environment["APP_BASE_URL"];
      const result = loadEnvOf("api", environment);
      expect(result.ok).toBe(false);
      expect(result.message).toContain("APP_BASE_URL");
    });

    it("missingRequired names what is absent, and nothing else", () => {
      expect(missingRequired(["A", "B"], { A: "1" })).toEqual(["B"]);
      expect(missingRequired(["A"], { A: "1" })).toEqual([]);
    });
  },
);
