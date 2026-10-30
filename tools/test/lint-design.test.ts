import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error eslint.config.js is plain JavaScript with JSDoc types, outside this project.
import { DERIVED_STATES, SEMANTIC_TOKENS } from "../../eslint.config.js";

// Meta-tests for the design rules in eslint.config.js (ADR 0009 rules 1 and 11, assumption 29, ADR 0008
// "lint-fixture meta-tests"). Each fixture under tools/lint-fixtures/apps/web/src is linted through the
// Node API as if it lived at that path under the repository root, and the messages are compared with the
// `// expect:` annotations: the rules must flag exactly the annotated lines, no more and no fewer. The
// normal lint run ignores the fixtures, so `pnpm lint` stays green while these tests prove the rules fail.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const fixturesDir = path.join(repoRoot, "tools", "lint-fixtures");

interface Finding {
  line: number;
  tag: string;
  form: string;
}

/** `// expect: <ruleId> <tag> <form>` applies to the next line that is not a comment or blank. */
function parseExpectations(source: string): Finding[] {
  const expected: Finding[] = [];
  let pending: Omit<Finding, "line">[] = [];
  source.split("\n").forEach((text, index) => {
    const trimmed = text.trim();
    const match = /^\/\/ expect: (\S+) (\S+) (\S+)$/.exec(trimmed);
    if (match) {
      pending.push({ tag: match[2]!, form: match[3]! });
      return;
    }
    if (trimmed === "" || trimmed.startsWith("//") || trimmed.startsWith("/*")) return;
    for (const item of pending) expected.push({ ...item, line: index + 1 });
    pending = [];
  });
  if (pending.length > 0) throw new Error("an expect comment has no code line after it");
  return expected;
}

// The fixtures of apps/web/src and of apps/web/src/components (the wrappers have their own rules).
const designFixtures = ["apps/web/src", "apps/web/src/components"]
  .flatMap((dir) =>
    readdirSync(path.join(fixturesDir, dir))
      .filter((name) => name.startsWith("design-"))
      .map((name) => `${dir}/${name}`),
  )
  .sort();
const sources = new Map<string, string>();
const eslint = new ESLint({ cwd: repoRoot });

async function lint(source: string, asPath: string): Promise<ESLint.LintResult> {
  const [result] = await eslint.lintText(source, { filePath: path.join(repoRoot, asPath) });
  return result!;
}

/** The design messages of a result: [line, tag]. */
function designFindings(result: ESLint.LintResult): { line: number; tag: string }[] {
  return result.messages
    .map((message) => ({
      line: message.line,
      tag: /\[(design:[\w-]+)\]/.exec(message.message)?.[1],
    }))
    .filter((finding): finding is { line: number; tag: string } => finding.tag !== undefined);
}

const results = new Map<string, ESLint.LintResult>();
beforeAll(async () => {
  for (const fixture of designFixtures) {
    const source = readFileSync(path.join(fixturesDir, fixture), "utf8");
    sources.set(fixture, source);
    results.set(fixture, await lint(source, fixture));
  }
}, 120_000);

const byKey = (a: { line: number; tag: string }, b: { line: number; tag: string }) =>
  `${String(a.line).padStart(5, "0")} ${a.tag}`.localeCompare(
    `${String(b.line).padStart(5, "0")} ${b.tag}`,
  );

const NO_FINDINGS = [
  "apps/web/src/components/design-react-aria-allowed.tsx",
  "apps/web/src/design-allowed.tsx",
  "apps/web/src/design-known-gaps.tsx",
  "apps/web/src/design-violations-in-src-test.test.tsx",
];
const VIOLATING = designFixtures.filter((fixture) => !NO_FINDINGS.includes(fixture));

describe("the design rules: fixtures that must fail", () => {
  it("has the fixtures to run", () => {
    expect(VIOLATING).toEqual([
      "apps/web/src/components/design-icon-in-components.tsx",
      "apps/web/src/components/design-unstable-api.tsx",
      "apps/web/src/design-arbitrary-values.tsx",
      "apps/web/src/design-color-literals.tsx",
      "apps/web/src/design-focus-ring.tsx",
      "apps/web/src/design-icon-boundary.tsx",
      "apps/web/src/design-inline-disable.tsx",
      "apps/web/src/design-inline-style.tsx",
      "apps/web/src/design-palette-and-roles.tsx",
      "apps/web/src/design-react-aria-boundary.tsx",
    ]);
  });

  it.each(VIOLATING)("%s: the rules flag exactly the annotated lines", (fixture) => {
    const expected = parseExpectations(sources.get(fixture)!).map(({ line, tag }) => ({
      line,
      tag,
    }));
    expect(designFindings(results.get(fixture)!).sort(byKey)).toEqual(expected.sort(byKey));
  });

  it("every message names the rule and says what to do instead", () => {
    for (const fixture of VIOLATING) {
      for (const message of results.get(fixture)!.messages) {
        if (!message.message.includes("[design:")) continue;
        expect(message.message, fixture).toMatch(/\[design:[\w-]+\] \S/);
        expect(message.message.length, fixture).toBeGreaterThan(80);
      }
    }
  });

  describe("coverage: every rule is proven in every form it must catch", () => {
    const required: Record<string, string[]> = {
      "design:color-literal": [
        "hex-3",
        "hex-4",
        "hex-6",
        "hex-8",
        "hex-uppercase",
        "hex-in-declaration",
        "function-rgb",
        "function-rgba",
        "function-hsl",
        "function-oklch",
        "function-color-mix",
        "function-color",
        "function-uppercase",
        "named",
        "named-uppercase",
        "named-padded",
        "named-declaration",
        "template-hex",
        "template-function",
        "template-tail",
        "jsx-attribute",
        "object-value",
        "array-element",
        "call-argument",
      ],
      "design:inline-style": [
        "style-object",
        "style-variable",
        "style-string",
        "style-on-component",
      ],
      "design:arbitrary-value": [
        "width",
        "among-others",
        "variant-prefix",
        "important",
        "negative",
        "data-attribute",
        "aria-attribute",
        "group-variant",
        "arbitrary-variant",
        "arbitrary-property",
        "css-variable-shorthand",
        "css-variable-shorthand-variant",
        "template",
        "template-tail",
        "jsx-attribute",
      ],
      "design:default-palette": [
        "background",
        "text",
        "border-side",
        "variant-prefix",
        "white",
        "black",
        "ring-offset",
        "gradient",
        "divide",
        "among-others",
        "template",
      ],
      "design:react-aria": [
        "static",
        "namespace",
        "type-only",
        "side-effect",
        "reexport",
        "reexport-all",
        "subpath",
        "react-aria-package",
        "react-stately",
        "at-react-aria",
        "dynamic",
        "require",
        "import-equals",
      ],
      "design:unstable-api": [
        "named",
        "aliased",
        "string-named",
        "among-others",
        "reexport",
        "namespace-member",
        "namespace-member-computed",
        "destructured-from-import",
      ],
      "design:token-role": ["text-hairline", "text-control-border", "variant-prefix"],
      "design:outline-none": [
        "plain",
        "zero",
        "hidden",
        "variant-prefix",
        "stacked-variants",
        "among-others",
        "template",
        "jsx-attribute",
      ],
      "design:icon-import": [
        "static",
        "namespace",
        "type-only",
        "side-effect",
        "reexport",
        "reexport-all",
        "subpath",
        "dynamic",
        "require",
        "import-equals",
      ],
      "design:opacity": [
        "unlisted-percent",
        "muted",
        "control-border",
        "accent-not-allowed",
        "variant-prefix",
        "wrong-token-for-percent",
        "text-token-wrong-percent",
        "template",
        "prefix-of-allowed-percent",
        "decimal-of-allowed-percent",
      ],
    };
    const all = designFixtures.flatMap((fixture) =>
      parseExpectations(readFileSync(path.join(fixturesDir, fixture), "utf8")),
    );

    it.each(Object.keys(required))("%s has a fixture for each required form", (tag) => {
      const forms = new Set(
        all.filter((finding) => finding.tag === tag).map((finding) => finding.form),
      );
      expect(required[tag]!.filter((form) => !forms.has(form))).toEqual([]);
    });
  });
});

describe("what the design rules must allow", () => {
  it.each(NO_FINDINGS)("%s produces no design message", (fixture) => {
    expect(designFixtures).toContain(fixture);
    expect(parseExpectations(sources.get(fixture)!)).toEqual([]);
    expect(designFindings(results.get(fixture)!)).toEqual([]);
  });

  it("the allowed fixture produces no message from any rule", () => {
    expect(results.get("apps/web/src/design-allowed.tsx")!.messages).toEqual([]);
  });
});

describe("scope: the rules stop where the ADR says they stop", () => {
  // No JSX, so it parses as .ts too: a parse error would also produce no design message, and prove nothing.
  const violating = () =>
    [
      'export const a = "#1d1d1f";',
      'export const b = "w-[13px]";',
      'export const c = "bg-red-500";',
      'export const d = "red";',
      'export const e = "text-hairline";',
      'export const f = "bg-text/40";',
      "",
    ].join("\n");

  it("the same violating source is flagged as apps/web/src/*.tsx and as apps/web/src/*.ts", async () => {
    expect(designFindings(await lint(violating(), "apps/web/src/x.tsx")).length).toBe(6);
    expect(designFindings(await lint(violating(), "apps/web/src/nested/deep/x.ts")).length).toBe(6);
  });

  it.each([
    ["apps/api/src/x.ts", "another workspace"],
    ["apps/web/test/x.ts", "apps/web/test"],
    ["apps/web/src/x.test.tsx", "a test inside apps/web/src"],
    ["apps/web/vite.config.ts", "the Vite configuration"],
    ["tools/src/x.ts", "tools"],
  ])("the same source as %s (%s) is not flagged", async (asPath) => {
    expect(designFindings(await lint(violating(), asPath))).toEqual([]);
  });

  it("the boundary rules still apply to apps/web/src (the design block repeats them)", async () => {
    const result = await lint(
      'import { db } from "@saas/db";\nexport { db };\n',
      "apps/web/src/x.ts",
    );
    expect(
      result.messages.map((message) => /\[(boundary:[\w-]+)\]/.exec(message.message)?.[1]),
    ).toContain("boundary:web-db");
  });

  it("the skipped-test rule still applies to a test inside apps/web/src", async () => {
    const result = await lint('it.skip("x", () => {});\n', "apps/web/src/x.test.tsx");
    expect(
      result.messages.map((message) => /\[(tests:[\w-]+)\]/.exec(message.message)?.[1]),
    ).toContain("tests:no-skip");
  });
});

describe("scope: the icon library is allowed in exactly one file", () => {
  const importIcon = 'import { Check } from "lucide-react";\nexport const used = [Check];\n';
  const tags = (result: ESLint.LintResult) => designFindings(result).map((finding) => finding.tag);

  it("components/icon.tsx may import it, by its exact path", async () => {
    expect(tags(await lint(importIcon, "apps/web/src/components/icon.tsx"))).toEqual([]);
  });

  it.each([
    "apps/web/src/components/button.tsx",
    "apps/web/src/components/icons.tsx",
    "apps/web/src/components/nested/icon.tsx",
    "apps/web/src/icon.tsx",
    "apps/web/src/design-page/Components.tsx",
  ])("%s may not", async (asPath) => {
    expect(tags(await lint(importIcon, asPath))).toEqual(["design:icon-import"]);
  });

  it("icon.tsx still obeys every other design rule: a colour literal, a bracket class and outline-none", async () => {
    const source = [
      importIcon,
      'export const a = "#1d1d1f";',
      'export const b = "w-[13px]";',
      'export const c = "outline-none";',
      "",
    ].join("\n");
    expect(tags(await lint(source, "apps/web/src/components/icon.tsx")).sort()).toEqual([
      "design:arbitrary-value",
      "design:color-literal",
      "design:outline-none",
    ]);
  });

  it("the icon boundary and the outline rule stop where the other design rules stop", async () => {
    const source = 'import { Check } from "lucide-react";\nexport const a = "outline-none";\n';
    for (const asPath of ["apps/web/test/x.ts", "apps/api/src/x.ts", "apps/web/src/x.test.tsx"]) {
      expect(tags(await lint(source, asPath)), asPath).toEqual([]);
    }
  });
});

describe("the rules are generated from the same data as the contrast test", () => {
  const messagesFor = async (text: string) =>
    designFindings(await lint(`export const x = "${text}";\n`, "apps/web/src/x.ts"));

  it("the seven semantic tokens are exactly the ones in tokens.css", () => {
    const css = readFileSync(path.join(repoRoot, "apps/web/src/styles/tokens.css"), "utf8");
    const declared = [...css.matchAll(/--color-([\w-]+):\s*var\(/g)].map((match) => match[1]!);
    expect([...SEMANTIC_TOKENS].sort()).toEqual(declared.sort());
  });

  it("every derived state is allowed, and the same token one percent higher is not", async () => {
    expect(DERIVED_STATES.length).toBeGreaterThan(3);
    for (const { token, percent } of DERIVED_STATES as { token: string; percent: number }[]) {
      expect(await messagesFor(`bg-${token}/${percent}`), `bg-${token}/${percent}`).toEqual([]);
      expect(await messagesFor(`hover:bg-${token}/${percent}`)).toEqual([]);
      expect(
        (await messagesFor(`bg-${token}/${percent + 1}`)).map((finding) => finding.tag),
      ).toEqual(["design:opacity"]);
    }
  });

  it("a token with no opacity is always allowed, in every colour utility", async () => {
    for (const token of SEMANTIC_TOKENS as string[]) {
      expect(await messagesFor(`bg-${token} border-${token} outline-${token}`)).toEqual([]);
    }
  });
});

describe("bypass attempts", () => {
  it("a disable comment does not hide a design violation, and ESLint warns that it has no effect", () => {
    const result = results.get("apps/web/src/design-inline-disable.tsx")!;
    expect(designFindings(result).length).toBe(2);
    expect(
      result.messages.some(
        (message) => message.severity === 1 && /has no effect/.test(message.message),
      ),
    ).toBe(true);
  });
});

describe("scope of the React Aria rules (step d2)", () => {
  const source = 'import { Button } from "react-aria-components";\nexport const b = Button;\n';
  const tagsAt = async (asPath: string) =>
    designFindings(await lint(source, asPath)).map((finding) => finding.tag);

  it("a page outside components/ may not import React Aria", async () => {
    expect(await tagsAt("apps/web/src/pages/x.tsx")).toEqual(["design:react-aria"]);
  });

  it.each([
    "apps/web/src/components/x.tsx",
    "apps/web/src/components/deep/x.tsx",
    "apps/web/test/x.tsx",
    "apps/web/src/x.test.tsx",
  ])("%s may import React Aria", async (asPath) => {
    const result = await lint(source, asPath);
    expect(result.messages.filter((m) => m.message.includes("[design:react-aria]"))).toEqual([]);
  });

  it("the UNSTABLE_ ban holds in components/ and in pages, and not in a test", async () => {
    const unstable =
      'import { UNSTABLE_ToastRegion } from "react-aria-components";\nexport const t = UNSTABLE_ToastRegion;\n';
    const hits = async (asPath: string) =>
      (await lint(unstable, asPath)).messages.filter((m) =>
        m.message.includes("[design:unstable-api]"),
      ).length;
    expect(await hits("apps/web/src/components/toast.tsx")).toBe(1);
    expect(await hits("apps/web/src/pages/x.tsx")).toBe(1);
    expect(await hits("apps/web/test/x.tsx")).toBe(0);
  });
});
