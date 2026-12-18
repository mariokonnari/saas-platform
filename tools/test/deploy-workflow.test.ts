import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

// The deploy workflow (going-public stop 5, note N446) holds the Render key and the migration role's URL, so it is security-relevant
// code. These tests read it as text, like the other workflow tests. They pin who may do what (permissions, environments, secrets, the
// commands of each job) and then run its `if:` conditions, as GitHub would, over every way a deploy can go: what matters most is which
// jobs do NOT run. They check the file, not GitHub: that the environments admit main only, and that the reviewer is asked, are settings
// the owner makes and the first runs show.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string) =>
  readFileSync(path.join(repoRoot, file), "utf8").replace(/\r\n/g, "\n");
const deploy = read(".github/workflows/deploy.yml");
const audit = read(".github/workflows/audit.yml");
const ci = read(".github/workflows/ci.yml");
const packageJson = JSON.parse(read("package.json")) as { scripts: Record<string, string> };

const codeLinesOf = (text: string) =>
  text.split("\n").filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));

interface Job {
  lines: string[];
  code: string;
  needs: string[];
  condition: string | undefined;
  environment: string | undefined;
  permissions: string[];
  /** Every command line of the job's `run:` steps. */
  commands: string[];
}

function jobsOf(text: string): Map<string, Job> {
  const lines = codeLinesOf(text);
  const raw = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of lines.slice(lines.indexOf("jobs:") + 1)) {
    const header = /^ {2}([a-z][a-z0-9-]*):$/.exec(line)?.[1];
    if (header !== undefined) raw.set(header, (current = []));
    else current?.push(line);
  }
  return new Map(
    [...raw].map(([name, own]) => {
      const value = (key: string) => {
        const at = own.findIndex((line) => line.startsWith(`    ${key}:`));
        if (at === -1) return undefined;
        const first = own[at]!.slice(`    ${key}:`.length).trim();
        if (first !== ">-" && first !== "") return first;
        const block: string[] = [];
        for (const line of own.slice(at + 1)) {
          if (!line.startsWith("      ")) break;
          block.push(line.trim());
        }
        return block.join(first === ">-" ? " " : "\n");
      };
      const commands: string[] = [];
      for (const [at, line] of own.entries()) {
        const run = /^ {8}run: (.*)$/.exec(line)?.[1];
        if (run === undefined) continue;
        if (run !== "|") commands.push(run);
        else
          for (const next of own.slice(at + 1)) {
            if (!next.startsWith("          ")) break;
            commands.push(next.trim());
          }
      }
      const permissions = value("permissions") ?? "missing";
      return [
        name,
        {
          lines: own,
          code: own.join("\n"),
          needs: /^\[(.*)\]$/.exec(value("needs") ?? "")?.[1]?.split(", ") ?? [],
          condition: value("if")?.replace(/^\$\{\{ (.*) \}\}$/, "$1"),
          environment: value("environment"),
          permissions: permissions.split("\n"),
          commands,
        },
      ] as const;
    }),
  );
}

/** By the name of each secret: the one environment that holds it and the jobs that are given it. No value is in this repository. */
const HELD_BY = [
  {
    name: "RENDER_API_KEY",
    environment: "production-deploy",
    jobs: ["plan", "deploy", "rollback"],
  },
  {
    name: "RENDER_SERVICE_ID",
    environment: "production-deploy",
    jobs: ["plan", "deploy", "rollback"],
  },
  { name: "MIGRATION_DATABASE_URL", environment: "production-database", jobs: ["migrate"] },
];

const INSTALL = "pnpm install --frozen-lockfile";
/** Every job: the environment it is bound to, its permissions and everything it runs. */
const JOBS: Record<string, { environment?: string; permissions: string[]; commands: string[] }> = {
  gate: {
    permissions: ["contents: read"],
    commands: ["node tools/src/deploy/plan.ts gate"],
  },
  plan: {
    environment: "production-deploy",
    permissions: ["contents: read"],
    commands: ["node tools/src/deploy/render.ts live", "node tools/src/deploy/plan.ts compare"],
  },
  image: { permissions: ["contents: read", "packages: write"], commands: [] },
  migrate: {
    environment: "production-database",
    permissions: ["{}"],
    commands: [
      'docker pull --quiet "ghcr.io/${REPOSITORY,,}@$DIGEST"',
      "docker run --rm -e MIGRATION_DATABASE_URL --entrypoint node \\",
      '"ghcr.io/${REPOSITORY,,}@$DIGEST" /app/apps/ops/dist/src/main.js migrate',
    ],
  },
  deploy: {
    environment: "production-deploy",
    permissions: ["contents: read"],
    commands: ["node tools/src/deploy/render.ts deploy"],
  },
  smoke: {
    permissions: ["contents: read"],
    commands: [
      INSTALL,
      "pnpm --filter @saas/web exec playwright install --with-deps chromium",
      'pnpm smoke:live "$MODE"',
    ],
  },
  rollback: {
    environment: "production-deploy",
    permissions: ["contents: read"],
    commands: ["node tools/src/deploy/render.ts deploy"],
  },
  restored: {
    permissions: ["contents: read"],
    commands: [INSTALL, "pnpm smoke:live restored"],
  },
};

const pinsOf = (text: string) =>
  new Set([...text.matchAll(/uses: ([\w-]+\/[\w-]+@[0-9a-f]{40}) # v\d/g)].map((m) => m[1]!));

/** Actions pinned to ci.yml's commits, checkouts that keep no credential, and no way to let a failure pass. */
function supplyProblems(text: string): string[] {
  const problems: string[] = [];
  const lines = codeLinesOf(text);
  for (const line of lines.filter((l) => /^\s*(- )?uses:/.test(l))) {
    if (line === "    uses: ./.github/workflows/publish-image.yml") continue;
    const used = /uses: (\S+) # v\d/.exec(line)?.[1];
    if (used === undefined || !pinsOf(ci).has(used))
      problems.push(`an action that ci.yml does not use at that commit: ${line.trim()}`);
  }
  const count = (pattern: RegExp) => lines.filter((line) => pattern.test(line)).length;
  if (count(/uses: actions\/checkout@/) !== count(/^ {10}persist-credentials: false$/))
    problems.push("a checkout keeps its credentials");
  if (count(/continue-on-error|secrets: inherit|github\.token|toJSON/) > 0)
    problems.push("a failure is let through, or every secret is handed on");
  if (/pull_request|issue_comment|repository_dispatch|workflow_call/.test(lines.join("\n")))
    problems.push("a trigger that is not allowed");
  return problems;
}

function deployProblems(text: string): string[] {
  const problems = supplyProblems(text);
  const lines = codeLinesOf(text);
  const jobs = jobsOf(text);

  const head = lines.slice(0, lines.indexOf("jobs:"));
  const on = head.slice(head.indexOf("on:") + 1, head.indexOf("permissions: {}"));
  if (
    on.slice(0, 5).join("\n") !==
      "  workflow_run:\n    workflows: [CI]\n    types: [completed]\n    branches: [main]\n  workflow_dispatch:" ||
    on.filter((line) => /^ {2}\S/.test(line)).length !== 2
  )
    problems.push("the triggers are not exactly CI completed on main, and by hand");
  if (!head.includes("permissions: {}") || lines.filter((l) => /^permissions:/.test(l)).length > 1)
    problems.push("the workflow-wide permissions are not exactly {}");
  const concurrency = head.slice(head.indexOf("concurrency:"));
  if (concurrency.length !== 3 || concurrency[2] !== "  cancel-in-progress: false")
    problems.push("a running deploy can be cancelled by the next one");

  if (JSON.stringify([...jobs.keys()]) !== JSON.stringify(Object.keys(JOBS)))
    problems.push(`the jobs are ${[...jobs.keys()].join(", ")}`);
  for (const [name, job] of jobs) {
    const expected = JOBS[name];
    if (expected === undefined) continue;
    if (job.environment !== expected.environment)
      problems.push(`${name}: the environment is ${job.environment ?? "none"}`);
    if (JSON.stringify(job.permissions) !== JSON.stringify(expected.permissions))
      problems.push(`${name}: the permissions are ${job.permissions.join(", ")}`);
    if (JSON.stringify(job.commands) !== JSON.stringify(expected.commands))
      problems.push(`${name}: it runs something else: ${job.commands.join(" | ")}`);
    if (name !== "image" && !/^ {4}timeout-minutes: \d+$/m.test(job.code))
      problems.push(`${name}: no time limit`);

    // Secrets: one line each, in a step's env, in the jobs and the environment that hold it, next to no third-party code.
    for (const line of job.lines.filter((l) => l.includes("secrets."))) {
      const secret = /^ {10}([A-Z_]+): \$\{\{ secrets\.([A-Z_]+) \}\}$/.exec(line);
      const rule =
        secret && secret[1] === secret[2]
          ? HELD_BY.find(({ name: held }) => held === secret[2])
          : undefined;
      if (rule === undefined) problems.push(`${name}: an unexpected secret: ${line.trim()}`);
      else if (!rule.jobs.includes(name) || job.environment !== rule.environment)
        problems.push(`${name}: it is given ${secret![2]}`);
    }
    if (
      job.code.includes("secrets.") &&
      /\b(pnpm|npm|npx|corepack)\b|actions\/cache/.test(job.code)
    )
      problems.push(`${name}: a job with a secret runs third-party code`);
    if (job.commands.some((command) => command.includes("${{")))
      problems.push(`${name}: an expression inside a script`);
  }
  for (const { name: secret, jobs: holders } of HELD_BY) {
    const times = text.split(`secrets.${secret} `).length - 1;
    if (times !== holders.length) problems.push(`${secret} is named ${times} times`);
  }
  return problems;
}

// --- the conditions, run ----------------------------------------------------------------------------------------------------------------

type Result = "success" | "failure" | "skipped" | "cancelled";
type Outcome = { result?: Result; outputs?: Record<string, string> };

/** Evaluates one GitHub expression of the kind this file uses. A name that does not exist reads as an empty string, as on GitHub. */
function evaluate(expression: string, context: Record<string, unknown>): unknown {
  const soft = (value: unknown): unknown =>
    typeof value === "object" && value !== null
      ? new Proxy(value, {
          get: (target, key) => soft((target as Record<string | symbol, unknown>)[key] ?? {}),
        })
      : value;
  // An absent value is an empty object here; `eq` reads it as "".
  const source = expression.replace(
    /([\w.]+) (==|!=) ('[^']*')/g,
    (_all, left: string, operator: string, right: string) =>
      `${operator === "!=" ? "!" : ""}eq(${left}, ${right})`,
  );
  return runInNewContext(source, {
    ...Object.fromEntries(Object.entries(context).map(([key, value]) => [key, soft(value)])),
    eq: (left: unknown, right: string) => (typeof left === "object" ? "" : left) === right,
  });
}

/** The jobs in order, each run or skipped by GitHub's rules, with the outcome the scenario gives to those that run. */
function simulate(text: string, scenario: Record<string, Outcome>, cancelled = false) {
  const results: Record<string, { result: Result; outputs: Record<string, string> }> = {};
  const ran: string[] = [];
  const ancestors = new Map<string, Set<string>>();
  for (const [name, job] of jobsOf(text)) {
    const above = new Set(job.needs.flatMap((need) => [need, ...ancestors.get(need)!]));
    ancestors.set(name, above);
    // Without a status function GitHub adds success(), and that looks at every job above, not only at `needs`.
    const explicit = /\b(cancelled|always|failure|success)\(\)/.test(job.condition ?? "");
    const allGood = [...above].every((need) => results[need]!.result === "success");
    const condition =
      job.condition === undefined ||
      evaluate(job.condition, {
        needs: Object.fromEntries(job.needs.map((need) => [need, results[need]])),
        cancelled: () => cancelled,
      }) === true;
    const runs = condition && (explicit || (allGood && !cancelled));
    if (runs) ran.push(name);
    const { result = "success", outputs = {} } = scenario[name] ?? {};
    results[name] = runs ? { result, outputs } : { result: "skipped", outputs: {} };
  }
  return ran;
}

const RELEASE: Record<string, Outcome> = {
  gate: { outputs: { go: "true", mode: "release", forward_only: "false" } },
  plan: { outputs: { deploy: "true", migrate: "false", previous: "sha256:old", smoke: "full" } },
  image: { outputs: { digest: "sha256:new" } },
  deploy: { outputs: { started: "true" } },
  smoke: { outputs: { verdict: "passed" } },
};
const MIGRATING = {
  ...RELEASE,
  plan: { outputs: { ...RELEASE.plan!.outputs, migrate: "true" } },
};
const MANUAL = {
  ...RELEASE,
  gate: { outputs: { go: "true", mode: "manual", forward_only: "false" } },
};
const failed = (outputs: Record<string, string> = {}): Outcome => ({ result: "failure", outputs });

describe("which jobs run", () => {
  const SCENARIOS: Array<[string, Record<string, Outcome>, string[]]> = [
    ["not a deploy event", { gate: { outputs: { go: "false" } } }, ["gate"]],
    [
      "docs only since the live image",
      { ...RELEASE, plan: { outputs: { deploy: "false", migrate: "false", previous: "" } } },
      ["gate", "plan"],
    ],
    ["the plan stops (pg-boss, a contraction)", { ...RELEASE, plan: failed() }, ["gate", "plan"]],
    [
      "a release with no migration: the reviewer's job is skipped, nobody is waited for",
      RELEASE,
      ["gate", "plan", "image", "deploy", "smoke"],
    ],
    [
      "a release with a migration: it runs, and before the deploy",
      MIGRATING,
      ["gate", "plan", "image", "migrate", "deploy", "smoke"],
    ],
    [
      "the migration fails, or the reviewer says no: nothing is deployed",
      { ...MIGRATING, migrate: failed() },
      ["gate", "plan", "image", "migrate"],
    ],
    [
      "the build or the secret scan fails, with no migration due: nothing is deployed",
      { ...RELEASE, image: failed() },
      ["gate", "plan", "image"],
    ],
    [
      "the build or the secret scan fails: nothing is migrated or deployed",
      { ...MIGRATING, image: failed() },
      ["gate", "plan", "image"],
    ],
    [
      "Render refuses the request: nothing was started, so nothing is put back",
      { ...RELEASE, deploy: failed() },
      ["gate", "plan", "image", "deploy"],
    ],
    [
      "the deploy fails after it started: the previous digest is put back and checked",
      { ...RELEASE, deploy: failed({ started: "true" }) },
      ["gate", "plan", "image", "deploy", "rollback", "restored"],
    ],
    [
      "the smoke test fails twice: the previous digest is put back and checked",
      { ...RELEASE, smoke: failed({ verdict: "failed" }) },
      ["gate", "plan", "image", "deploy", "smoke", "rollback", "restored"],
    ],
    [
      "the smoke job dies before a verdict: red, and the release stays",
      { ...RELEASE, smoke: failed() },
      ["gate", "plan", "image", "deploy", "smoke"],
    ],
    [
      "the rollback itself fails: no check that would look like an all-clear",
      { ...RELEASE, smoke: failed({ verdict: "failed" }), rollback: failed() },
      ["gate", "plan", "image", "deploy", "smoke", "rollback"],
    ],
    [
      "by hand: no build and no migration, the same smoke test and the same automatic rollback",
      { ...MANUAL, smoke: failed({ verdict: "failed" }) },
      ["gate", "plan", "deploy", "smoke", "rollback", "restored"],
    ],
    [
      "by hand with no way back (forward only, or back to an older version): a failure is red and stays",
      {
        ...MANUAL,
        plan: { outputs: { deploy: "true", migrate: "false", previous: "", smoke: "restored" } },
        smoke: failed({ verdict: "failed" }),
      },
      ["gate", "plan", "deploy", "smoke"],
    ],
  ];

  it.each(SCENARIOS)("%s", (_what, scenario, expected) => {
    expect(simulate(deploy, scenario)).toEqual(expected);
  });

  it("a cancelled run starts nothing more", () => {
    expect(simulate(deploy, RELEASE, true)).toEqual([]);
  });

  it.each([
    ["migrate asked for on every release", "    if: needs.plan.outputs.migrate == 'true'\n", ""],
    [
      "a skipped migration taken as good without asking the plan",
      "(needs.plan.outputs.migrate == 'false' && needs.migrate.result == 'skipped')",
      "needs.migrate.result != 'success'",
    ],
    [
      "a failed build taken as good",
      "(needs.gate.outputs.mode == 'manual' && needs.image.result == 'skipped')",
      "needs.image.result != 'success'",
    ],
    [
      "a rollback on any red smoke job",
      "needs.smoke.outputs.verdict == 'failed'",
      "needs.smoke.result == 'failure'",
    ],
    ["a rollback with nothing to go back to", "needs.plan.outputs.previous != '' &&", ""],
    [
      "the deploy's condition without a status function (a skipped job above would skip it)",
      "!cancelled() && needs.plan.result == 'success'",
      "needs.plan.result == 'success'",
    ],
  ])("negative control: %s changes a scenario", (_what, from, to) => {
    expect(deploy).toContain(from);
    const changed = deploy.replace(from, to);
    const differing = SCENARIOS.filter(
      ([, scenario, expected]) =>
        JSON.stringify(simulate(changed, scenario)) !== JSON.stringify(expected),
    );
    expect(differing.length).toBeGreaterThan(0);
  });
});

describe("the queue: one deploy at a time", () => {
  const expression = /^ {2}group: \$\{\{ (.*) \}\}$/m.exec(deploy)?.[1] ?? "";
  const groupOf = (github: unknown) =>
    evaluate(expression, {
      github,
      format: (text: string, value: string) => text.replace("{0}", value),
    });
  const run = (change: object) => ({
    event_name: "workflow_run",
    run_id: "7",
    repository: "o/r",
    event: {
      workflow_run: {
        conclusion: "success",
        event: "push",
        head_repository: { full_name: "o/r" },
        ...change,
      },
    },
  });

  // `github.repository` is compared with another name and not with a text, which `evaluate` does not rewrite: plain JavaScript reads it.
  it("a real deploy and a start by hand share one group", () => {
    expect(groupOf(run({}))).toBe("deploy");
    expect(groupOf({ event_name: "workflow_dispatch", run_id: "8" })).toBe("deploy");
  });

  it("negative control: a run that cannot deploy has its own group, so it cannot push a waiting deploy out", () => {
    for (const change of [
      { conclusion: "failure" },
      { event: "pull_request" },
      { event: "pull_request", head_repository: { full_name: "stranger/r" } },
      { head_repository: { full_name: "stranger/r" } },
    ]) {
      expect(groupOf(run(change))).toBe("deploy-ignored-7");
    }
  });
});

describe("who may do what", () => {
  it("keeps every rule of its policy", () => {
    expect(deployProblems(deploy)).toEqual([]);
  });

  it("the CI workflow it waits for is called CI, and the scripts it runs exist", () => {
    expect(ci).toMatch(/^name: CI$/m);
    expect(packageJson.scripts["smoke:live"]).toBe(
      "tsc -b && node tools/dist/src/deploy/smoke-main.js",
    );
    for (const file of ["plan.ts", "render.ts"])
      expect(read(`tools/src/deploy/${file}`)).toContain("import.meta.main");
  });

  it("no other workflow names one of its secrets or environments", () => {
    for (const text of [ci, audit, read(".github/workflows/publish-image.yml")]) {
      expect(codeLinesOf(text).join("\n")).not.toMatch(
        /RENDER_|secrets\.MIGRATION|^\s*environment:/m,
      );
    }
  });

  const STEP_ENV = "          MODE: ${{ needs.plan.outputs.smoke }}\n";
  it.each([
    [
      "a pull request trigger",
      "  workflow_dispatch:\n",
      "  pull_request_target:\n  workflow_dispatch:\n",
      "a trigger that is not allowed",
    ],
    ["every branch's CI", "    branches: [main]\n", "", "the triggers are not exactly"],
    ["wide permissions", "permissions: {}\n", "permissions: write-all\n", "workflow-wide"],
    [
      "a deploy cancelled by the next",
      "cancel-in-progress: false",
      "cancel-in-progress: true",
      "cancelled by the next one",
    ],
    [
      "the database's environment, and so its reviewer, left out",
      "    environment: production-database\n",
      "",
      "migrate: the environment is none",
    ],
    [
      "the migration URL taken from the environment without a reviewer",
      "    environment: production-database\n",
      "    environment: production-deploy\n",
      "migrate: it is given MIGRATION_DATABASE_URL",
    ],
    [
      "a secret in a job that installs dependencies",
      STEP_ENV,
      `${STEP_ENV}          RENDER_API_KEY: \${{ secrets.RENDER_API_KEY }}\n`,
      "smoke: a job with a secret runs third-party code",
    ],
    [
      "an install next to the Render key",
      "        run: node tools/src/deploy/render.ts live\n",
      "        run: pnpm install && node tools/src/deploy/render.ts live\n",
      "plan: a job with a secret runs third-party code",
    ],
    [
      "the secret in the script",
      "-e MIGRATION_DATABASE_URL --entrypoint",
      "-e MIGRATION_DATABASE_URL=${{ secrets.MIGRATION_DATABASE_URL }} --entrypoint",
      "migrate: an unexpected secret",
    ],
    [
      "an input in the script",
      'run: pnpm smoke:live "$MODE"',
      "run: pnpm smoke:live ${{ needs.plan.outputs.smoke }}",
      "smoke: an expression inside a script",
    ],
    [
      "another secret",
      "${{ secrets.RENDER_SERVICE_ID }}",
      "${{ secrets.OTHER }}",
      "an unexpected secret",
    ],
    [
      "a package written by another job",
      "    environment: production-deploy\n    permissions:\n      contents: read\n",
      "    environment: production-deploy\n    permissions:\n      contents: read\n      packages: write\n",
      "plan: the permissions are contents: read, packages: write",
    ],
    [
      "a failing smoke test let through",
      "        id: smoke\n",
      "        id: smoke\n        continue-on-error: true\n",
      "a failure is let through",
    ],
    [
      "an action at another commit",
      "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
      "actions/setup-node@0000000000000000000000000000000000000000",
      "an action that ci.yml does not use",
    ],
    [
      "a checkout that keeps its credential",
      "          persist-credentials: false\n",
      "",
      "a checkout keeps its credentials",
    ],
    [
      "a job without a limit",
      "    timeout-minutes: 15\n    environment: production-database\n",
      "    environment: production-database\n",
      "migrate: no time limit",
    ],
  ])("negative control: %s", (_what, from, to, expected) => {
    expect(deploy).toContain(from);
    expect(deployProblems(deploy.replace(from, () => to)).join("\n")).toContain(expected);
  });
});

describe("the weekly audit", () => {
  const auditProblems = (text: string) => {
    const problems = supplyProblems(text);
    const lines = codeLinesOf(text);
    const minute = /^ {4}- cron: "(\d+) \d+ \* \* [0-6]"$/m.exec(lines.join("\n"))?.[1];
    if (minute === undefined) problems.push("it is not weekly");
    else if (Number(minute) % 5 === 0) problems.push("it starts at a busy minute");
    const job = jobsOf(text).get("audit");
    if (JSON.stringify(job?.commands) !== JSON.stringify(["pnpm audit --prod"]))
      problems.push("it does not run exactly CI's command");
    if (!lines.join("\n").includes("permissions:\n  contents: read\njobs:"))
      problems.push("it may do more than read");
    if (/secrets\.|^\s*(- )?if:|environment:/m.test(lines.join("\n")))
      problems.push("a secret, an environment or a condition");
    return problems;
  };

  it("runs CI's own command once a week, read-only, with no secret", () => {
    expect(auditProblems(audit)).toEqual([]);
    expect(codeLinesOf(ci)).toContain("        run: pnpm audit --prod");
  });

  it.each([
    ["a full hour", '"23 5', '"0 5', "busy minute"],
    ["monthly", "* * 1", "1 * *", "not weekly"],
    ["a raised level", "audit --prod", "audit --prod --audit-level critical", "exactly CI's"],
    ["a failure let through", "audit --prod", "audit --prod || true", "exactly CI's"],
    ["write access", "  contents: read", "  contents: write", "more than read"],
  ])("negative control: %s", (_what, from, to, expected) => {
    expect(audit).toContain(from);
    expect(auditProblems(audit.replace(from, to)).join("\n")).toContain(expected);
  });
});
