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

const ALLOWED_ACTIONS = ["actions/checkout", "actions/setup-node", "pnpm/action-setup"];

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

  it("gives the whole workflow read-only contents and nothing else", () => {
    const at = codeLines.indexOf("permissions:");
    expect(at).toBeGreaterThan(-1);
    expect(codeLines[at + 1]).toBe("  contents: read");
    expect(codeLines[at + 2]).toMatch(/^\S/); // no further permission after contents: read
    expect(codeLines.filter((line) => /^\s*permissions:/.test(line))).toHaveLength(1);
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
  it("has exactly the jobs check, guard and signals", () => {
    expect([...jobs().keys()]).toEqual(["check", "guard", "signals"]);
  });

  it.each(["check", "guard", "signals"])(
    "%s runs on a pinned runner image with a timeout",
    (name) => {
      const lines = jobs().get(name)!;
      expect(lines).toContain("    runs-on: ubuntu-24.04");
      const timeout = lines.map((line) => /^ {4}timeout-minutes: (\d+)$/.exec(line)).find(Boolean);
      expect(timeout, `${name} needs timeout-minutes`).toBeTruthy();
      expect(Number(timeout![1])).toBeLessThanOrEqual(30);
    },
  );

  it("has no skip condition and nothing that lets a failure pass: a skipped job looks like a pass", () => {
    expect(codeLines.filter((line) => /^\s*(-\s+)?if:/.test(line))).toEqual([]);
    expect(code).not.toContain("continue-on-error");
  });

  it("check runs lint, typecheck, build and test, in that order", () => {
    const lines = jobs().get("check")!;
    const order = ["pnpm lint", "pnpm typecheck", "pnpm build", "pnpm test"].map((command) =>
      indexOfLine(lines, new RegExp(`run: ${command}$`)),
    );
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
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
    expect(usesLines.length).toBeGreaterThanOrEqual(9); // three jobs, three actions each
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
    expect(checkouts).toHaveLength(3);
    for (const index of checkouts) {
      expect(codeLines.slice(index + 1, index + 3)).toContain(
        "          persist-credentials: false",
      );
    }
  });

  it("takes Node from .node-version and pnpm from package.json, and never turns on caching", () => {
    const nodeSetups = codeLines.filter((line) => line.includes("actions/setup-node@"));
    expect(nodeSetups).toHaveLength(3);
    expect(
      codeLines.filter((line) => line.trim() === "node-version-file: .node-version"),
    ).toHaveLength(3);
    expect(codeLines.filter((line) => line.trim() === "package-manager-cache: false")).toHaveLength(
      3,
    );
    expect(code).not.toMatch(/^\s+node-version:/m);
    expect(code).not.toMatch(/^\s+cache:/m);
    expect(code).not.toMatch(/^\s+version:/m); // pnpm/action-setup must read "packageManager"
    expect(existsSync(path.join(repoRoot, ".node-version"))).toBe(true);
    expect((JSON.parse(read("package.json")) as { packageManager: string }).packageManager).toMatch(
      /^pnpm@\d+\.\d+\.\d+$/,
    );
  });

  it("installs only from the lockfile, in every job", () => {
    const installs = codeLines.filter((line) => /\binstall\b/.test(line) && /run:/.test(line));
    expect(installs).toHaveLength(3);
    for (const line of installs) expect(line.trim()).toBe("run: pnpm install --frozen-lockfile");
    expect(code).not.toContain("--no-frozen-lockfile");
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
    expect(mentions.length).toBeGreaterThanOrEqual(3); // the service image of check and of guard, and the docker filter
    for (const mention of mentions) expect(mention).toBe(composeTag);
  });

  it("gives the service a health check and fake credentials, and shows the server version", () => {
    const check = jobs().get("check")!.join("\n");
    expect(check).toContain("--health-cmd");
    expect(check).toContain("POSTGRES_PASSWORD: ci-only-not-a-secret");
    expect(check).toContain("SHOW server_version_num");
    expect(check).toContain("SELECT version()");
    expect(check).toMatch(/18\?\?\?\?\) ;;/);
  });

  it("has no Playwright job: a placeholder job with a skip condition would look like a pass", () => {
    expect(code.toLowerCase()).not.toContain("playwright");
    expect([...jobs().keys()].filter((name) => /e2e|playwright/.test(name))).toEqual([]);
    // The slot is described in a comment, so the next person knows where it goes.
    expect(
      allLines.some((line) => line.trim().startsWith("#") && line.includes("PLAYWRIGHT")),
    ).toBe(true);
  });
});

// The database in CI (sub-step D of the runnable spike). The tests of packages/db need a real PostgreSQL, so
// the two jobs that run them, check and guard, get the same service. These rules are a function of the
// workflow text so that each one can be shown to fail on a copy with one deliberate change.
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
  const serviceOf = (job: string) => {
    const body = perJob.get(job) ?? [];
    const at = body.indexOf("    services:");
    if (at === -1) return undefined;
    const end = body.findIndex((line, index) => index > at && /^ {4}\S/.test(line));
    return body.slice(at, end === -1 ? undefined : end).join("\n");
  };

  const checkService = serviceOf("check");
  const guardService = serviceOf("guard");
  if (checkService === undefined) problems.push("check has no postgres service");
  if (guardService === undefined) problems.push("guard has no postgres service");
  if (checkService !== undefined && guardService !== undefined && checkService !== guardService) {
    problems.push("check and guard do not have the same postgres service");
  }
  if (serviceOf("signals") !== undefined) problems.push("signals has a service it does not need");

  const field = (name: string) =>
    new RegExp(`^\\s+${name}: (\\S+)$`, "m").exec(checkService ?? "")?.[1];
  const user = field("POSTGRES_USER");
  const password = field("POSTGRES_PASSWORD");
  const database = field("POSTGRES_DB");
  if (!/^\s+ports:\n\s+- 5432:5432$/m.test(checkService ?? "")) {
    problems.push("the service does not publish 5432:5432");
  }

  // The URL appears exactly twice, once in the step that runs the tests of check and once in that of guard,
  // and nowhere else: not job-wide, not in signals, not in a step that has nothing to do with the database.
  const expectedUrl = `postgres://${user}:${password}@127.0.0.1:5432/${database}`;
  const urls: Array<{ job: string; line: string; step: string }> = [];
  for (const [job, body] of perJob) {
    body.forEach((line, index) => {
      if (!line.includes("MIGRATION_DATABASE_URL")) return;
      const before = body.slice(0, index);
      const stepStart = before.map((entry) => entry.startsWith("      - name:")).lastIndexOf(true);
      urls.push({ job, line: line.trim(), step: before.slice(stepStart).join("\n") });
    });
  }
  if (urls.length !== 2)
    problems.push(`MIGRATION_DATABASE_URL appears ${urls.length} times, expected 2`);
  for (const url of urls) {
    if (!["check", "guard"].includes(url.job))
      problems.push(`the database URL is in the ${url.job} job`);
    if (url.line !== `MIGRATION_DATABASE_URL: ${expectedUrl}`) {
      problems.push(`the URL in ${url.job} does not match the service`);
    }
    if (!/run: pnpm test$/m.test(url.step)) {
      problems.push(`the URL in ${url.job} is not in the step that runs the tests`);
    }
  }
  if (!urls.some((url) => url.job === "check")) problems.push("check passes no database URL");
  if (!urls.some((url) => url.job === "guard")) problems.push("guard passes no database URL");
  if (/^ {4}env:/m.test([...perJob.values()].flat().join("\n"))) {
    problems.push("a job-level env block exists");
  }
  return problems;
}

describe("ADR 0008: the database in CI (sub-step D)", () => {
  it("check and guard have the same service, only they receive the database URL, and it matches the service", () => {
    expect(databasePolicyProblems(workflow)).toEqual([]);
  });

  it("the URL carries the fake credentials of the service and no secret", () => {
    const url = /MIGRATION_DATABASE_URL: (\S+)/.exec(code)![1]!;
    expect(url).toBe("postgres://ci:ci-only-not-a-secret@127.0.0.1:5432/ci");
    expect(code).not.toContain("secrets.");
  });

  const SIGNALS_STEP =
    "      - name: Send real SIGTERM and SIGINT to the compiled api and worker\n        run: pnpm signals";
  const LINT_STEP = "      - name: Lint and format check\n        run: pnpm lint";
  const URL_ENV =
    "        env:\n          MIGRATION_DATABASE_URL: postgres://ci:ci-only-not-a-secret@127.0.0.1:5432/ci";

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
      "a wrong password in the URL of check",
      (text: string) => text.replace("ci:ci-only-not-a-secret@127.0.0.1", "ci:wrong@127.0.0.1"),
      "does not match the service",
    ],
    [
      "the URL in the signals job",
      (text: string) => text.replace(SIGNALS_STEP, `${SIGNALS_STEP}\n${URL_ENV}`),
      "the database URL is in the signals job",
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
      "the URL in a step that has nothing to do with the database (lint)",
      (text: string) => text.replace(LINT_STEP, `${LINT_STEP}\n${URL_ENV}`),
      "MIGRATION_DATABASE_URL appears 3 times",
    ],
    [
      "the port not published",
      (text: string) => text.split("        ports:\n          - 5432:5432\n").join(""),
      "does not publish 5432:5432",
    ],
  ])("negative control: %s is rejected", (_name, mutate, expected) => {
    const changed = mutate(workflow);
    expect(changed).not.toBe(workflow); // the change really happened
    expect(databasePolicyProblems(changed).join("\n")).toContain(expected);
  });
});
