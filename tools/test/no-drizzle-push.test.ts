import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  forbidsIt,
  invokesPush,
  pushMarkdownLines,
  pushScripts,
  pushWorkflowLines,
} from "../src/policy/no-drizzle-push.js";

// Decision note N56: never use `drizzle-kit push`. It dropped the partitioned stand-in table in the spike
// (note N55). The real repository must not run it from a package.json script, a workflow file or a
// documented command, and each check has a negative control: a copy with one deliberate violation.
//
// What this does NOT cover: code that builds a command at run time is invisible to a text check. (The
// spike's test that ran `push` on purpose, against a throwaway database, was deleted in the data
// foundation, sub-step 4, note N132; the strings below that name `spike/drizzle.config.ts` are only
// samples for the matcher.)

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string) => readFileSync(path.join(repoRoot, file), "utf8");

/** Every package.json of the workspaces and the root, never the ones inside node_modules. */
function packageJsonFiles(): string[] {
  const nested = ["apps", "packages"].flatMap((parent) =>
    readdirSync(path.join(repoRoot, parent), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
      .map((entry) => `${parent}/${entry.name}/package.json`),
  );
  return ["package.json", ...nested, "tools/package.json"].filter((file) =>
    existsSync(path.join(repoRoot, file)),
  );
}

function workflowFiles(): string[] {
  const dir = path.join(repoRoot, ".github", "workflows");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .map((name) => `.github/workflows/${name}`);
}

/** README.md, CLAUDE.md and every Markdown file below docs/. */
function markdownFiles(): string[] {
  const below = (dir: string): string[] =>
    readdirSync(path.join(repoRoot, dir), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? below(`${dir}/${entry.name}`)
        : entry.name.endsWith(".md")
          ? [`${dir}/${entry.name}`]
          : [],
    );
  return ["README.md", "CLAUDE.md", ...below("docs")].filter((file) =>
    existsSync(path.join(repoRoot, file)),
  );
}

describe("the matcher", () => {
  it.each([
    "drizzle-kit push",
    "pnpm exec drizzle-kit push",
    "npx drizzle-kit push --force",
    "pnpm dlx drizzle-kit push",
    "drizzle-kit --config spike/drizzle.config.ts push",
    "drizzle-kit --verbose push --strict",
    "drizzle-kit push:pg",
    "node node_modules/drizzle-kit/bin.cjs push --config x.ts",
    "DRIZZLE-KIT PUSH",
    "drizzle-kit   push",
  ])("catches: %s", (command) => {
    expect(invokesPush(command)).toBe(true);
  });

  it.each([
    "drizzle-kit generate --config spike/drizzle.config.ts",
    "drizzle-kit generate --custom --name=push_helpers",
    "drizzle-kit migrate",
    "drizzle-kit check",
    "drizzle-kit pull",
    "drizzle-kit studio",
    "git push origin spike/runtime-assumptions",
    "push with tablesFilter",
    "drizzle-kit --version",
  ])("does not catch: %s", (command) => {
    expect(invokesPush(command)).toBe(false);
  });
});

describe("package.json scripts", () => {
  it.each(packageJsonFiles())("%s has no script that runs drizzle-kit push", (file) => {
    expect(pushScripts(read(file))).toEqual([]);
  });

  it("finds the package.json files it is meant to read (so an empty list cannot pass)", () => {
    expect(packageJsonFiles()).toEqual(
      expect.arrayContaining(["package.json", "packages/db/package.json", "apps/api/package.json"]),
    );
  });

  it("negative control: the real packages/db/package.json with a push script is rejected", () => {
    const real = JSON.parse(read("packages/db/package.json")) as {
      scripts: Record<string, string>;
    };
    real.scripts["db:push"] = "drizzle-kit push --config spike/drizzle.config.ts";
    expect(pushScripts(JSON.stringify(real))).toEqual([
      "db:push: drizzle-kit push --config spike/drizzle.config.ts",
    ]);
  });

  it("negative control: a push hidden behind another command in a script is rejected", () => {
    const text = JSON.stringify({ scripts: { setup: "pnpm build && pnpm exec drizzle-kit push" } });
    expect(pushScripts(text)).toHaveLength(1);
  });
});

describe("workflow files", () => {
  it.each(workflowFiles())("%s does not run drizzle-kit push", (file) => {
    expect(pushWorkflowLines(read(file))).toEqual([]);
  });

  it("negative control: the real workflow with a push step added is rejected", () => {
    const changed = `${read(".github/workflows/ci.yml")}\n      - run: pnpm exec drizzle-kit push --force\n`;
    expect(pushWorkflowLines(changed)).toEqual(["- run: pnpm exec drizzle-kit push --force"]);
  });

  it("a comment that mentions the command is not a command (GitHub does not read comments)", () => {
    expect(pushWorkflowLines("      # never run drizzle-kit push here\n")).toEqual([]);
  });
});

describe("documented commands in Markdown", () => {
  it.each(markdownFiles())("%s tells nobody to run drizzle-kit push", (file) => {
    expect(pushMarkdownLines(read(file))).toEqual([]);
  });

  it("finds the Markdown files it is meant to read (so an empty list cannot pass)", () => {
    expect(markdownFiles()).toEqual(
      expect.arrayContaining(["README.md", "CLAUDE.md", "docs/project-brief.md"]),
    );
  });

  it("negative control: a fenced command in a copy of the README is rejected", () => {
    const changed = `${read("README.md")}\n\`\`\`powershell\npnpm exec drizzle-kit push\n\`\`\`\n`;
    expect(pushMarkdownLines(changed)).toEqual(["pnpm exec drizzle-kit push"]);
  });

  it("negative control: an instruction in prose is rejected", () => {
    expect(pushMarkdownLines("To apply the schema, run `drizzle-kit push` once.\n")).toHaveLength(
      1,
    );
  });

  it("negative control: a fenced block hides nothing, even one that says never", () => {
    const text = "```sh\n# never forget: drizzle-kit push\n```\n";
    expect(pushMarkdownLines(text)).toHaveLength(1);
  });

  it("a prose sentence that forbids the command is allowed", () => {
    expect(forbidsIt("Never use `drizzle-kit push`; it dropped the table.")).toBe(true);
    expect(pushMarkdownLines("Never use `drizzle-kit push`; it dropped the table.\n")).toEqual([]);
  });

  it("a mermaid diagram is not a command", () => {
    expect(pushMarkdownLines("```mermaid\nT->>K: drizzle-kit push\n```\n")).toEqual([]);
  });

  it("the decision note that forbids the command exists in the brief", () => {
    expect(read("docs/project-brief.md")).toMatch(/\| N56 \| \*\*Never use `drizzle-kit push`/);
  });
});
