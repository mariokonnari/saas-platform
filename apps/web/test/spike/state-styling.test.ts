import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import { compileCss, indexCss, ruleOf } from "../support/tailwind.js";

// Criterion "Styling by state" (brief, "Sub-step d2"): every state React Aria exposes is styleable without
// brackets, with Tailwind 4's native `data-<name>:` variant. This decides that
// `tailwindcss-react-aria-components` is NOT needed. The real class lists of the wrappers are compiled by
// Tailwind and each state variant is checked to select the attribute it names (a typo such as
// `data-selcted:` makes a rule too, so "makes a rule" alone proves nothing).

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const classesSource = readFileSync(
  fileURLToPath(new URL("../../src/components/classes.ts", import.meta.url)),
  "utf8",
);

/** Every class in the string and template literals of a source file (an interpolation is dropped). */
function classTokens(source: string): string[] {
  // Comments are not classes: a `//` line and a `/* */` block (a backticked word in a doc comment is not a template).
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const literals = [...code.matchAll(/"([^"\n]*)"|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? "");
  const tokens = literals.flatMap((text) => text.replace(/\$\{[^}]*\}/g, " ").split(/\s+/));
  return [...new Set(tokens.filter((token) => token !== "" && !token.includes("/components")))];
}

// The states React Aria exposes, and the attribute each one's class must select.
const STATES: Record<string, string> = {
  hovered: "[data-hovered]",
  pressed: "[data-pressed]",
  "focus-visible": "[data-focus-visible]",
  focused: "[data-focused]",
  selected: "[data-selected]",
  disabled: "[data-disabled]",
  entering: "[data-entering]",
  exiting: "[data-exiting]",
  expanded: '[aria-expanded="true"]',
};

/** Problems with the state variants in a list of classes, given the compiled output. */
function stateProblems(tokens: readonly string[], output: string): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const variant = /^(?:data-([\w-]+)|(aria-expanded)):/.exec(token);
    if (variant === null) continue;
    const state = variant[1] === undefined ? "expanded" : variant[1];
    seen.add(state);
    const expected = STATES[state];
    const rule = ruleOf(output, token);
    if (expected === undefined)
      problems.push(`${token}: ${state} is not a state React Aria exposes`);
    else if (rule === null) problems.push(`${token}: makes no rule`);
    else if (!rule.includes(expected))
      problems.push(`${token}: the rule does not select ${expected}`);
  }
  for (const state of Object.keys(STATES)) {
    if (!seen.has(state)) problems.push(`no class styles the state "${state}"`);
  }
  return problems;
}

describe("styling by state, with no plugin and no brackets", () => {
  const tokens = classTokens(classesSource);

  it("finds the classes of the wrappers", () => {
    expect(tokens.length).toBeGreaterThan(40);
    expect(tokens).toContain("data-selected:text-accent");
  });

  it("every class of the wrappers makes a rule (no dead class)", async () => {
    const output = await compileCss(indexCss, tokens);
    expect(tokens.filter((token) => ruleOf(output, token) === null)).toEqual([]);
  });

  it("every state is styled, and each state class selects the attribute it names", async () => {
    const output = await compileCss(indexCss, tokens);
    expect(stateProblems(tokens, output)).toEqual([]);
  });

  it("no class in the wrappers uses a bracket, an arbitrary value or a variable shorthand", () => {
    expect(tokens.filter((token) => /\[|\]|\(--/.test(token))).toEqual([]);
  });

  it("the native variants are what makes the rule: hovered, pressed, focus-visible and selected", async () => {
    const output = await compileCss(indexCss, [
      "data-hovered:bg-text/6",
      "data-pressed:bg-text/10",
      "data-focus-visible:bg-text/6",
      "data-selected:text-accent",
    ]);
    expect(ruleOf(output, "data-hovered:bg-text/6")).toContain("[data-hovered]");
    expect(ruleOf(output, "data-pressed:bg-text/10")).toContain("[data-pressed]");
    expect(ruleOf(output, "data-focus-visible:bg-text/6")).toContain("[data-focus-visible]");
    expect(ruleOf(output, "data-selected:text-accent")).toContain("[data-selected]");
  });
});

describe("negative controls for the state check", () => {
  it("a typo in a state name makes a rule, and the state check still rejects it", async () => {
    const typo = tokensWith("data-selected:text-accent", "data-selcted:text-accent");
    const output = await compileCss(indexCss, typo);
    expect(ruleOf(output, "data-selcted:text-accent")).not.toBeNull();
    expect(stateProblems(typo, output)).toEqual([
      "data-selcted:text-accent: selcted is not a state React Aria exposes",
      'no class styles the state "selected"',
    ]);
  });

  it("a removed state class is reported", async () => {
    const without = classTokens(classesSource).filter(
      (token) => !token.startsWith("data-exiting:"),
    );
    const output = await compileCss(indexCss, without);
    expect(stateProblems(without, output)).toEqual(['no class styles the state "exiting"']);
  });

  it("the bracket form data-[selected]: makes the same rule, so brackets are never needed", async () => {
    const output = await compileCss(indexCss, [
      "data-[selected]:text-accent",
      "data-selected:text-accent",
    ]);
    expect(ruleOf(output, "data-[selected]:text-accent")).toContain("[data-selected]");
  });

  it("and the d1 lint rule rejects the bracket form in a component file", async () => {
    const eslint = new ESLint({ cwd: repoRoot });
    const [result] = await eslint.lintText('export const x = "data-[selected]:text-accent";\n', {
      filePath: `${repoRoot}apps/web/src/components/x.ts`,
    });
    expect(
      result!.messages.map((message) => /\[(design:[\w-]+)\]/.exec(message.message)?.[1]),
    ).toEqual(["design:arbitrary-value"]);
    // The first ESLint run loads the whole config and the TypeScript parser: about a second locally and
    // 40 seconds in the Linux container on a bind-mounted folder (measured), so the timeout is explicit.
  }, 180_000);

  it("the plugin is not installed, and nothing needs it", () => {
    const manifest = JSON.parse(
      readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8"),
    ) as { dependencies?: object; devDependencies?: object };
    const names = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
    expect(names).not.toContain("tailwindcss-react-aria-components");
  });
});

function tokensWith(from: string, to: string): string[] {
  return classTokens(classesSource).map((token) => (token === from ? to : token));
}
