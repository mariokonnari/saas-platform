import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  auditExceptionViolations,
  buildScriptViolations,
  lockfileVersions,
  MINIMUM_RELEASE_AGE_MINUTES,
  releaseAgeViolations,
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

describe("decision note N204: no dependency version younger than 14 days, strictly", () => {
  const wellFormedEntry = [
    "minimumReleaseAgeExclude:",
    "  # reason: an urgent security fix for a dependency",
    "  # added: 2026-12-01",
    "  # remove when: the version is 14 days old",
    "  - example-package@1.2.3",
    "",
  ].join("\n");

  it("the real pnpm-workspace.yaml sets 20160 minutes, strict, and holds no exclusion", () => {
    expect(MINIMUM_RELEASE_AGE_MINUTES).toBe(20160);
    expect(workspace).toMatch(/^minimumReleaseAge: 20160$/m);
    expect(workspace).toMatch(/^minimumReleaseAgeStrict: true$/m);
    expect(workspace).not.toMatch(/^minimumReleaseAgeExclude:/m);
    expect(releaseAgeViolations(workspace)).toEqual([]);
  });

  it.each([
    [
      "the age set to one day",
      (s: string) => s.replace("minimumReleaseAge: 20160", "minimumReleaseAge: 1440"),
    ],
    [
      "the age set to zero",
      (s: string) => s.replace("minimumReleaseAge: 20160", "minimumReleaseAge: 0"),
    ],
    ["the age removed", (s: string) => s.replace(/^minimumReleaseAge: 20160\n/m, "")],
    [
      "strict set to false",
      (s: string) => s.replace("minimumReleaseAgeStrict: true", "minimumReleaseAgeStrict: false"),
    ],
    [
      "strict removed (left to a default)",
      (s: string) => s.replace(/^minimumReleaseAgeStrict: true\n/m, ""),
    ],
    [
      "an unreviewed minimumReleaseAge key",
      (s: string) => `${s}minimumReleaseAgeIgnoreMissingTime: true\n`,
    ],
    [
      "an exclusion with no comment",
      (s: string) => `${s}minimumReleaseAgeExclude:\n  - example-package@1.2.3\n`,
    ],
    [
      "an exclusion written as a flow list",
      (s: string) => `${s}minimumReleaseAgeExclude: [example-package]\n`,
    ],
  ])("negative control: %s is rejected", (_name, change) => {
    const changed = change(workspace);
    expect(changed).not.toBe(workspace);
    expect(releaseAgeViolations(changed).length).toBeGreaterThan(0);
  });

  it("an exclusion with a complete comment block above it is accepted (positive control)", () => {
    expect(releaseAgeViolations(`${workspace}${wellFormedEntry}`)).toEqual([]);
  });

  it.each([
    ["reason", "  # reason: an urgent security fix for a dependency\n", "reason:"],
    ["added", "  # added: 2026-12-01\n", "added: YYYY-MM-DD"],
    ["remove when", "  # remove when: the version is 14 days old\n", "remove when:"],
  ])("an exclusion whose comment lacks the %s is rejected, naming it", (_name, line, label) => {
    const changed = `${workspace}${wellFormedEntry.replace(line, "")}`;
    expect(changed).not.toBe(`${workspace}${wellFormedEntry}`);
    expect(releaseAgeViolations(changed).join("\n")).toContain(label);
  });

  it("a date that is not YYYY-MM-DD does not count, and a blank line cuts the comment off", () => {
    expect(
      releaseAgeViolations(`${workspace}${wellFormedEntry.replace("2026-12-01", "tomorrow")}`).join(
        "\n",
      ),
    ).toContain("added: YYYY-MM-DD");
    const cut = wellFormedEntry.replace("  - example", "\n  - example");
    expect(releaseAgeViolations(`${workspace}${cut}`).length).toBeGreaterThan(0);
  });

  it("each of several entries needs its own comment", () => {
    const second = `${wellFormedEntry}  - second-package@2.0.0\n`;
    const problems = releaseAgeViolations(`${workspace}${second}`);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("second-package@2.0.0");
  });

  it("the commented-out example line in the real file is not read as a list", () => {
    expect(workspace).toMatch(/^# minimumReleaseAgeExclude:$/m);
    expect(releaseAgeViolations(workspace)).toEqual([]);
  });
});

describe("note N435: the audit gate's one exception route, a decision note per advisory", () => {
  const brief = read("docs/project-brief.md");
  // A real advisory id (lodash 4.17.20, the gate's negative control in N435); it is not in the real brief.
  const ID = "GHSA-35jh-r3h4-6jhm";
  const entry = `auditConfig:\n  ignoreGhsas:\n    - ${ID}\n`;
  const noteWith = (text: string) => `${brief}\n| N999 | ${text} |\n`;

  it("the real pnpm-workspace.yaml has no audit key and no exception, and the real brief names no exception", () => {
    expect(workspace).not.toMatch(/^audit/im);
    expect(auditExceptionViolations(workspace, brief)).toEqual([]);
    expect(brief).not.toContain(ID);
  });

  it("positive control: an entry named by a decision note with its revisit condition is accepted", () => {
    expect(
      auditExceptionViolations(
        `${workspace}${entry}`,
        noteWith(
          `Audit exception ${ID}: not reachable from our code. Revisit when a fixed version is 14 days old.`,
        ),
      ),
    ).toEqual([]);
  });

  it("an empty flow list is accepted (no exception)", () => {
    expect(
      auditExceptionViolations(`${workspace}auditConfig:\n  ignoreGhsas: []\n`, brief),
    ).toEqual([]);
  });

  it.each([
    ["the entry with no note at all", `${workspace}${entry}`, brief, "named by no decision note"],
    [
      "a note that names it with no revisit condition",
      `${workspace}${entry}`,
      noteWith(`Audit exception ${ID}: not reachable from our code.`),
      "named by no decision note",
    ],
    [
      "the marker and its revisit condition in the brief, but not in a note row",
      `${workspace}${entry}`,
      `${brief}\nAudit exception ${ID}: revisit when fixed.\n`,
      "named by no decision note",
    ],
    [
      "a row that names the id for another reason and says 'revisit when' about something else (no marker)",
      `${workspace}${entry}`,
      noteWith(`${ID} was fixed by an upgrade. The dev advisories: revisit when eslint updates.`),
      "named by no decision note",
    ],
    [
      "a marker whose revisit condition belongs to the NEXT marker",
      `${workspace}${entry}`,
      noteWith(
        `Audit exception ${ID}: unreachable. Audit exception GHSA-r5fr-rjxr-66jc: revisit when fixed.`,
      ),
      "named by no decision note",
    ],
    [
      "the key written with a space before its colon (valid YAML; a template-string escape once made the check skip it)",
      `${workspace}auditConfig :\n  ignoreGhsas:\n    - ${ID}\n`,
      brief,
      "named by no decision note",
    ],
    [
      "auditLevel: critical (lets the gate pass on a high advisory, shown on the fixture)",
      `${workspace}auditLevel: critical\n`,
      brief,
      "auditLevel is present",
    ],
    [
      "another key under auditConfig",
      `${workspace}auditConfig:\n  ignoreUnfixable: true\n`,
      brief,
      "auditConfig.ignoreUnfixable has not been reviewed",
    ],
    [
      "the list written as a flow list",
      `${workspace}auditConfig:\n  ignoreGhsas: [${ID}]\n`,
      noteWith(`Audit exception ${ID}. Revisit when fixed.`),
      "not written as a block list",
    ],
    [
      "auditConfig written as a flow map",
      `${workspace}auditConfig: { ignoreGhsas: [${ID}] }\n`,
      noteWith(`Audit exception ${ID}. Revisit when fixed.`),
      "not written as a block",
    ],
    [
      "an entry that is not a GHSA id",
      `${workspace}auditConfig:\n  ignoreGhsas:\n    - CVE-2021-23337\n`,
      noteWith("Audit exception CVE-2021-23337. Revisit when fixed."),
      "is not a GHSA id",
    ],
  ])("negative control: %s is rejected", (_name, changedWorkspace, changedBrief, expected) => {
    expect(changedWorkspace).not.toBe(workspace);
    expect(auditExceptionViolations(changedWorkspace, changedBrief).join("\n")).toContain(expected);
  });

  it("each of several entries needs its own note", () => {
    const second = "GHSA-r5fr-rjxr-66jc";
    const problems = auditExceptionViolations(
      `${workspace}${entry}    - ${second}\n`,
      noteWith(`Audit exception ${ID}. Revisit when fixed.`),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(second);
  });
});
