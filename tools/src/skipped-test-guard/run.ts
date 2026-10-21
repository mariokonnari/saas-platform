import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { checkSuites, type VitestReport } from "./check.js";
import { ManifestError, parseManifest } from "./manifest.js";

export interface RunOptions {
  /** The repository root. */
  root: string;
  manifestPath: string;
  /** Where each workspace's JSON report is: `<reportsDir>/<last segment of the workspace>.json`. */
  reportsDir: string;
  log: (line: string) => void;
}

export const EXIT_PASS = 0;
export const EXIT_VIOLATIONS = 1;
export const EXIT_USAGE = 2;

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8")) as unknown;
}

function isFile(absolutePath: string): boolean {
  return existsSync(absolutePath) && statSync(absolutePath).isFile();
}

/** Runs the guard and returns the process exit code: 0 pass, 1 violations, 2 the guard cannot run. */
export function runGuard(options: RunOptions): number {
  const { root, manifestPath, reportsDir, log } = options;

  let manifest;
  try {
    manifest = parseManifest(readJson(manifestPath));
  } catch (error) {
    if (
      error instanceof ManifestError ||
      error instanceof SyntaxError ||
      (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      log(`Skipped-test guard cannot run: ${(error as Error).message}`);
      return EXIT_USAGE;
    }
    throw error;
  }

  const result = checkSuites({
    manifest,
    repoRoot: root,
    fileExists: isFile,
    readReport: (workspace) => {
      const file = path.join(reportsDir, `${path.basename(workspace)}.json`);
      if (!isFile(file)) return undefined;
      try {
        return readJson(file) as VitestReport;
      } catch {
        return undefined;
      }
    },
  });

  for (const suite of manifest.suites) {
    if (suite.standIn) {
      log(
        `note: "${suite.name}" is a stand-in until the real suite exists; it protects nothing real yet.`,
      );
    }
  }
  for (const violation of result.violations) {
    log(`FAIL [${violation.suite}] ${violation.kind}: ${violation.detail}`);
  }
  const verdict =
    result.violations.length === 0 ? "PASS" : `FAIL (${result.violations.length} violation(s))`;
  log(
    `Skipped-test guard: ${result.suitesChecked} protected suite(s), ${result.filesChecked} file(s), ${result.testsChecked} test(s) checked: ${verdict}`,
  );
  return result.violations.length === 0 ? EXIT_PASS : EXIT_VIOLATIONS;
}
