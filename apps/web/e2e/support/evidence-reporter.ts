import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { FullResult, Reporter } from "@playwright/test/reporter";
import { RUN_DIR_VARIABLE } from "./stack-env.js";

// Says where a run's evidence is (note N247): at the end of every run it writes reports/e2e/last-run.txt with the run's folder, and a run
// that did not pass (a failed test, a failed setup, a timeout, an interruption) prints the folder and what is in it.

export default class EvidenceReporter implements Reporter {
  onEnd(result: FullResult): void {
    const dir = process.env[RUN_DIR_VARIABLE];
    if (dir === undefined) return;
    mkdirSync(dir, { recursive: true });
    const reports = path.dirname(path.dirname(dir));
    writeFileSync(path.join(reports, "last-run.txt"), `${dir}\n${result.status}\n`);
    if (result.status !== "passed") {
      process.stdout.write(
        `\nThis run did not pass (${result.status}). Its evidence is kept in ${dir}\n` +
          `  artifacts/  the trace and the screenshot of each failed test\n` +
          `  logs/       api.log, worker.log and web.log of this run\n` +
          `  results.json\n` +
          `No later run writes to or deletes that folder (reports/ is git-ignored).\n`,
      );
    }
  }
}
