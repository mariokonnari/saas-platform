import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  JOB_CONTEXT_POWERS,
  jobContextUses,
  scanJobContextIssuers,
} from "../src/policy/job-context-issuers.js";
import { readFrom, shippedSourceFiles } from "../src/policy/verify-membership-callers.js";

// Exceptions-register row 24 (orgs-and-invites stop 4a): only the job layer issues a JobContext. The scan runs over the REAL file list;
// each fixture replaces the text of one real file, so it goes through exactly the path a real violation would.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const files = shippedSourceFiles(repoRoot);
const read = readFrom(repoRoot);
const fake = (target: string, text: string) => (file: string) =>
  file === target ? text : read(file);
const outside = (reader: (file: string) => string) =>
  scanJobContextIssuers(files, reader).outside.map((use) => `${use.file}:${use.name}`);

/** One fixture per form. Each must be reported, in an API file, a worker handler and a repository. */
const VIOLATIONS: Record<string, string> = {
  "issue, named":
    'import { issueJobContext } from "./jobs/job-context.js";\nawait issueJobContext(tx, id);',
  "issue, aliased": 'import { issueJobContext as pass } from "./jobs/job-context.js";',
  "issue, namespace":
    'import * as jc from "./jobs/job-context.js";\nawait jc.issueJobContext(tx, id);',
  "issue, computed": 'await layer["issueJobContext"](database, id);',
  "issue, dynamic": 'const { issueJobContext } = await import("./jobs/job-context.js");',
  "issue, require": 'const pass = require("./jobs/job-context.js").issueJobContext;',
  "withJob, member": "await layer.withJob(database, context, use);",
  "withJob, optional": "await layer?.withJob?.(database, context, use);",
  "assert, named": 'import { assertJobContext } from "./jobs/job-context.js";',
};

const CONTROLS: Record<string, string> = {
  "a comment":
    "// issueJobContext and withJob are the job layer's\n/* assertJobContext */ const a = 1;",
  "a longer name": "const withJobs = 1; const reissueJobContextLater = 2; const withJobScope = 3;",
};

describe("register row 24: who may issue a JobContext", () => {
  it("the scan reads the source of every workspace (so an empty list cannot pass)", () => {
    expect(files.length).toBeGreaterThan(80);
    for (const expected of [
      "apps/api/src/app.ts",
      "apps/worker/src/handlers.ts",
      "packages/db/src/jobs/worker.ts",
      "packages/db/src/repositories/invitations.ts",
    ]) {
      expect(files).toContain(expected);
    }
  });

  it("the real tree: no use outside the allowed files, and each allowed file does use its names", () => {
    const { outside: out, inside } = scanJobContextIssuers(files, read);
    expect(out).toEqual([]);
    const seen = new Set(inside.map((use) => `${use.name} ${use.file}`));
    for (const [name, allowed] of Object.entries(JOB_CONTEXT_POWERS)) {
      for (const file of allowed) expect(seen, `${name} in ${file}`).toContain(`${name} ${file}`);
    }
  });

  it("the allowed files are exact paths in packages/db and nothing else", () => {
    for (const allowed of Object.values(JOB_CONTEXT_POWERS)) {
      for (const file of allowed) expect(file).toMatch(/^packages\/db\/src\/[\w/-]+\.ts$/);
    }
    expect(JOB_CONTEXT_POWERS.withJob).not.toContain("packages/db/src/jobs/job-context.ts");
  });

  for (const target of [
    "apps/api/src/app.ts",
    "apps/worker/src/handlers.ts",
    "packages/db/src/repositories/invitations.ts",
  ]) {
    it.each(Object.entries(VIOLATIONS))(`CONTROL: %s in ${target} is reported`, (_, text) => {
      expect(outside(fake(target, text)).length).toBeGreaterThan(0);
      expect(outside(fake(target, text)).every((entry) => entry.startsWith(target))).toBe(true);
    });
  }

  it("CONTROL: the worker calling assertJobContext itself is reported (it may only issue and run)", () => {
    expect(outside(fake("packages/db/src/jobs/worker.ts", "assertJobContext(x);"))).toEqual([
      "packages/db/src/jobs/worker.ts:assertJobContext",
    ]);
  });

  it.each(Object.entries(CONTROLS))("a look-alike is not a use: %s", (_, text) => {
    expect(jobContextUses("apps/api/src/app.ts", text)).toEqual([]);
  });
});
