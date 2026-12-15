import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  EXIT_CONFIG,
  EXIT_UNAVAILABLE,
  EXIT_NEEDS_LINUX,
  EXIT_OK,
  expectedCaseLabels,
  judgeConfigRun,
  judgeSignalRun,
  judgeStartupFailureRun,
  missingCases,
  platformProblem,
  SIGNAL_CASES,
  SIGNALS_SENT,
  type Outcome,
} from "../src/signals/check.js";

// The signals check itself needs Linux and runs in CI (the "signals" job). What can be tested on every
// platform, with no skip, is its verdict logic and its platform gate.

const SHUT_DOWN_LOGS = '{"msg":"shutting down","signal":"SIGTERM"}\n{"msg":"shutdown complete"}\n';
const clean: Outcome = { code: 0, signal: null, output: SHUT_DOWN_LOGS };

describe("ADR 0007: the signals check, platform gate", () => {
  it("runs on Linux", () => {
    expect(platformProblem("linux")).toBeUndefined();
  });

  it.each(["win32", "darwin", "freebsd"] as const)(
    "refuses %s with a clear message that names Linux, instead of skipping",
    (platform) => {
      const message = platformProblem(platform);
      expect(message).toContain("needs Linux");
      expect(message).toContain(platform);
      expect(message).toContain("docs/local-development.md");
    },
  );

  it("uses a non-zero exit code for the refusal, so it can never look like a pass", () => {
    expect(EXIT_NEEDS_LINUX).not.toBe(EXIT_OK);
  });
});

describe("ADR 0007: the signals check, verdict on a signalled process", () => {
  it("accepts a process that exited 0 by itself after logging its shutdown", () => {
    expect(judgeSignalRun(clean, "SIGTERM")).toEqual([]);
  });

  it("rejects a process that the signal killed, because its handler never ran", () => {
    const problems = judgeSignalRun({ ...clean, code: null, signal: "SIGTERM" }, "SIGTERM");
    expect(problems.join()).toContain(
      "ended by SIGTERM instead of exiting through its signal handler",
    );
  });

  it("rejects a non-zero exit code", () => {
    expect(judgeSignalRun({ ...clean, code: 1 }, "SIGINT").join()).toContain("exited with code 1");
  });

  it.each([
    ["shutting down", '{"msg":"shutdown complete"}\n'],
    ["shutdown complete", '{"msg":"shutting down"}\n'],
  ])("rejects a process that never logged %s", (missing, output) => {
    expect(judgeSignalRun({ code: 0, signal: null, output }, "SIGTERM").join()).toContain(missing);
  });

  it("rejects a process that was not ready or did not exit in time", () => {
    expect(judgeSignalRun({ ...clean, timedOut: "ready" }, "SIGTERM").join()).toContain(
      "not become ready",
    );
    expect(judgeSignalRun({ ...clean, timedOut: "exit" }, "SIGTERM").join()).toContain(
      "did not exit in time",
    );
  });
});

describe("ADR 0007: the signals check, verdict on an invalid configuration", () => {
  const output =
    "Invalid environment configuration:\n  - RUNTIME_DATABASE_URL: must be a postgres:// URL\n";

  it("accepts exit 78 that names the variable and not the value", () => {
    expect(
      judgeConfigRun(
        { code: EXIT_CONFIG, signal: null, output },
        "RUNTIME_DATABASE_URL",
        "hunter2",
      ),
    ).toEqual([]);
  });

  it("rejects another exit code", () => {
    const problems = judgeConfigRun(
      { code: 1, signal: null, output },
      "RUNTIME_DATABASE_URL",
      "hunter2",
    );
    expect(problems.join()).toContain("expected 78");
  });

  it("rejects output that prints the invalid value, or does not name the variable", () => {
    const leaked = judgeConfigRun(
      { code: EXIT_CONFIG, signal: null, output: `${output}value was hunter2\n` },
      "RUNTIME_DATABASE_URL",
      "hunter2",
    );
    expect(leaked.join()).toContain("printed the invalid value");
    const unnamed = judgeConfigRun(
      { code: EXIT_CONFIG, signal: null, output: "bad\n" },
      "RUNTIME_DATABASE_URL",
      "hunter2",
    );
    expect(unnamed.join()).toContain("did not name RUNTIME_DATABASE_URL");
  });
});

describe("the signals check: the worker whose database is unreachable", () => {
  const output =
    '{"level":50,"msg":"worker failed to start","errorClass":"Error","errorCode":"ECONNREFUSED"}\n';

  it("accepts exit 69 with the failure logged and the password absent", () => {
    expect(
      judgeStartupFailureRun({ code: EXIT_UNAVAILABLE, signal: null, output }, "hunter2"),
    ).toEqual([]);
  });

  it("rejects another exit code, a missing log line and a printed password", () => {
    expect(judgeStartupFailureRun({ code: 0, signal: null, output }, "hunter2").join()).toContain(
      "expected 69",
    );
    expect(
      judgeStartupFailureRun(
        { code: EXIT_UNAVAILABLE, signal: null, output: "bad\n" },
        "hunter2",
      ).join(),
    ).toContain('did not log "worker failed to start"');
    expect(
      judgeStartupFailureRun(
        { code: EXIT_UNAVAILABLE, signal: null, output: `${output}postgres://u:hunter2@h/d\n` },
        "hunter2",
      ).join(),
    ).toContain("printed the connection string's password");
  });

  // Going-public stop 2: the API connects at start (its identity check), so it has the same case, with its own log line.
  it("judges the api by its own line: the worker's line does not pass for it, and the api's does", () => {
    const sentinel = randomBytes(12).toString("hex");
    const apiOutput = output.replace("worker failed to start", "api failed to start");
    const run = (text: string) =>
      judgeStartupFailureRun(
        { code: EXIT_UNAVAILABLE, signal: null, output: text },
        sentinel,
        "api",
      );
    expect(run(apiOutput)).toEqual([]);
    expect(run(output).join()).toContain('did not log "api failed to start"');
  });
});

describe("the signals check: no credential in the output of a signalled process (sub-step 5c)", () => {
  // Run-time sentinels, as CLAUDE.md rule 15 asks: no credential-looking literal is written in this file.
  const secret = randomBytes(12).toString("hex");

  it("accepts a clean run that does not hold the secret, and rejects one that prints it", () => {
    expect(judgeSignalRun(clean, "SIGTERM", [secret])).toEqual([]);
    const leaked = {
      ...clean,
      output: `${SHUT_DOWN_LOGS}postgres://u:${secret}@h/d
`,
    };
    expect(judgeSignalRun(leaked, "SIGTERM", [secret]).join()).toContain("printed a credential");
  });

  it("control: the same leak is not noticed when no secret is given, so the secret list is what finds it", () => {
    const leaked = {
      ...clean,
      output: `${SHUT_DOWN_LOGS}postgres://u:${secret}@h/d
`,
    };
    expect(judgeSignalRun(leaked, "SIGTERM")).toEqual([]);
  });

  it("an empty secret (no URL was given) matches nothing", () => {
    expect(judgeSignalRun(clean, "SIGTERM", [""])).toEqual([]);
  });
});

describe("the signals check: the plan of cases (sub-step 5c)", () => {
  it("sends SIGTERM and SIGINT to the api AND to the worker, and runs both startup failures and both invalid configurations", () => {
    expect(SIGNALS_SENT).toEqual(["SIGTERM", "SIGINT"]);
    expect(SIGNAL_CASES.map((c) => c.name)).toEqual(["api", "worker"]);
    expect(expectedCaseLabels()).toEqual([
      "api SIGTERM",
      "worker SIGTERM",
      "api SIGINT",
      "worker SIGINT",
      "api startup failure",
      "worker startup failure",
      "api invalid configuration",
      "worker invalid configuration",
    ]);
  });

  it("the worker is ready when it logs that it started, which needs the database", () => {
    expect(SIGNAL_CASES.find((c) => c.name === "worker")).toMatchObject({
      entry: "apps/worker/dist/src/main.js",
      ready: "worker started",
    });
  });

  it("a case that was not run is reported as missing, and a complete run reports none", () => {
    expect(missingCases(expectedCaseLabels())).toEqual([]);
    expect(missingCases(expectedCaseLabels().filter((l) => l !== "worker SIGTERM"))).toEqual([
      "worker SIGTERM",
    ]);
  });

  it("main.ts runs its cases from that plan and checks for missing ones: it has no list of its own", () => {
    const main = readFileSync(new URL("../../tools/src/signals/main.ts", import.meta.url), "utf8");
    expect(main).toMatch(/for \(const signal of SIGNALS_SENT\)/);
    expect(main).toMatch(/for \(const target of SIGNAL_CASES\)/);
    expect(main).toMatch(/missingCases\(ran\)/);
    // The worker refuses to start without its mail settings (sub-step 6), and the API without APP_BASE_URL (note N217): every case that
    // starts one of them takes its environment from child-env.ts, which tools/test/signals-env.test.ts compares with the real schemas.
    // Two each: the signal case and the startup-failure case (the API's since going-public stop 2, note N435).
    expect(main.match(/workerChildEnv\(\{/g)).toHaveLength(2);
    expect(main.match(/apiChildEnv\(\{/g)).toHaveLength(2);
    const childEnv = readFileSync(
      new URL("../../tools/src/signals/child-env.ts", import.meta.url),
      "utf8",
    );
    expect(childEnv).toMatch(/MAIL_TRANSPORT: "memory"/);
  });
});
