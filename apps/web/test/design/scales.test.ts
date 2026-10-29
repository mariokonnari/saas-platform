import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseDeclarations } from "../../src/design/contrast.js";

// ADR 0009 rules 5, 6 and 9: weights 400 and 500 (600 for headings only), a 4px base, and motion that
// `prefers-reduced-motion` removes. The scales are plain data in the stylesheets, so a text check is
// enough. Each rule has a negative control on the real file.

const read = (file: string) =>
  readFileSync(fileURLToPath(new URL(`../../src/styles/${file}`, import.meta.url)), "utf8");
const tokensCss = read("tokens.css");
const utilitiesCss = read("utilities.css");

function mutated(source: string, from: string, to: string): string {
  expect(source.split(from).length - 1, `"${from}" must occur exactly once`).toBe(1);
  return source.replace(from, to);
}

/** Problems with the spacing scale: every step is N times 4px, and is named N. */
function spacingProblems(css: string): string[] {
  const problems: string[] = [];
  for (const [name, values] of parseDeclarations(css)) {
    const match = /^--spacing-(\d+)$/.exec(name);
    if (match === null) continue;
    const px = /^(\d+)px$/.exec(values[0]!);
    if (px === null || Number(px[1]) !== Number(match[1]) * 4) {
      problems.push(
        `${name}: ${values[0]} is not ${Number(match[1]) * 4}px (the name is the number of 4px steps)`,
      );
    }
  }
  return problems;
}

/** Problems with line heights: each is a multiple of 4px, so text sits on the grid. */
function lineHeightProblems(css: string): string[] {
  const problems: string[] = [];
  for (const [name, values] of parseDeclarations(css)) {
    if (!name.endsWith("--line-height")) continue;
    const px = /^(\d+)px$/.exec(values[0]!);
    if (px === null || Number(px[1]) % 4 !== 0)
      problems.push(`${name}: ${values[0]} is not a multiple of 4px`);
  }
  for (const match of css.matchAll(/(?<![\w-])line-height:\s*([^;]+);/g)) {
    const px = /^(\d+)px$/.exec(match[1]!.trim());
    if (px === null || Number(px[1]) % 4 !== 0)
      problems.push(`line-height: ${match[1]} is not a multiple of 4px`);
  }
  return problems;
}

/** Problems with weights: only 400 and 500 as theme weights, and 600 only in a heading utility. */
function weightProblems(tokens: string, utilities: string): string[] {
  const problems: string[] = [];
  for (const [name, values] of parseDeclarations(tokens)) {
    if (name.startsWith("--font-weight-") && !["400", "500"].includes(values[0]!)) {
      problems.push(`${name}: ${values[0]} is not 400 or 500`);
    }
  }
  const heading = parseDeclarations(tokens).get("--weight-heading");
  if (heading?.[0] !== "600") problems.push("--weight-heading is not 600");
  const blocks = [...utilities.matchAll(/@utility\s+([\w-]+)\s*\{([^}]*)\}/g)];
  for (const [, name, body] of blocks) {
    const sets = /font-weight\s*:/.test(body!);
    if (sets && !/^text-(?:heading|display)/.test(name!)) {
      problems.push(`@utility ${name} sets a weight but is not a heading utility`);
    }
  }
  if (/font-weight\s*:\s*(?!var\(--weight-heading\))\S/.test(utilities)) {
    problems.push("a utility writes a font-weight that is not var(--weight-heading)");
  }
  return problems;
}

/** Problems with motion: every duration has a reduced-motion override of 0ms (declared last). */
function motionProblems(tokens: string): string[] {
  const problems: string[] = [];
  const declarations = parseDeclarations(tokens);
  const durations = [...declarations.keys()].filter((name) => name.startsWith("--duration-"));
  if (durations.length === 0) problems.push("no --duration-* token found");
  for (const name of durations) {
    const values = declarations.get(name)!;
    if (values.length !== 2 || values[1] !== "0ms") {
      problems.push(
        `${name} has no reduced-motion override to 0ms (declared: ${values.join(", ")})`,
      );
    }
  }
  if (!/@media\s*\(prefers-reduced-motion:\s*reduce\)/.test(tokens)) {
    problems.push("no prefers-reduced-motion block");
  }
  return problems;
}

describe("the 4px base (ADR 0009 rule 6)", () => {
  it("the real spacing scale is N times 4px for the step named N", () => {
    expect(spacingProblems(tokensCss)).toEqual([]);
  });

  it("the real line heights are multiples of 4px", () => {
    expect(lineHeightProblems(tokensCss + utilitiesCss)).toEqual([]);
  });

  it("negative control: a 10px step named 2, and a 5px step named 5, are rejected", () => {
    expect(
      spacingProblems(mutated(tokensCss, "--spacing-2: 8px;", "--spacing-2: 10px;")),
    ).toHaveLength(1);
    expect(
      spacingProblems(mutated(tokensCss, "--spacing-4: 16px;", "--spacing-5: 5px;")),
    ).toHaveLength(1);
  });

  it("negative control: a 22px line height is rejected", () => {
    expect(
      lineHeightProblems(
        mutated(tokensCss, "--text-small--line-height: 20px;", "--text-small--line-height: 22px;"),
      ),
    ).toHaveLength(1);
  });
});

describe("weights (ADR 0009 rule 5): 400 and 500, and 600 for headings only", () => {
  it("the real files follow the rule", () => {
    expect(weightProblems(tokensCss, utilitiesCss)).toEqual([]);
  });

  it("negative control: a theme weight of 600 (font-semibold for everyone) is rejected", () => {
    const css = mutated(
      tokensCss,
      "--font-weight-medium: 500;",
      "--font-weight-medium: 500;\n--font-weight-semibold: 600;",
    );
    expect(weightProblems(css, utilitiesCss)).toEqual([
      "--font-weight-semibold: 600 is not 400 or 500",
    ]);
  });

  it("negative control: a non-heading utility that sets a weight is rejected", () => {
    const css = `${utilitiesCss}\n@utility text-loud {\n  font-weight: var(--weight-heading);\n}\n`;
    expect(weightProblems(tokensCss, css)).toEqual([
      "@utility text-loud sets a weight but is not a heading utility",
    ]);
  });

  it("negative control: a heading utility with a literal 700 is rejected", () => {
    const css = mutated(
      utilitiesCss,
      "font-weight: var(--weight-heading);\n  letter-spacing",
      "font-weight: 700;\n  letter-spacing",
    );
    expect(weightProblems(tokensCss, css)).toEqual([
      "a utility writes a font-weight that is not var(--weight-heading)",
    ]);
  });
});

describe("reduced motion (ADR 0009 rule 9)", () => {
  it("every real duration token is set to 0ms by the reduced-motion block", () => {
    expect(motionProblems(tokensCss)).toEqual([]);
  });

  it("negative control: a new duration with no override is rejected", () => {
    const css = mutated(
      tokensCss,
      "--duration-slow: 250ms;",
      "--duration-slow: 250ms;\n  --duration-xl: 600ms;",
    );
    expect(motionProblems(css)).toEqual([
      "--duration-xl has no reduced-motion override to 0ms (declared: 600ms)",
    ]);
  });

  it("negative control: the override block removed is rejected", () => {
    const css = tokensCss.replace(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}\n/, "");
    expect(css).not.toBe(tokensCss);
    expect(motionProblems(css).length).toBeGreaterThan(3);
  });

  it("negative control: an override that is not 0ms is rejected", () => {
    const css = mutated(tokensCss, "--duration-fast: 0ms;", "--duration-fast: 50ms;");
    expect(motionProblems(css)).toEqual([
      "--duration-fast has no reduced-motion override to 0ms (declared: 100ms, 50ms)",
    ]);
  });
});
