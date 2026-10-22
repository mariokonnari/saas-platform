import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildScriptViolations,
  lockfileVersions,
  singleVersionViolations,
} from "../src/policy/pnpm-policy.js";

// Two policies on pnpm's own files. Each has a negative control: a copy of the real file with one
// deliberate change, which the check must reject. A check that cannot fail proves nothing.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string) => readFileSync(path.join(repoRoot, file), "utf8");

const workspace = read("pnpm-workspace.yaml");
const lockfile = read("pnpm-lock.yaml");

describe("decision note N52: no dependency may run an install-time build script", () => {
  it("the real pnpm-workspace.yaml allows none", () => {
    expect(buildScriptViolations(workspace)).toEqual([]);
  });

  it("the real file names esbuild as denied, so the decision is visible (not silently ignored)", () => {
    expect(workspace).toMatch(/^allowBuilds:\n {2}esbuild: false$/m);
  });

  it("negative control: the real file with esbuild set to true is rejected", () => {
    const changed = workspace.replace("esbuild: false", "esbuild: true");
    expect(changed).not.toBe(workspace);
    expect(buildScriptViolations(changed)).toEqual([
      'allowBuilds lets esbuild run build scripts (value "true")',
    ]);
  });

  it.each([
    [
      "a second package set to true",
      (s: string) => s.replace("esbuild: false", "esbuild: false\n  fsevents: true"),
    ],
    [
      "a value that is not exactly false",
      (s: string) => s.replace("esbuild: false", "esbuild: yes"),
    ],
    [
      "a quoted package name set to true",
      (s: string) => s.replace("esbuild: false", "'esbuild@0.25.12': true"),
    ],
    ["dangerouslyAllowAllBuilds: true", (s: string) => `${s}dangerouslyAllowAllBuilds: true\n`],
    ["strictDepBuilds: false", (s: string) => `${s}strictDepBuilds: false\n`],
    [
      "the older onlyBuiltDependencies list",
      (s: string) => `${s}onlyBuiltDependencies:\n  - esbuild\n`,
    ],
    ["a permissions block", (s: string) => `${s}permissions:\n  build: true\n`],
    [
      "allowBuilds written as a flow map",
      (s: string) =>
        s.replace(/allowBuilds:\n {2}esbuild: false/, "allowBuilds: { esbuild: true }"),
    ],
  ])("negative control: %s is rejected", (_name, change) => {
    const changed = change(workspace);
    expect(changed).not.toBe(workspace);
    expect(buildScriptViolations(changed).length).toBeGreaterThan(0);
  });

  it("positive controls: no map at all, and a map that only denies, are accepted", () => {
    expect(buildScriptViolations("packages:\n  - apps/*\n")).toEqual([]);
    expect(buildScriptViolations("allowBuilds:\n  esbuild: false\n  fsevents: false\n")).toEqual(
      [],
    );
  });

  it("ignores a commented-out allowance (comments are not read by pnpm)", () => {
    expect(buildScriptViolations("allowBuilds:\n  esbuild: false\n  # fsevents: true\n")).toEqual(
      [],
    );
  });
});

describe("assumption 18 and the driver: the lockfile contains exactly one version of pg", () => {
  it("the real lockfile has exactly one pg", () => {
    expect(lockfileVersions(lockfile, "pg")).toEqual(["8.23.1"]);
    expect(singleVersionViolations(lockfile, "pg")).toEqual([]);
  });

  it("does not mistake pg-boss, pg-pool or @types/pg for pg", () => {
    expect(lockfileVersions(lockfile, "pg-boss")).toEqual(["12.38.0"]);
    expect(lockfileVersions(lockfile, "pg-pool")).toEqual(["3.14.0"]);
    expect(lockfileVersions(lockfile, "pg")).not.toContain("12.38.0");
  });

  it("negative control: the real lockfile with a second pg version added is rejected", () => {
    const changed = lockfile.replace(
      /^ {2}pg@8\.23\.1:$/m,
      "  pg@8.22.0:\n    resolution: {}\n\n  pg@8.23.1:",
    );
    expect(changed).not.toBe(lockfile);
    expect(singleVersionViolations(changed, "pg")).toEqual([
      "pg is installed in 2 versions: 8.22.0, 8.23.1",
    ]);
  });

  it("negative control: a lockfile without pg is rejected", () => {
    expect(singleVersionViolations("packages:\n\n  zod@4.6.7:\n", "pg")).toEqual([
      "pg is not in the lockfile",
    ]);
  });

  it("ignores a pg entry outside the packages section", () => {
    expect(lockfileVersions("importers:\n  pg@1.0.0:\npackages:\n  pg@2.0.0:\n", "pg")).toEqual([
      "2.0.0",
    ]);
  });
});
