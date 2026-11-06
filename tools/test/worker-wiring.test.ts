import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { poolWiringProblems } from "../src/policy/worker-wiring.js";

// The worker's pool wiring (jobs-and-email sub-step 5b): apps/worker/src/main.ts must size its Database with the
// worker's own rule, `jobWorkerPoolSize()`, written directly as the `max` of `createDatabase`. The samples are in-memory
// strings; the real file must pass, and a copy of it with a literal number must be flagged.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const MAIN = "apps/worker/src/main.ts";
const realMain = () => readFileSync(path.join(repoRoot, MAIN), "utf8");

const IMPORT = 'import { createDatabase, createJobWorker, jobWorkerPoolSize } from "@saas/db";';
const sample = (call: string, imports = IMPORT) => `${imports}\nconst database = ${call};\n`;

describe("poolWiringProblems", () => {
  it("accepts the rule written directly as the max of createDatabase", () => {
    expect(
      poolWiringProblems(
        sample("createDatabase({ connectionString: url, max: jobWorkerPoolSize(), onError })"),
      ),
    ).toEqual([]);
    // Spacing and a nested call before it do not matter.
    expect(
      poolWiringProblems(
        sample(
          "createDatabase({ connectionString: pick(a, b), max:jobWorkerPoolSize( ), onError })",
        ),
      ),
    ).toEqual([]);
  });

  it.each([
    ["a literal number", "createDatabase({ connectionString: url, max: 12, onError })"],
    ["a literal that happens to be right", "createDatabase({ max: 8, onError })"],
    [
      "no max at all (the driver's default of 10)",
      "createDatabase({ connectionString: url, onError })",
    ],
    ["a variable", "createDatabase({ max: size, onError })"],
    ["another function", "createDatabase({ max: poolSizeFor(JOB_QUEUES), onError })"],
    [
      "the rule's name as a property of something else",
      "createDatabase({ max: other.jobWorkerPoolSize(), onError })",
    ],
    [
      "the rule in a different property",
      "createDatabase({ max: 3, idle: jobWorkerPoolSize(), onError })",
    ],
  ])("flags %s", (_what, call) => {
    expect(poolWiringProblems(sample(call))).toHaveLength(1);
  });

  it("flags a rule that is not imported from @saas/db (a local function of the same name), and a missing call", () => {
    expect(
      poolWiringProblems(
        sample(
          "createDatabase({ max: jobWorkerPoolSize() })",
          'import { createDatabase } from "@saas/db";',
        ),
      ),
    ).toEqual(['jobWorkerPoolSize is not imported from "@saas/db"']);
    expect(poolWiringProblems(`${IMPORT}\nconst x = 1;\n`)).toEqual([
      "there is no createDatabase(...) call",
    ]);
  });

  it("ignores a correct-looking call inside a comment", () => {
    const source = `${IMPORT}\n// createDatabase({ max: jobWorkerPoolSize() })\nconst database = createDatabase({ max: 4 });\n`;
    expect(poolWiringProblems(source)).toHaveLength(1);
  });
});

describe("the real apps/worker/src/main.ts", () => {
  it("sizes its Database with jobWorkerPoolSize()", () => {
    const source = realMain();
    expect(source).toContain("createDatabase(");
    expect(poolWiringProblems(source)).toEqual([]);
  });

  it("a copy with a literal number as max is flagged", () => {
    const changed = realMain().replace("max: jobWorkerPoolSize(),", "max: 12,");
    expect(changed).not.toBe(realMain());
    expect(poolWiringProblems(changed)).toHaveLength(1);
  });
});
