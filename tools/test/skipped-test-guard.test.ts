import { execFile } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkSuites, type VitestReport } from "../src/skipped-test-guard/check.js";
import { parseManifest, type Manifest } from "../src/skipped-test-guard/manifest.js";
import { EXIT_PASS, EXIT_USAGE, EXIT_VIOLATIONS, runGuard } from "../src/skipped-test-guard/run.js";

// ADR 0008 rule 5: "CI fails on skipped or focused tests in the protected suites." This file proves
// the guard works. Layer (a), the lint rule, is proven by lint-boundaries.test.ts. Layer (b), the
// check on Vitest's JSON report, is proven here two ways: unit tests of the checker with synthetic
// reports, and real runs of Vitest on fixtures whose real reports are fed to the guard.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const fixturesDir = path.join(repoRoot, "tools", "guard-fixtures");
const scratch = path.join(repoRoot, "tools", ".tmp-guard");
const reportsDir = path.join(scratch, "reports");
const run = promisify(execFile);

// ------------------------------------------------------------------------------------------
// Unit tests of the checker, with synthetic reports
// ------------------------------------------------------------------------------------------

function manifestFor(files: string[], minTests = 1): Manifest {
  return { suites: [{ name: "suite", workspace: "ws", files, minTests, standIn: false }] };
}

function reportFor(entries: Record<string, string[]>): VitestReport {
  return {
    testResults: Object.entries(entries).map(([file, statuses]) => ({
      name: path.join(repoRoot, "ws", file),
      assertionResults: statuses.map((status, index) => ({ title: `test ${index}`, status })),
    })),
  };
}

function check(manifest: Manifest, report: VitestReport | undefined, exists = true) {
  return checkSuites({ manifest, repoRoot, fileExists: () => exists, readReport: () => report });
}

describe("ADR 0008 rule 5: the skipped-test guard, checker unit tests", () => {
  it("accepts a suite whose tests all passed", () => {
    const result = check(
      manifestFor(["a.test.ts"]),
      reportFor({ "a.test.ts": ["passed", "passed"] }),
    );
    expect(result.violations).toEqual([]);
    expect(result.testsChecked).toBe(2);
  });

  it.each(["skipped", "todo", "pending", "disabled", "failed"])(
    "rejects a test whose status is %s",
    (status) => {
      const result = check(
        manifestFor(["a.test.ts"]),
        reportFor({ "a.test.ts": ["passed", status] }),
      );
      expect(result.violations.map((v) => v.kind)).toEqual(["not-passed"]);
      expect(result.violations[0]?.detail).toContain(status);
    },
  );

  it("rejects a protected file that ran zero tests, and reports why when Vitest says so", () => {
    const report: VitestReport = {
      testResults: [
        {
          name: path.join(repoRoot, "ws", "a.test.ts"),
          status: "failed",
          message: "No test suite found in file",
          assertionResults: [],
        },
      ],
    };
    const result = check(manifestFor(["a.test.ts"]), report);
    expect(result.violations.map((v) => v.kind)).toEqual(["no-tests", "too-few-tests"]);
    expect(result.violations[0]?.detail).toContain("No test suite found");
  });

  it("rejects a suite that ran fewer tests than its minimum", () => {
    const result = check(
      manifestFor(["a.test.ts"], 3),
      reportFor({ "a.test.ts": ["passed", "passed"] }),
    );
    expect(result.violations.map((v) => v.kind)).toEqual(["too-few-tests"]);
  });

  it("rejects a listed file that is missing on disk", () => {
    const result = check(manifestFor(["gone.test.ts"]), reportFor({}), false);
    expect(result.violations.map((v) => v.kind)).toContain("missing-file");
  });

  it("rejects a listed file that exists but was not run", () => {
    const result = check(
      manifestFor(["a.test.ts", "b.test.ts"]),
      reportFor({ "a.test.ts": ["passed"] }),
    );
    expect(result.violations.map((v) => v.kind)).toEqual(["file-not-in-report"]);
    expect(result.violations[0]?.detail).toContain("b.test.ts");
  });

  it("rejects a workspace that has no report at all", () => {
    const result = check(manifestFor(["a.test.ts"]), undefined);
    expect(result.violations.map((v) => v.kind)).toEqual(["missing-report"]);
  });
});

describe("ADR 0008 rule 5: the protected-suites manifest", () => {
  it("rejects an empty manifest, because nothing would be protected", () => {
    expect(() => parseManifest({ suites: [] })).toThrow(/lists no protected suites/);
  });

  it("lists every problem, not only the first", () => {
    const bad = {
      suites: [
        { name: "a", workspace: "../escape", files: ["x.test.ts"] },
        { name: "a", workspace: "ws", files: [] },
        { name: "b", workspace: "ws", files: ["x.test.ts"], minTests: 0 },
      ],
    };
    expect(() => parseManifest(bad)).toThrow(
      /workspace must be[\s\S]*files must be[\s\S]*minTests must be/,
    );
  });

  it("the real manifest is valid and every file it protects exists", () => {
    const manifest = parseManifest(
      JSON.parse(readFileSync(path.join(repoRoot, "tools", "protected-suites.json"), "utf8")),
    );
    const result = checkSuites({
      manifest,
      repoRoot,
      fileExists: (p) => {
        try {
          readFileSync(p);
          return true;
        } catch {
          return false;
        }
      },
      readReport: () => undefined,
    });
    expect(result.violations.filter((v) => v.kind === "missing-file")).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------
// End to end: real Vitest runs on fixtures, real JSON reports, the real runGuard
// ------------------------------------------------------------------------------------------

const vitestEntry = path.join(
  path.dirname(createRequire(import.meta.url).resolve("vitest/package.json")),
  "vitest.mjs",
);

/** Environment for a nested Vitest: nothing that marks us as already inside a test run. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(VITEST|TEST$|NODE_ENV$|CI$)/.test(key)) continue;
    env[key] = value;
  }
  return env;
}

interface Scenario {
  name: string;
  /** Fixture files to copy into the case directory as <target>.test.ts. */
  files: Record<string, { fixture: string; edit?: (source: string) => string }>;
  /** Which of the copied files to run (all when omitted). */
  runOnly?: string[];
  /** Files the manifest protects. */
  protects: string[];
  minTests?: number;
}

interface Outcome {
  exitCode: number;
  output: string;
}

function caseDir(name: string): string {
  return path.join(scratch, name);
}

function writeManifest(scenario: Scenario): string {
  const file = path.join(scratch, "manifests", `${scenario.name}.json`);
  mkdirSync(path.dirname(file), { recursive: true });
  const manifest = {
    suites: [
      {
        name: scenario.name,
        workspace: `tools/.tmp-guard/${scenario.name}`,
        files: scenario.protects,
        minTests: scenario.minTests ?? 1,
      },
    ],
  };
  writeFileSync(file, JSON.stringify(manifest, null, 2));
  return file;
}

async function runVitestOnFixtures(scenario: Scenario): Promise<void> {
  const dir = caseDir(scenario.name);
  mkdirSync(dir, { recursive: true });
  for (const [target, { fixture, edit }] of Object.entries(scenario.files)) {
    const source = readFileSync(path.join(fixturesDir, fixture), "utf8");
    const destination = path.join(dir, `${target}.test.ts`);
    if (edit) writeFileSync(destination, edit(source));
    else copyFileSync(path.join(fixturesDir, fixture), destination);
  }
  const filters = (scenario.runOnly ?? []).map((target) => `${target}.test.ts`);
  try {
    await run(
      process.execPath,
      [
        vitestEntry,
        "run",
        ...filters,
        "--root",
        dir,
        "--reporter=json",
        `--outputFile=${path.join(reportsDir, `${scenario.name}.json`)}`,
      ],
      { env: cleanEnv(), cwd: dir },
    );
  } catch {
    // A failing run is expected for some scenarios; the guard reads the report, not this exit code.
  }
}

function guard(scenario: Scenario): Outcome {
  const lines: string[] = [];
  const exitCode = runGuard({
    root: repoRoot,
    manifestPath: writeManifest(scenario),
    reportsDir,
    log: (line) => lines.push(line),
  });
  return { exitCode, output: lines.join("\n") };
}

const withoutSkip = (source: string) => source.replace("it.skip(", "it(");

const scenarios: Record<string, Scenario> = {
  passing: {
    name: "passing",
    files: { suite: { fixture: "passing.fixture.ts" } },
    protects: ["suite.test.ts"],
  },
  skipped: {
    name: "skipped",
    files: { suite: { fixture: "skipped.fixture.ts" } },
    protects: ["suite.test.ts"],
  },
  unskipped: {
    name: "unskipped",
    files: { suite: { fixture: "skipped.fixture.ts", edit: withoutSkip } },
    protects: ["suite.test.ts"],
  },
  todo: {
    name: "todo",
    files: { suite: { fixture: "todo.fixture.ts" } },
    protects: ["suite.test.ts"],
  },
  focused: {
    name: "focused",
    files: { suite: { fixture: "focused.fixture.ts" } },
    protects: ["suite.test.ts"],
  },
  empty: {
    name: "empty",
    files: { suite: { fixture: "empty.fixture.ts" } },
    protects: ["suite.test.ts"],
  },
  filtered: {
    name: "filtered",
    files: { suite: { fixture: "passing.fixture.ts" }, other: { fixture: "second.fixture.ts" } },
    runOnly: ["suite"],
    protects: ["suite.test.ts", "other.test.ts"],
  },
  tooFew: {
    name: "tooFew",
    files: { suite: { fixture: "passing.fixture.ts" } },
    protects: ["suite.test.ts"],
    minTests: 5,
  },
};

const outcomes = new Map<string, Outcome>();

describe("ADR 0008 rule 5: the skipped-test guard against real Vitest reports", () => {
  beforeAll(async () => {
    rmSync(scratch, { recursive: true, force: true });
    mkdirSync(reportsDir, { recursive: true });
    await Promise.all(Object.values(scenarios).map(runVitestOnFixtures));
    for (const scenario of Object.values(scenarios)) outcomes.set(scenario.name, guard(scenario));
  }, 180_000);

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("control: a suite whose tests all pass is accepted", () => {
    expect(outcomes.get("passing")).toMatchObject({ exitCode: EXIT_PASS });
    expect(outcomes.get("passing")?.output).toContain("PASS");
  });

  it("a fixture with a skipped test makes the guard fail", () => {
    const outcome = outcomes.get("skipped")!;
    expect(outcome.exitCode).toBe(EXIT_VIOLATIONS);
    expect(outcome.output).toMatch(/not-passed.*is skipped on purpose.*is skipped/);
  });

  it("removing the skip makes the same fixture pass", () => {
    expect(outcomes.get("unskipped")).toMatchObject({ exitCode: EXIT_PASS });
  });

  it("a todo test makes the guard fail", () => {
    const outcome = outcomes.get("todo")!;
    expect(outcome.exitCode).toBe(EXIT_VIOLATIONS);
    expect(outcome.output).toMatch(/not-passed.*is todo/);
  });

  it("a focused test makes the guard fail, because the others silently do not run", () => {
    expect(outcomes.get("focused")!.exitCode).toBe(EXIT_VIOLATIONS);
  });

  it("an empty protected suite makes the guard fail", () => {
    const outcome = outcomes.get("empty")!;
    expect(outcome.exitCode).toBe(EXIT_VIOLATIONS);
    expect(outcome.output).toMatch(/no-tests.*ran 0 tests/);
  });

  it("a protected file that exists but was not run makes the guard fail", () => {
    const outcome = outcomes.get("filtered")!;
    expect(outcome.exitCode).toBe(EXIT_VIOLATIONS);
    expect(outcome.output).toMatch(/file-not-in-report.*other\.test\.ts/);
  });

  it("a suite that ran fewer tests than its minimum makes the guard fail", () => {
    const outcome = outcomes.get("tooFew")!;
    expect(outcome.exitCode).toBe(EXIT_VIOLATIONS);
    expect(outcome.output).toContain("too-few-tests");
  });

  it("a protected file that is missing makes the guard fail", () => {
    const scenario: Scenario = { name: "missing", files: {}, protects: ["does-not-exist.test.ts"] };
    const outcome = guard(scenario);
    expect(outcome.exitCode).toBe(EXIT_VIOLATIONS);
    expect(outcome.output).toMatch(/missing-file.*does-not-exist\.test\.ts/);
  });

  it("a workspace with no report makes the guard fail instead of passing silently", () => {
    const scenario: Scenario = { name: "never-ran", files: {}, protects: ["suite.test.ts"] };
    mkdirSync(caseDir("never-ran"), { recursive: true });
    writeFileSync(path.join(caseDir("never-ran"), "suite.test.ts"), "");
    const outcome = guard(scenario);
    expect(outcome.exitCode).toBe(EXIT_VIOLATIONS);
    expect(outcome.output).toContain("missing-report");
  });

  it("an unreadable or empty manifest stops the guard with a usage error, never a pass", () => {
    const manifestPath = path.join(scratch, "manifests", "broken.json");
    writeFileSync(manifestPath, "{ not json");
    const lines: string[] = [];
    const exitCode = runGuard({
      root: repoRoot,
      manifestPath,
      reportsDir,
      log: (l) => lines.push(l),
    });
    expect(exitCode).toBe(EXIT_USAGE);
    expect(lines.join("\n")).toContain("cannot run");
  });
});
