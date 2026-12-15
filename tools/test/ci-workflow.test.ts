import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The CI workflow is security-relevant code: it decides what runs on every push and what a pull request
// may touch. These tests read it as text (a YAML parser would be a new dependency) and fail if a policy
// the owner decided is weakened. They check the file, not GitHub: that the workflow runs there is shown
// by its first run.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string) =>
  readFileSync(path.join(repoRoot, file), "utf8").replace(/\r\n/g, "\n");

const workflow = read(".github/workflows/ci.yml");
const allLines = workflow.split("\n");
/** Lines that are not blank and not comments: what GitHub actually reads. */
const codeLines = allLines.filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));
const code = codeLines.join("\n");

// actions/cache and actions/upload-artifact: the e2e job's browser cache and its evidence on failure (auth stop 8b, in the landing
// row the owner approved with stop 8a; note N249). Each is used once, in e2e, and pinned by the tests below.
const ALLOWED_ACTIONS = [
  "actions/checkout",
  "actions/setup-node",
  "pnpm/action-setup",
  "actions/cache",
  "actions/upload-artifact",
];
// image: going-public stop 3 (notes N437 and N438), the production image built and run.
/** The jobs that set up a repository: checkout, pnpm, Node and a frozen install each. */
const SETUP_JOB_NAMES = ["check", "guard", "signals", "e2e", "image"];
const SETUP_JOBS = SETUP_JOB_NAMES.length;
// secret-scan: going-public stop 9 (ADR 0017, notes N442 and N443), Gitleaks over every new commit. It checks out the
// repository with its whole history and runs a pinned image; it sets up neither pnpm nor Node.
const SCAN_JOB = "secret-scan";
const JOB_NAMES = [...SETUP_JOB_NAMES, SCAN_JOB];

interface Step {
  job: string;
  lines: string[];
}

/** The code lines of a workflow text, its jobs, and each job's steps (a step starts at `      - name:`). */
function parseWorkflow(workflowText: string): {
  lines: string[];
  jobs: Map<string, string[]>;
  steps: Step[];
} {
  const lines = workflowText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));
  const perJob = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of lines.slice(lines.indexOf("jobs:") + 1)) {
    const header = /^ {2}([a-z][a-z0-9-]*):\s*$/.exec(line);
    if (header) perJob.set(header[1]!, (current = []));
    else current?.push(line);
  }
  const steps: Step[] = [];
  for (const [job, body] of perJob) {
    let step: Step | undefined;
    let inSteps = false;
    for (const line of body) {
      if (line === "    steps:") inSteps = true;
      else if (/^ {4}\S/.test(line)) inSteps = false;
      if (!inSteps) continue;
      if (/^ {6}- /.test(line)) steps.push((step = { job, lines: [line] }));
      else step?.lines.push(line);
    }
  }
  return { lines, jobs: perJob, steps };
}

/**
 * Every `if:` of the workflow (N40, auth stop 8b). None on a job, and on steps exactly one: `if: failure()` on the e2e job's evidence
 * upload, which can only ADD a step to a job that has already failed. Any other condition can skip work and look like a pass. A
 * function of the text, so each rule is shown to fail on a changed copy.
 */
function conditionProblems(workflowText: string): string[] {
  const { lines, jobs: perJob, steps } = parseWorkflow(workflowText);
  const problems: string[] = [];
  if (lines.some((line) => line.includes("continue-on-error"))) {
    problems.push("continue-on-error is used");
  }
  for (const [job, body] of perJob) {
    if (body.some((line) => /^ {4}if:/.test(line))) problems.push(`the job ${job} has an if:`);
  }
  const isCondition = (line: string) => /^\s*(-\s+)?if:/.test(line);
  let allowed = 0;
  let inSteps = 0;
  for (const step of steps) {
    for (const line of step.lines.filter(isCondition)) {
      inSteps += 1;
      const isUpload = step.lines.some((l) => /^ {8}uses: actions\/upload-artifact@/.test(l));
      if (line === "        if: failure()" && step.job === "e2e" && isUpload) allowed += 1;
      else problems.push(`a step of ${step.job} has the condition "${line.trim()}"`);
    }
  }
  const onJobs = [...perJob.values()].flat().filter((line) => /^ {4}if:/.test(line)).length;
  if (lines.filter(isCondition).length !== inSteps + onJobs) {
    problems.push("an if: that is neither on a job nor on a step");
  }
  if (allowed !== 1) {
    problems.push(`expected one "if: failure()" on the e2e evidence upload, found ${allowed}`);
  }
  return problems;
}

/**
 * Why the workflow's audit gate (going-public stop 2, note N435) is missing or weakened. `check` must run exactly
 * `pnpm audit --prod`, as a step of two lines (its name and that command), right after the install and before lint. No other
 * step runs `pnpm audit`, and nothing in the workflow may raise the failure threshold: on the fixture of N435, `--audit-level
 * critical` and the variable `pnpm_config_audit_level=critical` each let the gate pass on two high advisories, and
 * `--ignore-registry-errors` turns a registry failure into a pass. The one exception route is auditConfig.ignoreGhsas
 * (tools/test/pnpm-policy.test.ts).
 */
function auditGateProblems(workflowText: string): string[] {
  const { lines, steps } = parseWorkflow(workflowText);
  const problems: string[] = [];
  const RUN = "        run: pnpm audit --prod";
  const audits = steps.filter((step) => step.lines.some((line) => /pnpm audit\b/.test(line)));
  if (audits.length !== 1)
    problems.push(`expected one step that runs pnpm audit, found ${audits.length}`);
  const gate = audits[0];
  if (gate !== undefined) {
    if (gate.job !== "check") problems.push(`the audit runs in ${gate.job}, not in check`);
    if (gate.lines.length !== 2 || gate.lines[1] !== RUN) {
      problems.push(
        `the audit step is not exactly a name and "${RUN.trim()}": ${JSON.stringify(gate.lines)}`,
      );
    }
    const check = steps.filter((step) => step.job === "check");
    const at = (pattern: RegExp) =>
      check.findIndex((step) => step.lines.some((line) => pattern.test(line)));
    const install = at(/run: pnpm install --frozen-lockfile$/);
    const audit = check.indexOf(gate);
    const lint = at(/run: pnpm lint$/);
    if (!(install >= 0 && audit === install + 1 && lint === audit + 1)) {
      problems.push(
        "the audit is not the step right after the install and right before lint in check",
      );
    }
  }
  for (const [pattern, what] of [
    [/audit.?level/i, "an audit level"],
    [/npm_config_/i, "a pnpm_config_ or npm_config_ variable"],
    [/--ignore-registry-errors/, "--ignore-registry-errors"],
    // Gitleaks' --ignore-gitleaks-allow (the secret scan, N443) turns an allowance OFF, so it is the one exempt spelling.
    [/--ignore\b(?!-gitleaks-allow\b)/, "an --ignore flag"],
  ] as const) {
    if (lines.some((line) => pattern.test(line))) problems.push(`the workflow sets ${what}`);
  }
  return problems;
}

/** The lines of each job, found by its two-space-indented name under `jobs:`. */
function jobs(): Map<string, string[]> {
  const start = codeLines.findIndex((line) => line === "jobs:");
  const found = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of codeLines.slice(start + 1)) {
    const header = /^ {2}([a-z][a-z0-9-]*):\s*$/.exec(line);
    if (header) {
      current = [];
      found.set(header[1]!, current);
    } else current?.push(line);
  }
  return found;
}

const indexOfLine = (lines: string[], pattern: RegExp) =>
  lines.findIndex((line) => pattern.test(line));

describe("ADR 0008: the CI workflow, triggers and permissions", () => {
  it("runs on a push to main and on pull requests, and on nothing riskier", () => {
    expect(code).toMatch(/^on:\n {2}push:\n {4}branches: \[main\]\n {2}pull_request:\n/m);
    for (const risky of ["pull_request_target", "workflow_run", "issue_comment"]) {
      expect(code, risky).not.toContain(risky);
    }
  });

  // The workflow-wide block is the single source; the secret scan repeats it on its own job (the owner's decision in stop 9,
  // N443), and no other permissions block may exist.
  it("gives the whole workflow read-only contents and nothing else; secret-scan repeats exactly that", () => {
    const at = codeLines.indexOf("permissions:");
    expect(at).toBeGreaterThan(-1);
    expect(codeLines[at + 1]).toBe("  contents: read");
    expect(codeLines[at + 2]).toMatch(/^\S/); // no further permission after contents: read
    const blocks = codeLines.filter((line) => /^\s*permissions:/.test(line));
    expect(blocks).toEqual(["permissions:", "    permissions:"]);
    const scan = jobs().get(SCAN_JOB)!;
    const own = scan.indexOf("    permissions:");
    expect(own).toBeGreaterThan(-1);
    expect(scan[own + 1]).toBe("      contents: read");
    expect(scan[own + 2]).toMatch(/^ {4}\S/); // no further permission in the job's block
    expect(code).not.toMatch(/:\s*write\b/);
    expect(code).not.toContain("write-all");
  });

  it("uses no secret and no token", () => {
    for (const forbidden of ["secrets.", "GITHUB_TOKEN", "id-token"]) {
      expect(code, forbidden).not.toContain(forbidden);
    }
  });

  it("cancels a superseded run on the same branch", () => {
    expect(code).toMatch(
      /^concurrency:\n {2}group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}\n {2}cancel-in-progress: true\n/m,
    );
  });
});

describe("ADR 0008: the CI workflow, jobs", () => {
  it("has exactly the jobs check, guard, signals, e2e, image and secret-scan", () => {
    expect([...jobs().keys()]).toEqual(JOB_NAMES);
  });

  it.each(JOB_NAMES)("%s runs on a pinned runner image with a timeout", (name) => {
    const lines = jobs().get(name)!;
    expect(lines).toContain("    runs-on: ubuntu-24.04");
    const timeout = lines.map((line) => /^ {4}timeout-minutes: (\d+)$/.exec(line)).find(Boolean);
    expect(timeout, `${name} needs timeout-minutes`).toBeTruthy();
    expect(Number(timeout![1])).toBeLessThanOrEqual(30);
  });

  it("has no skip condition and nothing that lets a failure pass: the one if: is failure() on the e2e evidence upload", () => {
    expect(conditionProblems(workflow)).toEqual([]);
    expect(code).not.toContain("continue-on-error");
  });

  const UPLOAD_IF = "        if: failure()\n        uses: actions/upload-artifact@";
  it.each([
    [
      "a skip condition on a job",
      (text: string) => text.replace("    name: e2e\n", "    name: e2e\n    if: false\n"),
      "the job e2e has an if:",
    ],
    [
      "always() instead of failure() on the upload",
      (text: string) => text.replace(UPLOAD_IF, UPLOAD_IF.replace("failure()", "always()")),
      'a step of e2e has the condition "if: always()"',
    ],
    [
      "the condition removed from the upload (evidence on every run)",
      (text: string) => text.replace("        if: failure()\n", ""),
      'expected one "if: failure()" on the e2e evidence upload, found 0',
    ],
    [
      "a condition on the step that runs the suite",
      (text: string) =>
        text.replace(
          "        run: pnpm --filter @saas/web run e2e\n",
          "        if: github.event_name == 'push'\n        run: pnpm --filter @saas/web run e2e\n",
        ),
      "a step of e2e has the condition \"if: github.event_name == 'push'\"",
    ],
    [
      "failure() on a step of another job",
      (text: string) =>
        text.replace(
          "        run: pnpm guard\n",
          "        if: failure()\n        run: pnpm guard\n",
        ),
      'a step of guard has the condition "if: failure()"',
    ],
    [
      "continue-on-error on the suite",
      (text: string) =>
        text.replace(
          "        run: pnpm --filter @saas/web run e2e\n",
          "        continue-on-error: true\n        run: pnpm --filter @saas/web run e2e\n",
        ),
      "continue-on-error is used",
    ],
  ])("negative control: %s is rejected", (_name, mutate, expected) => {
    const changed = mutate(workflow);
    expect(changed).not.toBe(workflow);
    expect(conditionProblems(changed).join("\n")).toContain(expected);
  });

  it("check runs lint, typecheck, build and test, in that order", () => {
    const lines = jobs().get("check")!;
    const order = ["pnpm lint", "pnpm typecheck", "pnpm build", "pnpm test"].map((command) =>
      indexOfLine(lines, new RegExp(`run: ${command}$`)),
    );
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("check audits the production dependencies with exactly `pnpm audit --prod`, right after the install (note N435)", () => {
    expect(auditGateProblems(workflow)).toEqual([]);
  });

  it.each([
    [
      "the step removed",
      (s: string) =>
        s.replace(
          /\n {6}- name: Audit the production dependencies\n {8}run: pnpm audit --prod\n/,
          "\n",
        ),
      "found 0",
    ],
    [
      "a raised audit level on the command",
      (s: string) =>
        s.replace("run: pnpm audit --prod", "run: pnpm audit --prod --audit-level critical"),
      "an audit level",
    ],
    [
      "registry errors ignored",
      (s: string) =>
        s.replace("run: pnpm audit --prod", "run: pnpm audit --prod --ignore-registry-errors"),
      "--ignore-registry-errors",
    ],
    [
      "an advisory ignored on the command",
      (s: string) =>
        s.replace("run: pnpm audit --prod", "run: pnpm audit --prod --ignore GHSA-35jh-r3h4-6jhm"),
      "an --ignore flag",
    ],
    [
      "an advisory ignored with --ignore= (the exemption is only Gitleaks' --ignore-gitleaks-allow)",
      (s: string) =>
        s.replace("run: pnpm audit --prod", "run: pnpm audit --prod --ignore=GHSA-35jh-r3h4-6jhm"),
      "an --ignore flag",
    ],
    [
      "the level raised by a variable on the step",
      (s: string) =>
        s.replace(
          "run: pnpm audit --prod",
          "run: pnpm audit --prod\n        env:\n          pnpm_config_audit_level: critical",
        ),
      "a pnpm_config_ or npm_config_ variable",
    ],
    [
      "a failure swallowed in the shell",
      (s: string) => s.replace("run: pnpm audit --prod", "run: pnpm audit --prod || true"),
      "not exactly a name",
    ],
    [
      "the audit moved after the tests",
      (s: string) =>
        s
          .replace(
            /\n {6}- name: Audit the production dependencies\n {8}run: pnpm audit --prod\n/,
            "\n",
          )
          .replace(
            "        run: pnpm test\n",
            "        run: pnpm test\n\n      - name: Audit the production dependencies\n        run: pnpm audit --prod\n",
          ),
      "right after the install",
    ],
  ])("negative control: %s is rejected", (_name, change, expected) => {
    const changed = change(workflow);
    expect(changed).not.toBe(workflow);
    expect(auditGateProblems(changed).join("\n")).toContain(expected);
  });

  it("guard is its own job: the tests write the reports, then pnpm guard reads them", () => {
    const lines = jobs().get("guard")!;
    const test = indexOfLine(lines, /run: pnpm test$/);
    const guard = indexOfLine(lines, /run: pnpm guard$/);
    expect(test).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(test);
    expect(jobs().get("check")!.join("\n")).not.toContain("pnpm guard");
  });

  it("signals is its own job and runs pnpm signals", () => {
    expect(indexOfLine(jobs().get("signals")!, /run: pnpm signals$/)).toBeGreaterThan(-1);
  });

  it("signals prepares its database like a deploy, in this order: install, compile, ops bootstrap, ops migrate, then the check", () => {
    const lines = jobs().get("signals")!;
    const order = [
      /run: pnpm install --frozen-lockfile$/,
      /run: pnpm exec tsc -b$/,
      /run: pnpm --filter @saas\/ops bootstrap$/,
      /run: pnpm --filter @saas\/ops migrate$/,
      /run: pnpm signals$/,
    ].map((pattern) => indexOfLine(lines, pattern));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("e2e runs, in this order: install, the playwright-core version, the cache, the browser, build, the suite, and the upload last", () => {
    const lines = jobs().get("e2e")!;
    const order = [
      /run: pnpm install --frozen-lockfile$/,
      /^ {8}id: playwright$/,
      /uses: actions\/cache@/,
      /run: pnpm --filter @saas\/web exec playwright install --with-deps chromium$/,
      /run: pnpm build$/,
      /run: pnpm --filter @saas\/web run e2e$/,
      /uses: actions\/upload-artifact@/,
    ].map((pattern) => indexOfLine(lines, pattern));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const steps = parseWorkflow(workflow).steps.filter((step) => step.job === "e2e");
    expect(steps.at(-1)!.lines.join("\n")).toContain("uses: actions/upload-artifact@");
  });

  it("image runs, in this order: install, the browser, then pnpm image, with no service and no variable (the check makes its own database)", () => {
    const lines = jobs().get("image")!;
    const order = [
      /run: pnpm install --frozen-lockfile$/,
      /run: pnpm --filter @saas\/web exec playwright install --with-deps chromium$/,
      /run: pnpm image$/,
    ].map((pattern) => indexOfLine(lines, pattern));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(lines).not.toContain("    services:");
    expect(lines.filter((line) => /^\s+env:/.test(line))).toEqual([]);
    const steps = parseWorkflow(workflow).steps.filter((step) => step.job === "image");
    expect(steps.at(-1)!.lines.join("\n")).toContain("run: pnpm image");
  });

  it("pnpm image compiles first, then runs the compiled image check", () => {
    const root = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts;
    expect(root["image"]).toBe("tsc -b && node tools/dist/src/image/main.js");
  });

  it("e2e's two last commands are the root `pnpm e2e` split in two, so the build step gets no credential", () => {
    const root = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts;
    const web = (JSON.parse(read("apps/web/package.json")) as { scripts: Record<string, string> })
      .scripts;
    expect(root["e2e"]).toBe("pnpm build && pnpm --filter @saas/web run e2e");
    expect(web["e2e"]).toBe("playwright test");
  });

  it("every script the workflow runs exists in package.json", () => {
    const scripts = (JSON.parse(read("package.json")) as { scripts: Record<string, string> })
      .scripts;
    const used = [...code.matchAll(/run: pnpm ([a-z:]+)$/gm)].map((match) => match[1]!);
    expect(used.length).toBeGreaterThan(5);
    for (const script of used)
      expect(scripts[script], `package.json script "${script}"`).toBeDefined();
  });
});

describe("ADR 0008: the CI workflow, supply chain", () => {
  const usesLines = codeLines.filter((line) => /\buses:/.test(line));

  it("uses only first-party actions, each pinned to a full commit SHA with its version in a comment", () => {
    // three setup actions per setup job, e2e's cache and upload, and secret-scan's checkout
    expect(usesLines).toHaveLength(SETUP_JOBS * 3 + 2 + 1);
    for (const line of usesLines) {
      const match = /^\s+- ?name: .*$|^\s+uses: ([\w./-]+)@([0-9a-f]{40}) # (v\d+\.\d+\.\d+)$/.exec(
        line,
      );
      expect(match, `an unpinned or unversioned action: ${line}`).toBeTruthy();
      expect(ALLOWED_ACTIONS, line).toContain(match![1]);
    }
  });

  it("uses each action at one SHA only, so the jobs cannot drift apart", () => {
    const pins = new Map<string, Set<string>>();
    for (const line of usesLines) {
      const match = /uses: ([\w./-]+)@([0-9a-f]{40})/.exec(line)!;
      pins.set(match[1]!, (pins.get(match[1]!) ?? new Set()).add(match[2]!));
    }
    expect([...pins.keys()].sort()).toEqual([...ALLOWED_ACTIONS].sort());
    for (const [action, shas] of pins) expect(shas.size, action).toBe(1);
  });

  it("never leaves the checkout's credentials in the git config", () => {
    const checkouts = codeLines.flatMap((line, index) =>
      line.includes("actions/checkout@") ? [index] : [],
    );
    expect(checkouts).toHaveLength(SETUP_JOBS + 1); // and secret-scan's
    for (const index of checkouts) {
      expect(codeLines.slice(index + 1, index + 3)).toContain(
        "          persist-credentials: false",
      );
    }
  });

  it("takes Node from .node-version and pnpm from package.json, and never turns on dependency caching", () => {
    const nodeSetups = codeLines.filter((line) => line.includes("actions/setup-node@"));
    expect(nodeSetups).toHaveLength(SETUP_JOBS);
    expect(
      codeLines.filter((line) => line.trim() === "node-version-file: .node-version"),
    ).toHaveLength(SETUP_JOBS);
    expect(codeLines.filter((line) => line.trim() === "package-manager-cache: false")).toHaveLength(
      SETUP_JOBS,
    );
    expect(code).not.toMatch(/^\s+node-version:/m);
    expect(code).not.toMatch(/^\s+cache:/m);
    expect(code).not.toMatch(/^\s+version:/m); // pnpm/action-setup must read "packageManager"
    expect(existsSync(path.join(repoRoot, ".node-version"))).toBe(true);
    expect((JSON.parse(read("package.json")) as { packageManager: string }).packageManager).toMatch(
      /^pnpm@\d+\.\d+\.\d+$/,
    );
  });

  it("installs only from the lockfile, in every job, and the browser only as Chromium in e2e and image", () => {
    const PNPM_INSTALL = "run: pnpm install --frozen-lockfile";
    const BROWSER_INSTALL =
      "run: pnpm --filter @saas/web exec playwright install --with-deps chromium";
    const installs = codeLines.filter((line) => /\binstall\b/.test(line) && /run:/.test(line));
    expect(installs.map((line) => line.trim()).sort()).toEqual(
      [...Array<string>(SETUP_JOBS).fill(PNPM_INSTALL), BROWSER_INSTALL, BROWSER_INSTALL].sort(),
    );
    for (const job of ["e2e", "image"]) {
      expect(
        jobs()
          .get(job)!
          .map((line) => line.trim()),
      ).toContain(BROWSER_INSTALL);
    }
    expect(code).not.toContain("--no-frozen-lockfile");
    expect(code).not.toMatch(/\bpnpm (i|add|update|up)\b/);
  });

  it("caches one thing, e2e's Chromium, under the exact playwright-core version of the lockfile and no fallback key", () => {
    const caches = codeLines.filter((line) => /uses: actions\/cache@/.test(line));
    expect(caches).toHaveLength(1);
    const step = parseWorkflow(workflow).steps.find((s) =>
      s.lines.some((line) => /uses: actions\/cache@/.test(line)),
    )!;
    expect(step.job).toBe("e2e");
    expect(step.lines.slice(2)).toEqual([
      "        with:",
      "          path: ~/.cache/ms-playwright",
      "          key: playwright-chromium-${{ runner.os }}-${{ runner.arch }}-${{ steps.playwright.outputs.version }}",
    ]);
    // No restore-keys (a prefix match could restore another version's folder), nothing that saves a failed job's cache.
    expect(code).not.toMatch(/restore-keys|save-always|actions\/cache\/(save|restore)@/);
    // The version step reads playwright-core from the lockfile, which the frozen install follows; there is exactly one.
    const version = parseWorkflow(workflow).steps.find((s) =>
      s.lines.includes("        id: playwright"),
    )!;
    expect(version.lines.join("\n")).toContain(
      "sed -nE 's/^  playwright-core@([0-9]+\\.[0-9]+\\.[0-9]+):.*$/\\1/p' pnpm-lock.yaml | sort -u",
    );
    const inLockfile = new Set(
      [...read("pnpm-lock.yaml").matchAll(/^ {2}playwright-core@(\d+\.\d+\.\d+):/gm)].map(
        (match) => match[1],
      ),
    );
    expect(inLockfile.size).toBe(1);
  });

  it("uploads evidence only from a failed e2e run: the run folders, for 7 days", () => {
    const uploads = parseWorkflow(workflow).steps.filter((s) =>
      s.lines.some((line) => /uses: actions\/upload-artifact@/.test(line)),
    );
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.job).toBe("e2e");
    expect(uploads[0]!.lines.slice(1)).toEqual([
      "        if: failure()",
      expect.stringMatching(/^ {8}uses: actions\/upload-artifact@[0-9a-f]{40} # v\d+\.\d+\.\d+$/),
      "        with:",
      "          name: e2e-evidence-attempt-${{ github.run_attempt }}",
      "          path: reports/e2e/",
      "          if-no-files-found: warn",
      "          retention-days: 7",
    ]);
    // The folder the suite writes (playwright.config.ts: reports/e2e at the repository root, git-ignored).
    expect(read("apps/web/playwright.config.ts")).toContain(
      'runDir(path.resolve(here, "../../reports/e2e"))',
    );
  });

  it("never bypasses pnpm's release-age safeguard or its checks", () => {
    for (const forbidden of [
      /minimum-?release-?age/i,
      /--config\./,
      /pnpm config set/,
      /--ignore-scripts/,
      /--force/,
    ]) {
      expect(code, String(forbidden)).not.toMatch(forbidden);
    }
  });
});

describe("ADR 0008: the CI workflow, PostgreSQL service and Playwright", () => {
  it("uses the exact image tag of compose.yaml, everywhere it names one", () => {
    const composeTag = /^\s+image: (postgres:\S+)$/m.exec(read("compose.yaml"))![1]!;
    expect(composeTag).toMatch(/^postgres:\d+\.\d+-\w+$/); // exact: no latest, no bare major
    const mentions = [...code.matchAll(/postgres:[\w.-]+/g)].map((match) => match[0]);
    // The service image of each job that has one (every job but image, whose check starts its own TLS PostgreSQL at the tag of compose.yaml,
    // tools/test/image.test.ts), and check's docker filter (twice).
    expect(mentions).toHaveLength(SETUP_JOBS - 1 + 2);
    for (const mention of mentions) expect(mention).toBe(composeTag);
  });

  it("gives e2e a Mailpit service at the exact tag of compose.yaml, health-checked, on the suite's default ports", () => {
    const composeTag = /^\s+image: (axllent\/mailpit:\S+)$/m.exec(read("compose.yaml"))![1]!;
    expect(composeTag).toMatch(/^axllent\/mailpit:v\d+\.\d+\.\d+$/);
    expect([...code.matchAll(/axllent\/mailpit:\S+/g)].map((match) => match[0])).toEqual([
      composeTag,
    ]);
    const lines = jobs().get("e2e")!;
    const at = lines.indexOf("      mailpit:");
    expect(at).toBeGreaterThan(-1);
    expect(lines.slice(at + 1, lines.indexOf("    steps:"))).toEqual([
      `        image: ${composeTag}`,
      "        ports:",
      "          - 1025:1025",
      "          - 8025:8025",
      "        options: >-",
      '          --health-cmd "/mailpit readyz"',
      "          --health-interval 5s",
      "          --health-timeout 3s",
      "          --health-retries 10",
    ]);
    // The ports the suite reads when nothing overrides them (mailpitFrom in apps/web/e2e/support/stack-env.ts).
    const stackEnv = read("apps/web/e2e/support/stack-env.ts");
    expect(stackEnv).toContain('port(source, "MAILPIT_SMTP_PORT", 1025)');
    expect(stackEnv).toContain('port(source, "MAILPIT_UI_PORT", 8025)');
  });

  // The housekeeping pull request of the projects step (D0, N398; the landing row "The local compose services stop overnight", N363): both
  // local services come back after a crash or a restart of Docker Desktop, and stay stopped after `docker compose stop`. Read per service
  // block, as code (a commented-out line does not count), so a policy moved to the wrong service, deleted or weakened fails here.
  it("restarts both local services unless they were stopped by hand (compose.yaml)", () => {
    const compose = read("compose.yaml").split("\n");
    const blockOf = (service: string): string[] => {
      const start = compose.indexOf(`  ${service}:`);
      expect(start, `the ${service} service`).toBeGreaterThan(-1);
      const rest = compose.slice(start + 1);
      const end = rest.findIndex((line) => /^ {0,2}\S/.test(line));
      return (end === -1 ? rest : rest.slice(0, end)).filter(
        (line) => line.trim() !== "" && !line.trim().startsWith("#"),
      );
    };
    for (const service of ["postgres", "mailpit"]) {
      const policies = blockOf(service).filter((line) => /^\s+restart:/.test(line));
      expect(policies, service).toEqual(["    restart: unless-stopped"]);
    }
  });

  it("gives the service a health check and fake credentials, and shows the server version", () => {
    const check = jobs().get("check")!.join("\n");
    expect(check).toContain("--health-cmd");
    expect(check).toContain("POSTGRES_PASSWORD: ci-only-not-a-secret");
    expect(check).toContain("SHOW server_version_num");
    expect(check).toContain("SELECT version()");
    expect(check).toMatch(/18\?\?\?\?\) ;;/);
  });

  // Since going-public stop 3 the image job also runs a browser, against the running container (apps/web/e2e-image).
  it("runs Playwright only in e2e and image", () => {
    for (const [name, lines] of jobs()) {
      if (name !== "e2e" && name !== "image")
        expect(lines.join("\n").toLowerCase(), name).not.toContain("playwright");
    }
  });
});

// The database in CI (sub-step D of the runnable spike, reworked in step c2). The tests of packages/db need a
// real PostgreSQL, so the two jobs that run them, check and guard, get the same service. Since step c2 each of
// those two test steps receives FOUR credentials (register row 20); since sub-step 5c of the jobs step the signals job
// has the same service too and prepares it with `ops bootstrap` and `ops migrate`, each step with only the credentials it
// needs (see MAY_HOLD below). The four: the admin, which is the service's own
// superuser, and the three roles of the brief's "Database roles" section, with their fixed user names and
// three different fake passwords. These rules are a function of the workflow text so that each one can be
// shown to fail on a copy with one deliberate change.
const ROLE_USERS = {
  RUNTIME_DATABASE_URL: "saas_runtime",
  MIGRATION_DATABASE_URL: "saas_migration",
  ERASURE_DATABASE_URL: "saas_erasure",
} as const;
const CREDENTIAL_VARIABLES = ["ADMIN_DATABASE_URL", ...Object.keys(ROLE_USERS)];

function databasePolicyProblems(workflowText: string): string[] {
  const lines = workflowText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));
  const perJob = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of lines.slice(lines.indexOf("jobs:") + 1)) {
    const header = /^ {2}([a-z][a-z0-9-]*):\s*$/.exec(line);
    if (header) perJob.set(header[1]!, (current = []));
    else current?.push(line);
  }

  const problems: string[] = [];
  /** The `postgres:` block of a job's services (e2e has a mailpit block beside it, which is not compared). */
  const serviceOf = (job: string) => {
    const body = perJob.get(job) ?? [];
    const services = body.indexOf("    services:");
    if (services === -1) return undefined;
    const end = body.findIndex((line, index) => index > services && /^ {4}\S/.test(line));
    const block = body.slice(services + 1, end === -1 ? undefined : end);
    const at = block.indexOf("      postgres:");
    if (at === -1) return undefined;
    const next = block.findIndex((line, index) => index > at && /^ {6}\S/.test(line));
    return block.slice(at, next === -1 ? undefined : next).join("\n");
  };

  const checkService = serviceOf("check");
  for (const job of ["check", "guard", "signals", "e2e"]) {
    if (serviceOf(job) === undefined) problems.push(`${job} has no postgres service`);
  }
  for (const job of ["guard", "signals", "e2e"]) {
    const mine = serviceOf(job);
    if (checkService !== undefined && mine !== undefined && checkService !== mine) {
      problems.push(`check and ${job} do not have the same postgres service`);
    }
  }

  const field = (name: string) =>
    new RegExp(`^\\s+${name}: (\\S+)$`, "m").exec(checkService ?? "")?.[1];
  const user = field("POSTGRES_USER");
  const password = field("POSTGRES_PASSWORD");
  const database = field("POSTGRES_DB");
  if (!/^\s+ports:\n\s+- 5432:5432$/m.test(checkService ?? "")) {
    problems.push("the service does not publish 5432:5432");
  }

  // Which step of which job may hold which credentials (register row 20, sub-step 5c). Nothing else holds one: not
  // job-wide, not in a step that has nothing to do with the database. In signals the least privilege is per step.
  const expectedAdmin = `postgres://${user}:${password}@127.0.0.1:5432/${database}`;
  const steps: Array<{
    job: string;
    run: string;
    names: string[];
    values: Map<string, string>;
    otherEnv: string[];
  }> = [];
  for (const [job, body] of perJob) {
    let step: (typeof steps)[number] | undefined;
    let inEnv = false;
    for (const line of body) {
      if (line.startsWith("      - name:")) {
        steps.push((step = { job, run: "", names: [], values: new Map(), otherEnv: [] }));
        inEnv = false;
        continue;
      }
      if (step === undefined) continue;
      if (/^ {8}\S/.test(line)) inEnv = line === "        env:";
      const variable = /^ {10}([A-Za-z_][A-Za-z0-9_]*):/.exec(line);
      if (inEnv && variable && !CREDENTIAL_VARIABLES.includes(variable[1]!)) {
        step.otherEnv.push(variable[1]!);
      }
      const run = /^ {8}run: (.+)$/.exec(line);
      if (run) step.run = run[1]!;
      const credential = new RegExp(`^\\s+(${CREDENTIAL_VARIABLES.join("|")}): (\\S+)$`).exec(line);
      if (credential) {
        step.names.push(credential[1]!);
        step.values.set(credential[1]!, credential[2]!);
      }
    }
  }
  const TEST_STEP = { run: "pnpm test", names: CREDENTIAL_VARIABLES };
  const MAY_HOLD: Record<string, Array<{ run: string; names: string[] }>> = {
    check: [TEST_STEP],
    guard: [TEST_STEP],
    signals: [
      { run: "pnpm --filter @saas/ops bootstrap", names: CREDENTIAL_VARIABLES },
      { run: "pnpm --filter @saas/ops migrate", names: ["MIGRATION_DATABASE_URL"] },
      { run: "pnpm signals", names: ["RUNTIME_DATABASE_URL"] },
    ],
    // Auth stop 8b: the suite's own database step needs all four (the harness's bootstrap sets the three roles' passwords from
    // them, then migrates and clones); install, the browser and the build get none.
    e2e: [{ run: "pnpm --filter @saas/web run e2e", names: CREDENTIAL_VARIABLES }],
  };
  // In e2e no step gets any other variable: the suite's defaults (ports, Mailpit at 127.0.0.1) are what the services publish.
  for (const step of steps.filter((candidate) => candidate.job === "e2e")) {
    for (const name of step.otherEnv) {
      problems.push(`the e2e step "${step.run}" gets ${name}, which it does not need`);
    }
  }
  for (const name of CREDENTIAL_VARIABLES) {
    const count = steps.reduce((sum, step) => sum + step.names.filter((n) => n === name).length, 0);
    const expected = Object.values(MAY_HOLD)
      .flat()
      .filter((entry) => entry.names.includes(name)).length;
    if (count !== expected) problems.push(`${name} appears ${count} times, expected ${expected}`);
  }
  for (const step of steps) {
    const allowed = MAY_HOLD[step.job]?.find((entry) => entry.run === step.run);
    for (const name of step.names) {
      if (!allowed?.names.includes(name)) {
        problems.push(
          `the ${name} in ${step.job} is not in a step that may hold it ("${step.run}")`,
        );
      }
    }
  }
  for (const [job, list] of Object.entries(MAY_HOLD)) {
    for (const entry of list) {
      const step = steps.find((candidate) => candidate.job === job && candidate.run === entry.run);
      if (step === undefined) {
        problems.push(`${job} has no step "${entry.run}"`);
        continue;
      }
      for (const name of entry.names) {
        if (!step.names.includes(name)) problems.push(`${job} passes no ${name} to "${entry.run}"`);
      }
    }
  }

  for (const job of Object.keys(MAY_HOLD)) {
    // Every credential of a job has one value in all of its steps, so the steps cannot disagree.
    const values = new Map<string, Set<string>>();
    for (const step of steps.filter((candidate) => candidate.job === job)) {
      for (const [name, value] of step.values) {
        values.set(name, (values.get(name) ?? new Set()).add(value));
      }
    }
    for (const [name, set] of values) {
      if (set.size > 1)
        problems.push(`the ${name} in ${job} has different values in different steps`);
    }
    const admin = [...(values.get("ADMIN_DATABASE_URL") ?? [])][0];
    if (admin !== undefined && admin !== expectedAdmin) {
      problems.push(`the ADMIN_DATABASE_URL in ${job} does not match the service`);
    }
    // The three roles: their fixed user names, the same server and database as the service, and three
    // different passwords that are not the service's own.
    const passwords = new Map<string, string>();
    if (password !== undefined) passwords.set("service", password);
    for (const [name, role] of Object.entries(ROLE_USERS)) {
      const value = [...(values.get(name) ?? [])][0];
      if (value === undefined) continue;
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        problems.push(`the ${name} in ${job} is not a URL`);
        continue;
      }
      if (decodeURIComponent(parsed.username) !== role) {
        problems.push(`the ${name} in ${job} must use the user ${role}`);
      }
      if (
        parsed.hostname !== "127.0.0.1" ||
        parsed.port !== "5432" ||
        parsed.pathname !== `/${database}`
      ) {
        problems.push(`the ${name} in ${job} does not point at the service's server and database`);
      }
      const secret = decodeURIComponent(parsed.password);
      if (secret === "") problems.push(`the ${name} in ${job} has no password`);
      if (secret === password)
        problems.push(`the ${name} password in ${job} is the password of the service`);
      if ([...passwords.values()].includes(secret) && secret !== password) {
        problems.push(`two credentials in ${job} share a password`);
      }
      passwords.set(name, secret);
    }
  }
  if (/^ {4}env:/m.test([...perJob.values()].flat().join("\n"))) {
    problems.push("a job-level env block exists");
  }
  return problems;
}

describe("ADR 0008: the database in CI (sub-step D, reworked in step c2)", () => {
  it("check, guard and signals have the same service, only the listed steps receive credentials, and each is what it should be", () => {
    expect(databasePolicyProblems(workflow)).toEqual([]);
  });

  it("the credentials are fake, the admin is the service's own user, and the three roles are three different roles", () => {
    expect(/ADMIN_DATABASE_URL: (\S+)/.exec(code)![1]).toBe(
      "postgres://ci:ci-only-not-a-secret@127.0.0.1:5432/ci",
    );
    for (const [name, role] of Object.entries(ROLE_USERS)) {
      const url = new URL(new RegExp(`${name}: (\\S+)`).exec(code)![1]!);
      expect(url.username, name).toBe(role);
      expect(decodeURIComponent(url.password), name).toMatch(/^ci-[a-z]+-not-a-secret$/);
    }
    expect(code).not.toContain("secrets.");
  });

  // The head of the env block of the step that runs `pnpm signals`: a line put after it lands in that step.
  const SIGNALS_ENV = "        run: pnpm signals\n        env:\n";
  const MIGRATE_ENV = "        run: pnpm --filter @saas/ops migrate\n        env:\n";
  const E2E_ENV = "        run: pnpm --filter @saas/web run e2e\n        env:\n";
  const RUNTIME_LINE =
    "          RUNTIME_DATABASE_URL: postgres://saas_runtime:ci-runtime-not-a-secret@127.0.0.1:5432/ci\n";
  const ADMIN_LINE =
    "          ADMIN_DATABASE_URL: postgres://ci:ci-only-not-a-secret@127.0.0.1:5432/ci\n";
  const LINT_STEP = "      - name: Lint and format check\n        run: pnpm lint";
  const ADMIN_ENV =
    "        env:\n          ADMIN_DATABASE_URL: postgres://ci:ci-only-not-a-secret@127.0.0.1:5432/ci";

  it.each([
    [
      "guard without its service",
      (text: string) =>
        text.replace(/( {2}guard:[\s\S]*?) {4}services:[\s\S]*? {4}steps:/, "$1    steps:"),
      "guard has no postgres service",
    ],
    [
      "a different password in the guard service",
      (text: string) =>
        text.replace(
          /( {2}guard:[\s\S]*?POSTGRES_PASSWORD: )ci-only-not-a-secret/,
          "$1another-fake",
        ),
      "do not have the same postgres service",
    ],
    [
      "a different image tag in the guard service",
      (text: string) =>
        text.replace(/( {2}guard:[\s\S]*?image: )postgres:18\.6-trixie/, "$1postgres:17.5-trixie"),
      "do not have the same postgres service",
    ],
    [
      "a wrong password in the admin URL of check",
      (text: string) => text.replace("ci:ci-only-not-a-secret@127.0.0.1", "ci:wrong@127.0.0.1"),
      "ADMIN_DATABASE_URL in check does not match the service",
    ],
    [
      "the admin URL in the step that runs the signals check (it needs only the runtime role)",
      (text: string) => text.replace(SIGNALS_ENV, `${SIGNALS_ENV}${ADMIN_LINE}`),
      'the ADMIN_DATABASE_URL in signals is not in a step that may hold it ("pnpm signals")',
    ],
    [
      "the runtime URL also in the migrate step (which needs only the migration role)",
      (text: string) => text.replace(MIGRATE_ENV, `${MIGRATE_ENV}${RUNTIME_LINE}`),
      'the RUNTIME_DATABASE_URL in signals is not in a step that may hold it ("pnpm --filter @saas/ops migrate")',
    ],
    [
      "the runtime URL missing from the signals check",
      (text: string) =>
        text.replace(`${SIGNALS_ENV}${RUNTIME_LINE}`, "        run: pnpm signals\n"),
      'signals passes no RUNTIME_DATABASE_URL to "pnpm signals"',
    ],
    [
      "the signals job without its service",
      (text: string) =>
        text.replace(/( {2}signals:[\s\S]*?) {4}services:[\s\S]*? {4}steps:/, "$1    steps:"),
      "signals has no postgres service",
    ],
    [
      "a different image tag in the signals service",
      (text: string) =>
        text.replace(
          /( {2}signals:[\s\S]*?image: )postgres:18\.6-trixie/,
          "$1postgres:17.5-trixie",
        ),
      "check and signals do not have the same postgres service",
    ],
    [
      "the migrate step removed from signals",
      (text: string) =>
        text.replace(
          / {6}- name: Migrate the database[^\n]*\n {8}run: [^\n]*\n {8}env:\n {10}MIGRATION_DATABASE_URL: \S+\n\n/,
          "",
        ),
      'signals has no step "pnpm --filter @saas/ops migrate"',
    ],
    [
      "a job-level env block",
      (text: string) =>
        text.replace(
          "    timeout-minutes: 10\n",
          "    timeout-minutes: 10\n    env:\n      X: y\n",
        ),
      "a job-level env block exists",
    ],
    [
      "the admin URL in a step that has nothing to do with the database (lint)",
      (text: string) => text.replace(LINT_STEP, `${LINT_STEP}\n${ADMIN_ENV}`),
      "ADMIN_DATABASE_URL appears 5 times, expected 4",
    ],
    [
      "the port not published",
      (text: string) => text.split("        ports:\n          - 5432:5432\n").join(""),
      "does not publish 5432:5432",
    ],
    [
      "the migration role pointing at the service's superuser",
      (text: string) =>
        text.replace(
          "MIGRATION_DATABASE_URL: postgres://saas_migration:",
          "MIGRATION_DATABASE_URL: postgres://ci:",
        ),
      "must use the user saas_migration",
    ],
    [
      "two roles with the same password",
      (text: string) =>
        text.replace(
          "saas_runtime:ci-runtime-not-a-secret@",
          "saas_runtime:ci-migration-not-a-secret@",
        ),
      "share a password",
    ],
    [
      "a role with the service's own password",
      (text: string) =>
        text.replace("saas_erasure:ci-erasure-not-a-secret@", "saas_erasure:ci-only-not-a-secret@"),
      "is the password of the service",
    ],
    [
      "a role on another database",
      (text: string) =>
        text.replace(
          "saas_runtime:ci-runtime-not-a-secret@127.0.0.1:5432/ci",
          "saas_runtime:ci-runtime-not-a-secret@127.0.0.1:5432/other",
        ),
      "does not point at the service's server and database",
    ],
    [
      "the erasure URL missing from the guard",
      (text: string) => text.replace(/( {2}guard:[\s\S]*?)\n {10}ERASURE_DATABASE_URL: \S+/, "$1"),
      "ERASURE_DATABASE_URL appears 3 times, expected 4",
    ],
    [
      "e2e without its postgres service",
      (text: string) =>
        text.replace(/( {2}e2e:[\s\S]*?) {6}postgres:[\s\S]*? {6}mailpit:/, "$1      mailpit:"),
      "e2e has no postgres service",
    ],
    [
      "a different image tag in the e2e postgres service",
      (text: string) =>
        text.replace(/( {2}e2e:[\s\S]*?image: )postgres:18\.6-trixie/, "$1postgres:17.5-trixie"),
      "check and e2e do not have the same postgres service",
    ],
    [
      "the admin URL in e2e's build step (the build needs no database)",
      (text: string) =>
        text.replace(
          "        run: pnpm build\n\n      - name: Run the browser suite",
          `        run: pnpm build\n        env:\n${ADMIN_LINE}\n      - name: Run the browser suite`,
        ),
      'the ADMIN_DATABASE_URL in e2e is not in a step that may hold it ("pnpm build")',
    ],
    [
      "the erasure URL missing from the suite step",
      (text: string) => text.replace(/( {2}e2e:[\s\S]*?)\n {10}ERASURE_DATABASE_URL: \S+/, "$1"),
      'e2e passes no ERASURE_DATABASE_URL to "pnpm --filter @saas/web run e2e"',
    ],
    [
      "another variable in the suite step (a Mailpit host the services do not need)",
      (text: string) => text.replace(E2E_ENV, `${E2E_ENV}          E2E_MAIL_HOST: mailpit\n`),
      'the e2e step "pnpm --filter @saas/web run e2e" gets E2E_MAIL_HOST, which it does not need',
    ],
  ])("negative control: %s is rejected", (_name, mutate, expected) => {
    const changed = mutate(workflow);
    expect(changed).not.toBe(workflow); // the change really happened
    expect(databasePolicyProblems(changed).join("\n")).toContain(expected);
  });
});

// The secret scan (going-public stop 9, ADR 0017, notes N442 and N443): Gitleaks from its image pinned by digest, over every commit
// a pull request or a push to main adds, with redacted output, no report, no network and no working tree. Each rule is a function of
// the text, so it is shown to fail on a changed copy. That the job really scans and fails on a planted value is shown by the stop's
// proofs (N443), not here.
const scannerConfig = read(".gitleaks.toml");
const IMAGE_PIN = /ghcr\.io\/gitleaks\/gitleaks:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}(?=\s|$)/g;

function scanJobProblems(workflowText: string): string[] {
  const { jobs: perJob, steps } = parseWorkflow(workflowText);
  const problems: string[] = [];
  const job = perJob.get(SCAN_JOB);
  if (job === undefined) return [`no ${SCAN_JOB} job`];
  const text = job.join("\n");
  const all = [...perJob.values()].flat().join("\n");
  const mentions = all.match(/gitleaks\/gitleaks[^\s]*/g) ?? [];
  const pinned = text.match(IMAGE_PIN) ?? [];
  if (mentions.length !== 1 || pinned.length !== 1) {
    problems.push(`the Gitleaks image is not named once, pinned by digest, in ${SCAN_JOB}`);
  }
  if (/gitleaks-action/.test(all)) problems.push("gitleaks-action is used");
  const own = job.indexOf("    permissions:");
  if (
    own === -1 ||
    job[own + 1] !== "      contents: read" ||
    !/^ {4}\S/.test(job[own + 2] ?? "")
  ) {
    problems.push("the job's permissions are not exactly contents: read");
  }
  if (job.some((line) => /^ {4}if:/.test(line))) problems.push("the job has an if:");
  const checkout = steps.find(
    (step) => step.job === SCAN_JOB && step.lines.some((l) => l.includes("actions/checkout@")),
  );
  if (!checkout?.lines.includes("          fetch-depth: 0")) {
    problems.push("the checkout does not fetch the whole history");
  }
  for (const line of [
    "          EVENT: ${{ github.event_name }}",
    "          BASE_SHA: ${{ github.event.pull_request.base.sha }}",
    "          HEAD_SHA: ${{ github.event.pull_request.head.sha }}",
    "          BEFORE_SHA: ${{ github.event.before }}",
    "          AFTER_SHA: ${{ github.event.after }}",
  ]) {
    if (!job.includes(line)) problems.push(`the step lacks the variable line "${line.trim()}"`);
  }
  const required: Array<[string, string]> = [
    ["set -euo pipefail", "the script does not stop on an error"],
    ['pull_request) range="$BASE_SHA..$HEAD_SHA"', "a pull request is not scanned base..head"],
    ['range="$BEFORE_SHA..$AFTER_SHA"', "a push is not scanned before..after"],
    ["zero=0000000000000000000000000000000000000000", "no all-zero before is recognised"],
    ['then range="$AFTER_SHA"', "a first push does not scan the whole history"],
    ['--log-opts="$range"', "the scan is not given the range"],
    ["--redact ", "the output is not fully redacted"],
    ["--verbose ", "a finding is not printed (only a count)"],
    ["--ignore-gitleaks-allow", "inline gitleaks:allow comments are honoured"],
    ["--network none", "the scanner has a network"],
    ["--cap-drop ALL", "the scanner keeps its capabilities"],
    ["--security-opt no-new-privileges", "the scanner may gain privileges"],
    ['-v "$GITHUB_WORKSPACE/.git:/repo.git:ro"', "the scanner does not get .git alone, read-only"],
    [
      '-v "$GITHUB_WORKSPACE/.gitleaks.toml:/config/gitleaks.toml:ro"',
      "the scanner does not get the configuration file alone, read-only",
    ],
    ["--config /config/gitleaks.toml", "the scan does not use .gitleaks.toml"],
    [
      "git ls-files -- .gitleaksignore '*/.gitleaksignore'",
      "a tracked .gitleaksignore is not refused",
    ],
    ['if [ "$scanned" != "$expected" ]', "the scanned-commit count is not checked"],
  ];
  for (const [needle, problem] of required) if (!text.includes(needle)) problems.push(problem);
  const forbidden: Array<[RegExp, string]> = [
    [/--report-(path|format|template)|\s-[rf]\s/, "a report is written"],
    [/--redact=/, "the output is only partly redacted"],
    [/--baseline-path|\s-b\s/, "a baseline hides findings"],
    [/--gitleaks-ignore-path|\s-i\s/, "an ignore file is read"],
    [
      /--exit-code|--enable-rule|--max-target-megabytes|--max-decode-depth/,
      "a flag weakens the scan",
    ],
    [/GITHUB_WORKSPACE:\/|\$PWD:\//, "the whole working tree is mounted"],
    [/upload-artifact|continue-on-error|\|\| true/, "a failure or a report can escape"],
  ];
  for (const [pattern, problem] of forbidden) if (pattern.test(text)) problems.push(problem);
  return problems;
}

/** The allow-list blocks of a Gitleaks configuration, each as its lines. */
function allowlistBlocks(toml: string): string[][] {
  const lines = toml.replace(/\r\n/g, "\n").split("\n");
  const blocks: string[][] = [];
  let current: string[] | undefined;
  for (const line of lines) {
    if (line === "[[rules.allowlists]]") blocks.push((current = []));
    else if (/^\[/.test(line) || /^# /.test(line)) current = undefined;
    else if (current && line.trim() !== "") current.push(line);
  }
  return blocks;
}

function scannerConfigProblems(toml: string): string[] {
  const text = toml.replace(/\r\n/g, "\n");
  const problems: string[] = [];
  if (!/^\[extend\]\nuseDefault = true$/m.test(text))
    problems.push("the default rules are not extended");
  if (/^\s*path\s*=/m.test(text))
    problems.push("the configuration extends a file instead of the defaults");
  if (/^\s*disabledRules\s*=/m.test(text)) problems.push("a rule is disabled");
  if (/^\s*stopwords\s*=/m.test(text)) problems.push("a stopword is used");
  if (/^\[\[allowlists\]\]|^\[allowlist\]/m.test(text)) problems.push("a global allow-list exists");
  if (/^\s*\[rules\.allowlist\]/m.test(text)) problems.push("an old-style rule allow-list is used");
  if (!/^\[\[rules\]\]\nid = "url-credentials"\n/m.test(text))
    problems.push("the URL credential rule is missing");
  const blocks = allowlistBlocks(text);
  if (blocks.length === 0) problems.push("no allow-list entry was found");
  blocks.forEach((block, index) => {
    const name = `entry ${index + 1}`;
    const has = (pattern: RegExp) => block.some((line) => pattern.test(line));
    if (!has(/^description = ".+"$/)) problems.push(`${name} has no description`);
    if (!block.includes('condition = "AND"'))
      problems.push(`${name} is not narrowed with condition AND`);
    const paths = block.filter((line) => line.startsWith("paths = "));
    if (paths.length !== 1 || !/^paths = \['''\^[^']+\$'''\]$/.test(paths[0]!)) {
      problems.push(`${name} does not name exactly one anchored path`);
    }
    const regexes = block.filter((line) => line.startsWith("regexes = "));
    const commits = block.filter((line) => /^ {2}"[0-9a-f]{40}",$/.test(line));
    if (regexes.length === 1) {
      if (!block.includes('regexTarget = "match"'))
        problems.push(`${name}'s pattern is not on the match`);
      if (!/^regexes = \['''\^[^']+'''\]$/.test(regexes[0]!)) {
        problems.push(`${name} does not have exactly one anchored pattern`);
      }
      if (commits.length > 0) problems.push(`${name} mixes a pattern and commits`);
    } else if (regexes.length > 1 || commits.length === 0) {
      problems.push(`${name} has neither one pattern nor the commits that added the literal`);
    }
  });
  return problems;
}

describe("ADR 0017: the secret scan in CI (going-public stop 9)", () => {
  it("secret-scan exists, runs on every pull request and every push to main, read-only, and scans every new commit with the pinned image", () => {
    expect([...jobs().keys()]).toContain(SCAN_JOB);
    expect(code).toMatch(/^on:\n {2}push:\n {4}branches: \[main\]\n {2}pull_request:\n/m);
    expect(scanJobProblems(workflow)).toEqual([]);
  });

  it("names the image by its digest, and the digest is a full sha256", () => {
    const pins = workflow.match(IMAGE_PIN) ?? [];
    expect(pins).toHaveLength(1);
    expect(pins[0]).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  it(".gitleaks.toml keeps the default rules, adds the URL rule, and every allow-list entry is narrowed to a path and a pattern or commits", () => {
    expect(scannerConfigProblems(scannerConfig)).toEqual([]);
    expect(allowlistBlocks(scannerConfig).length).toBeGreaterThan(10);
  });

  it("the repository holds no .gitleaksignore (Gitleaks reads one from the working tree whatever its flags say)", () => {
    expect(existsSync(path.join(repoRoot, ".gitleaksignore"))).toBe(false);
  });

  const DIGEST = /@sha256:[0-9a-f]{64}/;
  it.each([
    ["the digest removed (a tag only)", (s: string) => s.replace(DIGEST, ""), "pinned by digest"],
    [
      "gitleaks-action instead of the image",
      (s: string) => s.replace("ghcr.io/gitleaks/gitleaks:v", "ghcr.io/gitleaks/gitleaks-action:v"),
      "gitleaks-action is used",
    ],
    [
      "the job's own permissions widened",
      (s: string) =>
        s.replace(
          "    permissions:\n      contents: read\n    steps:",
          "    permissions:\n      contents: read\n      pull-requests: read\n    steps:",
        ),
      "not exactly contents: read",
    ],
    [
      "a skip condition on the job",
      (s: string) =>
        s.replace(
          "    name: secret-scan\n",
          "    name: secret-scan\n    if: github.event_name == 'push'\n",
        ),
      "the job has an if:",
    ],
    [
      "a shallow checkout",
      (s: string) => s.replace("          fetch-depth: 0\n", ""),
      "does not fetch the whole history",
    ],
    [
      "only the tip of a pull request scanned",
      (s: string) =>
        s.replace(
          'pull_request) range="$BASE_SHA..$HEAD_SHA"',
          'pull_request) range="$HEAD_SHA^..$HEAD_SHA"',
        ),
      "not scanned base..head",
    ],
    [
      "a first push that fails instead of scanning the whole history",
      (s: string) => s.replace('then range="$AFTER_SHA"', "then exit 1"),
      "does not scan the whole history",
    ],
    ["redaction removed", (s: string) => s.replace("--redact ", ""), "not fully redacted"],
    ["verbose removed", (s: string) => s.replace("--verbose ", ""), "a finding is not printed"],
    [
      "partial redaction",
      (s: string) => s.replace("--redact ", "--redact=50 "),
      "only partly redacted",
    ],
    [
      "a report written",
      (s: string) => s.replace("--redact ", "--redact --report-path /repo.git/r.json "),
      "a report is written",
    ],
    [
      "inline allow comments honoured",
      (s: string) => s.replace("--ignore-gitleaks-allow ", ""),
      "gitleaks:allow comments are honoured",
    ],
    ["the network allowed", (s: string) => s.replace("--network none ", ""), "has a network"],
    [
      "the whole working tree mounted",
      (s: string) =>
        s.replace('-v "$GITHUB_WORKSPACE/.git:/repo.git:ro"', '-v "$GITHUB_WORKSPACE:/repo:ro"'),
      "whole working tree is mounted",
    ],
    [
      "an ignore file read",
      (s: string) =>
        s.replace(
          "--config /config/gitleaks.toml",
          "--config /config/gitleaks.toml --gitleaks-ignore-path /repo.git",
        ),
      "an ignore file is read",
    ],
    [
      "the .gitleaksignore refusal removed",
      (s: string) => s.replace("git ls-files -- .gitleaksignore '*/.gitleaksignore'", "true"),
      "a tracked .gitleaksignore is not refused",
    ],
    [
      "the count check removed",
      (s: string) => s.replace('if [ "$scanned" != "$expected" ]', "if false"),
      "count is not checked",
    ],
    [
      "a failure swallowed",
      (s: string) => s.replace('| tee "$log" || status=$?', '| tee "$log" || true'),
      "can escape",
    ],
  ])("negative control (workflow): %s is rejected", (_name, change, expected) => {
    const changed = change(workflow);
    expect(changed).not.toBe(workflow);
    expect(scanJobProblems(changed).join("\n")).toContain(expected);
  });

  it.each([
    [
      "the default rules dropped",
      (s: string) => s.replace("useDefault = true", "useDefault = false"),
      "not extended",
    ],
    [
      "a default rule disabled",
      (s: string) =>
        s.replace("useDefault = true", 'useDefault = true\ndisabledRules = ["generic-api-key"]'),
      "a rule is disabled",
    ],
    [
      "a global allow-list",
      (s: string) => `${s}\n[[allowlists]]\npaths = ['''.*''']\n`,
      "a global allow-list exists",
    ],
    [
      "a stopword",
      (s: string) => s.replace('condition = "AND"', 'condition = "AND"\nstopwords = ["fake"]'),
      "a stopword is used",
    ],
    [
      "an entry widened to OR",
      (s: string) => s.replace('condition = "AND"', 'condition = "OR"'),
      "not narrowed with condition AND",
    ],
    [
      "an unanchored path",
      (s: string) => s.replace("paths = ['''^\\.env\\.example$''']", "paths = ['''env''']"),
      "anchored path",
    ],
    [
      "a whole file allowed (the pattern removed)",
      (s: string) =>
        s.replace(
          "regexes = ['''^postgres://saas_dev:[^\\x40]+\\x40127\\.0\\.0\\.1:54320$''']\n",
          "",
        ),
      "neither one pattern nor the commits",
    ],
    [
      "the URL rule removed",
      (s: string) => s.replace('id = "url-credentials"', 'id = "url-credentials-off"'),
      "URL credential rule is missing",
    ],
  ])("negative control (.gitleaks.toml): %s is rejected", (_name, change, expected) => {
    const changed = change(scannerConfig);
    expect(changed).not.toBe(scannerConfig);
    expect(scannerConfigProblems(changed).join("\n")).toContain(expected);
  });
});
