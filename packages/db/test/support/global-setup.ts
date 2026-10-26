import type { TestProject } from "vitest/node";
import {
  buildTemplate,
  dropRunDatabases,
  newRunId,
  sweepStaleDatabases,
  type TemplateInfo,
} from "./harness.js";

// Vitest's global setup for the `packages/db` workspace (ADR 0008 rules 6 to 9, step c2). It runs once per
// `vitest run` in the main process, before any test file, and its teardown runs after the last one:
//   start: sweep what a crashed run left behind, build THIS run's template with the real `ops migrate`;
//   end:   drop the template and any clone of this run that a file did not drop.
// The test files receive the template through `inject`, never through an environment variable.

declare module "vitest" {
  export interface ProvidedContext {
    /** The template database of this run, from which every file makes its clone. */
    saasTemplate: TemplateInfo;
    /** The number of test files Vitest runs at once, as resolved from the configuration (see budget.ts). */
    saasMaxWorkers: number | null;
  }
}

let runId: string | undefined;

export async function setup(project: TestProject): Promise<void> {
  runId = newRunId();
  const swept = await sweepStaleDatabases();
  if (swept.length > 0) {
    console.warn(
      `harness: dropped ${swept.length} stale test database(s) from earlier runs: ${swept.join(", ")}`,
    );
  }
  const template = await buildTemplate(runId);
  project.provide("saasTemplate", template);
  project.provide("saasMaxWorkers", project.config.maxWorkers ?? null);
}

export async function teardown(): Promise<void> {
  if (runId === undefined) return;
  const dropped = await dropRunDatabases(runId);
  // The template is always one of them. Any other is a clone that a test file did not drop.
  const leftovers = dropped.filter((name) => !name.startsWith("saas_tpl_"));
  if (leftovers.length > 0) {
    console.warn(
      `harness: dropped ${leftovers.length} clone(s) that a test file left behind: ${leftovers.join(", ")}`,
    );
  }
}
