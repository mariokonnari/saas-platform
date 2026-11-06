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
  const serviceOf = (job: string) => {
    const body = perJob.get(job) ?? [];
    const at = body.indexOf("    services:");
    if (at === -1) return undefined;
    const end = body.findIndex((line, index) => index > at && /^ {4}\S/.test(line));
    return body.slice(at, end === -1 ? undefined : end).join("\n");
  };

  const checkService = serviceOf("check");
  for (const job of ["check", "guard", "signals"]) {
    if (serviceOf(job) === undefined) problems.push(`${job} has no postgres service`);
  }
  for (const job of ["guard", "signals"]) {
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
  const steps: Array<{ job: string; run: string; names: string[]; values: Map<string, string> }> =
    [];
  for (const [job, body] of perJob) {
    let step: (typeof steps)[number] | undefined;
    for (const line of body) {
      if (line.startsWith("      - name:")) {
        steps.push((step = { job, run: "", names: [], values: new Map() }));
        continue;
      }
      if (step === undefined) continue;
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
  };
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
      "ADMIN_DATABASE_URL appears 4 times, expected 3",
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
      "ERASURE_DATABASE_URL appears 2 times, expected 3",
    ],
  ])("negative control: %s is rejected", (_name, mutate, expected) => {
    const changed = mutate(workflow);
    expect(changed).not.toBe(workflow); // the change really happened
    expect(databasePolicyProblems(changed).join("\n")).toContain(expected);
  });
});
