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
    expect(mentions.length).toBeGreaterThanOrEqual(2); // the service image and the docker filter
    for (const mention of mentions) expect(mention).toBe(composeTag);
  });

  it("gives the service a health check and fake credentials, and shows the server version", () => {
    const check = jobs().get("check")!.join("\n");
    expect(check).toContain("--health-cmd");
    expect(check).toContain("POSTGRES_PASSWORD: ci-only-not-a-secret");
    expect(check).toContain("SHOW server_version_num");
    expect(check).toContain("SELECT version()");
    expect(check).toMatch(/18\?\?\?\?\) ;;/);
    expect(jobs().get("guard")!.join("\n")).not.toContain("services:");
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
