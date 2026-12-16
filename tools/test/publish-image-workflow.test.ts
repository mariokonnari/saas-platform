import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The publish workflow (going-public stop 4, the owner's Q1 = A, note N444) is the only place in the repository that may write a
// package: it pushes the production image to GHCR. Since stop 5 (note N446) deploy.yml calls it with a commit; a tag image-* still
// publishes by itself. These tests read it as text, like tools/test/ci-workflow.test.ts, and fail if its
// policy is weakened: the triggers (a tag image-*, or a call that names the commit), the least privilege (packages: write in its one job, nowhere else), the order
// (build, scan for secrets, and only then log in and push), the token's reach (one step, on standard input), and the digest it prints.
// Each rule is a function of the text, so every rule is shown failing on a changed copy.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string) =>
  readFileSync(path.join(repoRoot, file), "utf8").replace(/\r\n/g, "\n");

const PUBLISH = ".github/workflows/publish-image.yml";
const publish = read(PUBLISH);
const ci = read(".github/workflows/ci.yml");
const packageJson = JSON.parse(read("package.json")) as { scripts: Record<string, string> };

const codeLinesOf = (text: string) =>
  text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));

interface Step {
  name: string;
  lines: string[];
}

/** The steps of the one job, each from its `      - name:` line to the next. */
function stepsOf(text: string): Step[] {
  const steps: Step[] = [];
  let step: Step | undefined;
  let inSteps = false;
  for (const line of codeLinesOf(text)) {
    if (line === "    steps:") {
      inSteps = true;
      continue;
    }
    if (!inSteps) continue;
    const named = /^ {6}- name: (.+)$/.exec(line);
    if (named) steps.push((step = { name: named[1]!, lines: [line] }));
    else step?.lines.push(line);
  }
  return steps;
}

const STEP_NAMES = [
  "Check out the commit to build",
  'Set up pnpm (the version in package.json "packageManager")',
  "Set up Node (the version in .node-version)",
  "Install dependencies",
  "Build the image",
  "Scan the image for secrets before it leaves the runner",
  "Push to GHCR by commit SHA and print the digest",
];
const ALLOWED_ACTIONS = ["actions/checkout", "pnpm/action-setup", "actions/setup-node"];
const pinOf = (text: string, action: string) =>
  new RegExp(`uses: ${action.replace("/", "\\/")}@([0-9a-f]{40}) # v`).exec(text)?.[1];

/** Why the publish workflow breaks its policy; empty when it keeps it. `ciText` is ci.yml, for the action pins and the package rule. */
function publishProblems(text: string, ciText: string): string[] {
  const problems: string[] = [];
  const lines = codeLinesOf(text);
  const code = lines.join("\n");

  // The triggers: a pushed tag image-*, or a call from a workflow of this repository that names the commit, and nothing else.
  const on = lines.indexOf("on:");
  const top = lines.indexOf("permissions: {}");
  if (on === -1 || top === -1 || top < on)
    problems.push("the trigger or the top-level permissions are missing");
  else if (
    JSON.stringify(lines.slice(on + 1, top)) !==
    JSON.stringify([
      "  push:",
      '    tags: ["image-*"]',
      "  workflow_call:",
      "    inputs:",
      "      sha:",
      '        description: "The commit to build, all 40 characters"',
      "        required: true",
      "        type: string",
      "    outputs:",
      "      digest:",
      '        description: "The digest the registry returned"',
      "        value: ${{ jobs.publish.outputs.digest }}",
    ])
  ) {
    problems.push("the trigger is not exactly a push of a tag image-* and a call with a commit");
  }
  if (
    /pull_request|workflow_dispatch|workflow_run|schedule:|branches:|repository_dispatch/.test(code)
  ) {
    problems.push("another trigger is named");
  }

  // Least privilege: nothing for the workflow, contents read and packages write for its one job.
  if (lines.filter((line) => /^permissions:/.test(line)).join() !== "permissions: {}") {
    problems.push("the workflow-wide permissions are not exactly {}");
  }
  const jobs = lines.filter(
    (line) =>
      /^ {2}[a-z][a-z0-9-]*:\s*$/.test(line) && lines.indexOf(line) > lines.indexOf("jobs:"),
  );
  if (JSON.stringify(jobs) !== JSON.stringify(["  publish:"]))
    problems.push("the workflow does not have exactly one job, publish");
  const permissions = lines.indexOf("    permissions:");
  if (
    permissions === -1 ||
    JSON.stringify(lines.slice(permissions, permissions + 4)) !==
      JSON.stringify([
        "    permissions:",
        "      contents: read",
        "      packages: write",
        "    outputs:",
      ])
  ) {
    problems.push("the job's permissions are not exactly contents: read and packages: write");
  }
  if (lines.filter((line) => line.includes("packages:")).length !== 1)
    problems.push("packages is named more than once");
  if (/^\s*packages:/m.test(ciText))
    problems.push("ci.yml names a packages permission: only the publish job may write a package");
  if (
    /^\s*(id-token|attestations|actions|deployments|pull-requests|issues|statuses|checks):/m.test(
      code,
    )
  ) {
    problems.push("another permission is granted");
  }

  // No skip condition, nothing that lets a failure pass.
  if (/^\s*(-\s+)?if:/m.test(code) || code.includes("continue-on-error"))
    problems.push("a condition or continue-on-error is used");
  if (!/^ {4}timeout-minutes: \d+$/m.test(code)) problems.push("the job has no time limit");
  if (!code.includes("  cancel-in-progress: false"))
    problems.push("a second publish cancels the first");

  // The supply chain: first-party actions only, at the same SHA as ci.yml; no credential left by the checkout.
  for (const line of lines.filter((l) => /^\s*(-\s+)?uses:/.test(l))) {
    const used = /uses: ([^@\s]+)@([0-9a-f]{40}) # v\d/.exec(line);
    if (!used || !ALLOWED_ACTIONS.includes(used[1]!)) {
      problems.push(`an action that is not allowed or not pinned: ${line.trim()}`);
      continue;
    }
    if (pinOf(ciText, used[1]!) !== used[2]) problems.push(`${used[1]} is not at ci.yml's SHA`);
  }
  if (!/^ {10}persist-credentials: false$/m.test(code)) {
    problems.push("the checkout keeps its credentials");
  }
  // One commit everywhere: what is checked out, what the label says, and the tag.
  if (!code.includes("          ref: ${{ inputs.sha || github.sha }}")) {
    problems.push("the checkout is not of the commit that was asked for");
  }

  // The order: build, scan, and only then the registry.
  const steps = stepsOf(text);
  if (JSON.stringify(steps.map((step) => step.name)) !== JSON.stringify(STEP_NAMES)) {
    problems.push(
      "the steps are not exactly checkout, pnpm, Node, install, build, scan, push, in that order",
    );
  }
  const byName = (name: string) => steps.find((step) => step.name === name)?.lines.join("\n") ?? "";
  const install = byName("Install dependencies");
  const build = byName("Build the image");
  const scan = byName("Scan the image for secrets before it leaves the runner");
  const push = byName("Push to GHCR by commit SHA and print the digest");
  if (!install.includes("        run: pnpm install --frozen-lockfile"))
    problems.push("the install is not from the lockfile");
  if (!build.includes('if [ "$(git rev-parse HEAD)" != "$SHA" ]; then'))
    problems.push("the build does not check that it is at that commit");
  if (!/ -t saas-platform:publish \.$/m.test(build))
    problems.push("the build does not tag saas-platform:publish");
  if (!build.includes('--label "org.opencontainers.image.source=https://github.com/$REPOSITORY"')) {
    problems.push(
      "the image does not carry the source label that links the package to the repository",
    );
  }
  if (
    scan.split("\n").slice(1).join("\n") !== "        run: pnpm image:scan saas-platform:publish"
  ) {
    problems.push("the scan step is not exactly pnpm image:scan on the built image");
  }

  // The token: one step, on standard input, logged out after the push.
  const outsidePush = steps
    .filter((step) => !step.name.startsWith("Push to GHCR"))
    .map((step) => step.lines.join("\n"))
    .join("\n");
  if (
    (code.match(/secrets\./g) ?? []).length !== 1 ||
    !push.includes("          REGISTRY_TOKEN: ${{ secrets.GITHUB_TOKEN }}")
  ) {
    problems.push("the token is not named exactly once, in the push step");
  }
  if (code.includes("github.token")) problems.push("github.token is read");
  if (
    /docker (login|push)|REGISTRY_TOKEN|ghcr\.io/.test(
      outsidePush.replace(/^.*org\.opencontainers.*$/m, ""),
    )
  ) {
    problems.push("the registry is touched outside the push step");
  }
  if (
    !push.includes(
      'printf \'%s\' "$REGISTRY_TOKEN" | docker login ghcr.io --username "$ACTOR" --password-stdin',
    )
  ) {
    problems.push("the login does not read the token on standard input");
  }
  if (!push.includes("docker logout ghcr.io"))
    problems.push("the job does not log out of the registry");
  const pushAt = push.indexOf("docker push");
  const logoutAt = push.indexOf("docker logout");
  if (pushAt === -1 || logoutAt < pushAt) problems.push("the logout does not follow the push");

  // What is pushed: the commit SHA tag only, once, and the digest printed.
  // Commands, not words: the step's error message also says "docker push".
  if ((push.match(/^\s*docker push /gm) ?? []).length !== 1)
    problems.push("the job does not push exactly once");
  if (!push.includes('target="ghcr.io/${REPOSITORY,,}:$SHA"'))
    problems.push("the image is not tagged with the commit SHA");
  if (/latest/.test(code)) problems.push("a latest tag is named");
  if (!push.includes("sed -nE 's/^.*digest: (sha256:[0-9a-f]{64}).*$/\\1/p'"))
    problems.push("the digest is not read from the push");
  if (
    !push.includes(
      'if [ -z "$digest" ]; then echo "publish: the push printed no digest"; exit 1; fi',
    )
  ) {
    problems.push("a push without a digest does not fail");
  }
  if (!push.includes('echo "digest=$digest" >> "$GITHUB_OUTPUT"'))
    problems.push("the digest is not handed to the caller");
  if (!push.includes('>> "$GITHUB_STEP_SUMMARY"'))
    problems.push("the digest is not printed in the run's summary");

  // Event values reach a script only as environment variables.
  for (const line of lines.filter((l) => l.includes("${{"))) {
    if (
      !/^ {10}([A-Z_]+: \$\{\{ (github\.(repository|actor)|secrets\.GITHUB_TOKEN) \}\}|(SHA|ref): \$\{\{ inputs\.sha \|\| github\.sha \}\})$/.test(
        line,
      ) &&
      ![
        "        value: ${{ jobs.publish.outputs.digest }}",
        "      digest: ${{ steps.push.outputs.digest }}",
      ].includes(line)
    ) {
      problems.push(
        `an expression outside an environment variable, or an unexpected one: ${line.trim()}`,
      );
    }
  }
  return problems;
}

describe("the publish workflow (going-public stops 4 and 5)", () => {
  it("keeps every rule of its policy", () => {
    expect(publishProblems(publish, ci)).toEqual([]);
  });

  it("the repository has exactly four workflows; deploy.yml names packages once, on the job that calls this file, and audit.yml never", () => {
    expect(readdirSync(path.join(repoRoot, ".github/workflows")).sort()).toEqual([
      "audit.yml",
      "ci.yml",
      "deploy.yml",
      "publish-image.yml",
      "throwaway-environment-probe.yml",
    ]);
    const naming = (file: string) =>
      codeLinesOf(read(`.github/workflows/${file}`)).filter((line) => line.includes("packages:"));
    expect(naming("audit.yml")).toEqual([]);
    expect(naming("deploy.yml")).toEqual(["      packages: write"]);
    const caller = codeLinesOf(read(".github/workflows/deploy.yml")).join("\n");
    expect(caller).toContain(
      "      packages: write\n    uses: ./.github/workflows/publish-image.yml\n",
    );
  });

  it("the script it runs exists, and is the compiled image scan", () => {
    expect(packageJson.scripts["image:scan"]).toBe(
      "tsc -b && node tools/dist/src/image/scan-main.js",
    );
  });

  const sub = (from: string, to: string) => (text: string) => {
    if (!text.includes(from))
      throw new Error(`the mutation's text is not in the workflow: ${from}`);
    return text.replace(from, to);
  };
  it.each([
    [
      "a branch trigger added",
      sub('    tags: ["image-*"]', '    tags: ["image-*"]\n    branches: [main]'),
      "another trigger is named",
    ],
    [
      "a manual trigger added",
      sub("on:\n  push:", "on:\n  workflow_dispatch:\n  push:"),
      "not exactly a push of a tag",
    ],
    [
      "a call that need not name the commit",
      sub("        required: true", "        required: false"),
      "not exactly a push of a tag",
    ],
    [
      "another commit checked out than the one asked for",
      sub("          ref: ${{ inputs.sha || github.sha }}\n", ""),
      "not of the commit that was asked for",
    ],
    [
      "the label's commit not compared with the checkout",
      sub('if [ "$(git rev-parse HEAD)" != "$SHA" ]', 'if [ -z "$SHA" ]'),
      "does not check that it is at that commit",
    ],
    [
      "the digest not handed to the caller",
      sub('          echo "digest=$digest" >> "$GITHUB_OUTPUT"\n', ""),
      "not handed to the caller",
    ],
    ["any tag", sub('tags: ["image-*"]', 'tags: ["*"]'), "not exactly a push of a tag image-*"],
    [
      "the workflow-wide permissions widened",
      sub("permissions: {}", "permissions:\n  contents: read"),
      "workflow-wide permissions",
    ],
    [
      "an attestation permission added",
      sub("      packages: write\n", "      packages: write\n      id-token: write\n"),
      "not exactly contents: read and packages: write",
    ],
    [
      "a second job",
      sub("jobs:\n", "jobs:\n  extra:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: true\n"),
      "exactly one job",
    ],
    [
      "a skip condition",
      sub("    name: publish\n", "    name: publish\n    if: github.ref_type == 'tag'\n"),
      "a condition or continue-on-error",
    ],
    [
      "a failing scan let through",
      sub(
        "        run: pnpm image:scan saas-platform:publish",
        "        continue-on-error: true\n        run: pnpm image:scan saas-platform:publish",
      ),
      "a condition or continue-on-error",
    ],
    [
      "a third-party action",
      sub(
        "uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0",
        "uses: docker/login-action@1111111111111111111111111111111111111111 # v3.0.0",
      ),
      "not allowed or not pinned",
    ],
    [
      "an action at another SHA than ci.yml",
      sub(
        "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
        "actions/checkout@0000000000000000000000000000000000000000",
      ),
      "not at ci.yml's SHA",
    ],
    [
      "the checkout keeps its credentials",
      sub("          persist-credentials: false\n", ""),
      "keeps its credentials",
    ],
    [
      "the scan removed",
      sub(
        "      - name: Scan the image for secrets before it leaves the runner\n        run: pnpm image:scan saas-platform:publish\n",
        "",
      ),
      "not exactly checkout, pnpm, Node, install, build, scan, push",
    ],
    [
      "the scan after the push",
      (t: string) => {
        const scanStep =
          "      - name: Scan the image for secrets before it leaves the runner\n        run: pnpm image:scan saas-platform:publish\n\n";
        return `${t.replace(scanStep, "")}\n${scanStep}`;
      },
      "not exactly checkout, pnpm, Node, install, build, scan, push",
    ],
    [
      "the scan on another image",
      sub("pnpm image:scan saas-platform:publish", "pnpm image:scan node:24"),
      "not exactly pnpm image:scan on the built image",
    ],
    [
      "the token in the build step too",
      sub(
        "          SHA: ${{ inputs.sha || github.sha }}\n        run: |\n",
        "          SHA: ${{ inputs.sha || github.sha }}\n          TOKEN: ${{ secrets.GITHUB_TOKEN }}\n        run: |\n",
      ),
      "not named exactly once",
    ],
    [
      "the token on the command line",
      sub(
        'printf \'%s\' "$REGISTRY_TOKEN" | docker login ghcr.io --username "$ACTOR" --password-stdin',
        'docker login ghcr.io --username "$ACTOR" --password "$REGISTRY_TOKEN"',
      ),
      "standard input",
    ],
    ["no logout", sub("          docker logout ghcr.io\n", ""), "does not log out"],
    [
      "a latest tag pushed too",
      sub(
        'docker tag saas-platform:publish "$target"',
        'docker tag saas-platform:publish "$target"\n          docker tag saas-platform:publish "ghcr.io/${REPOSITORY,,}:latest"',
      ),
      "latest",
    ],
    [
      "a second push",
      sub(
        '          docker push "$target" | tee',
        '          docker push "ghcr.io/${REPOSITORY,,}:other"\n          docker push "$target" | tee',
      ),
      "push exactly once",
    ],
    [
      "a missing digest let through",
      sub('if [ -z "$digest" ]; then echo "publish: the push printed no digest"; exit 1; fi', ""),
      "without a digest does not fail",
    ],
    [
      "an event value as script text",
      sub(
        'echo "publish: ghcr.io/${REPOSITORY,,}@$digest"',
        'echo "publish: ${{ github.event.head_commit.message }}"',
      ),
      "outside an environment variable",
    ],
  ])("negative control: %s fails", (_what, mutate, expected) => {
    const problems = publishProblems(mutate(publish), ci);
    expect(problems.join("\n")).toContain(expected);
  });

  it("negative control: ci.yml granting packages fails", () => {
    const widened = ci.replace(
      "permissions:\n  contents: read\n",
      "permissions:\n  contents: read\n  packages: write\n",
    );
    expect(widened).not.toBe(ci);
    expect(publishProblems(publish, widened).join("\n")).toContain(
      "ci.yml names a packages permission",
    );
  });
});
