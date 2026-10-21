import path from "node:path";
import type { Manifest } from "./manifest.js";

// The part of Vitest's JSON report the guard reads (reporter "json", Jest-compatible shape).
export interface ReportAssertion {
  fullName?: string;
  title?: string;
  /** Vitest uses: passed, failed, skipped, pending, todo, disabled. */
  status: string;
}

export interface ReportFile {
  /** Absolute path of the test file. */
  name: string;
  status?: string;
  message?: string;
  assertionResults: ReportAssertion[];
}

export interface VitestReport {
  testResults: ReportFile[];
}

export type ViolationKind =
  | "missing-file"
  | "missing-report"
  | "file-not-in-report"
  | "no-tests"
  | "not-passed"
  | "too-few-tests";

export interface Violation {
  suite: string;
  kind: ViolationKind;
  detail: string;
}

export interface CheckInput {
  manifest: Manifest;
  repoRoot: string;
  fileExists: (absolutePath: string) => boolean;
  /** The report of the workspace's last run, or undefined if there is none. */
  readReport: (workspace: string) => VitestReport | undefined;
}

export interface CheckResult {
  violations: Violation[];
  suitesChecked: number;
  filesChecked: number;
  testsChecked: number;
}

function normalise(p: string): string {
  const resolved = path.resolve(p).replace(/\\/g, "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Layer (b) of the skipped-test guard. For every protected suite: each listed file exists, appears
 * in the report, ran at least one test, and every test passed (skipped, todo, pending, disabled and
 * failed all count as violations); and the suite as a whole ran at least `minTests` tests.
 */
export function checkSuites(input: CheckInput): CheckResult {
  const violations: Violation[] = [];
  let filesChecked = 0;
  let testsChecked = 0;

  for (const suite of input.manifest.suites) {
    const report = input.readReport(suite.workspace);
    if (report === undefined) {
      violations.push({
        suite: suite.name,
        kind: "missing-report",
        detail: `no Vitest report for ${suite.workspace}; run the tests first (pnpm test)`,
      });
    }

    let suiteTests = 0;
    for (const file of suite.files) {
      const absolute = path.resolve(input.repoRoot, suite.workspace, file);
      filesChecked += 1;

      if (!input.fileExists(absolute)) {
        violations.push({
          suite: suite.name,
          kind: "missing-file",
          detail: `${suite.workspace}/${file} is listed as protected but does not exist`,
        });
        continue;
      }
      if (report === undefined) continue;

      const entry = report.testResults.find(
        (result) => normalise(result.name) === normalise(absolute),
      );
      if (entry === undefined) {
        violations.push({
          suite: suite.name,
          kind: "file-not-in-report",
          detail: `${suite.workspace}/${file} exists but was not run (excluded, renamed or filtered out)`,
        });
        continue;
      }

      if (entry.assertionResults.length === 0) {
        const reason = entry.message
          ? ` (${entry.status ?? "unknown"}: ${entry.message.split("\n")[0]})`
          : "";
        violations.push({
          suite: suite.name,
          kind: "no-tests",
          detail: `${suite.workspace}/${file} ran 0 tests${reason}`,
        });
        continue;
      }

      suiteTests += entry.assertionResults.length;
      for (const assertion of entry.assertionResults) {
        if (assertion.status !== "passed") {
          violations.push({
            suite: suite.name,
            kind: "not-passed",
            detail: `${suite.workspace}/${file}: "${assertion.fullName ?? assertion.title ?? "(unnamed)"}" is ${assertion.status}`,
          });
        }
      }
    }

    testsChecked += suiteTests;
    if (report !== undefined && suiteTests < suite.minTests) {
      violations.push({
        suite: suite.name,
        kind: "too-few-tests",
        detail: `ran ${suiteTests} test(s), at least ${suite.minTests} required`,
      });
    }
  }

  return {
    violations,
    suitesChecked: input.manifest.suites.length,
    filesChecked,
    testsChecked,
  };
}
