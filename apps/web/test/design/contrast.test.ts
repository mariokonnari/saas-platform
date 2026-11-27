import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  compositeOver,
  contrastRatio,
  parseDeclarations,
  parseHex,
  resolveColor,
  semanticTokens,
} from "../../src/design/contrast.js";
import { checkPairs, DERIVED_STATES, MINIMUM, PAIRS, type Pair } from "../../src/design/pairs.js";

// ADR 0009 rule 8 and "Required tests": every semantic pair is computed from the real tokens.css and held
// to its class (text 4.5:1, UI component or focus indicator 3:1, decorative none), and a pair or a token
// that nobody classified fails. Each guard has a negative control: the real file with one deliberate
// change, which the check must reject. A check that cannot fail proves nothing.

const tokensCss = readFileSync(
  fileURLToPath(new URL("../../src/styles/tokens.css", import.meta.url)),
  "utf8",
);

/** The real tokens.css with one exact piece of text replaced; fails if the text is not there once. */
function mutated(from: string, to: string): string {
  expect(tokensCss.split(from).length - 1, `"${from}" must occur exactly once`).toBe(1);
  return tokensCss.replace(from, to);
}

describe("the arithmetic, against known answers", () => {
  it("black on white is 21:1 and a colour on itself is 1:1, in either order", () => {
    const black = parseHex("#000000");
    const white = parseHex("#ffffff");
    expect(contrastRatio(black, white)).toBeCloseTo(21, 10);
    expect(contrastRatio(white, black)).toBeCloseTo(21, 10);
    expect(contrastRatio(white, white)).toBe(1);
  });

  it("matches a published value: #767676 on white is 4.54:1", () => {
    expect(contrastRatio(parseHex("#767676"), parseHex("#ffffff"))).toBeCloseTo(4.54, 2);
  });

  it("composites an opacity over a surface", () => {
    const white = parseHex("#ffffff");
    const black = parseHex("#000000");
    expect(compositeOver(black, 0, white)).toEqual(white);
    expect(compositeOver(black, 1, white)).toEqual(black);
    expect(compositeOver(black, 0.5, white)).toEqual([128, 128, 128]); // 127.5 rounds up, like a screen
    expect(compositeOver(parseHex("#1d1d1f"), 0.06, white)).toEqual([241, 241, 242]);
  });

  it("rejects what is not a six-digit hex colour", () => {
    expect(() => parseHex("#fff")).toThrow("not a six-digit hex colour");
    expect(() => parseHex("red")).toThrow("not a six-digit hex colour");
  });

  it("follows var() chains, and rejects a loop, an unknown name and a double declaration", () => {
    const ok = parseDeclarations("--a: var(--b); --b: #102030;");
    expect(resolveColor("--a", ok)).toEqual([16, 32, 48]);
    expect(() => resolveColor("--a", parseDeclarations("--a: var(--b); --b: var(--a);"))).toThrow(
      "loops",
    );
    expect(() => resolveColor("--a", parseDeclarations("--a: var(--missing);"))).toThrow(
      "not declared",
    );
    expect(() => resolveColor("--a", parseDeclarations("--a: #000000; --a: #ffffff;"))).toThrow(
      "declared 2 times",
    );
  });
});

describe("the real tokens: exactly the seven semantic tokens", () => {
  it("are surface, text, muted, hairline, control-border, accent and danger", () => {
    expect(semanticTokens(parseDeclarations(tokensCss)).sort()).toEqual(
      ["accent", "control-border", "danger", "hairline", "muted", "surface", "text"].sort(),
    );
  });
});

describe("the real tokens: every classified pair meets its minimum", () => {
  const report = checkPairs(tokensCss);

  it("has no structural problem (nothing unclassified, unknown or unused)", () => {
    expect(report.problems).toEqual([]);
  });

  it("checks every pair of the table", () => {
    expect(report.results).toHaveLength(PAIRS.length);
  });

  it.each(report.results)(
    "$class $foreground on $background ($use): $ratio >= $minimum",
    (result) => {
      expect(result.ratio).toBeGreaterThanOrEqual(result.minimum);
    },
  );

  it("control-border is classified ui (3:1) and hairline decorative (ADR 0009, the hairline tension)", () => {
    const classOf = (foreground: string) =>
      new Set(PAIRS.filter((pair) => pair.foreground === foreground).map((pair) => pair.class));
    expect(classOf("control-border")).toEqual(new Set(["ui"]));
    expect(classOf("hairline")).toEqual(new Set(["decorative"]));
    expect(MINIMUM).toEqual({ text: 4.5, ui: 3, decorative: 0 });
  });
});

describe("negative controls: the check must be able to fail", () => {
  const failing = (css: string) =>
    checkPairs(css)
      .results.filter((result) => !result.passes)
      .map((result) => `${result.foreground} on ${result.background}`);

  it("the first muted grey of the plan (#6e6e73) fails on the hover and pressed tints", () => {
    // 4.49:1 on the hover tint, found by the script before this test existed.
    expect(failing(mutated("--gray-700: #636366;", "--gray-700: #6e6e73;"))).toEqual([
      "muted on hover-tint",
      "muted on pressed-tint",
    ]);
  });

  it("a control-border that is too pale fails the 3:1 UI minimum", () => {
    expect(failing(mutated("--gray-500: #8a8a8e;", "--gray-500: #b0b0b5;"))).toEqual([
      "control-border on surface",
      "control-border on hover-tint",
    ]);
  });

  it("an accent that is too light fails text, the focus ring and the filled button", () => {
    const names = failing(mutated("--indigo-700: #4338ca;", "--indigo-700: #8b8cf0;"));
    expect(names).toContain("accent on surface");
    expect(names).toContain("surface on accent");
  });

  it("a hairline can be as pale as it likes: decorative has no minimum", () => {
    expect(failing(mutated("--gray-100: #e5e5ea;", "--gray-100: #fdfdfd;"))).toEqual([]);
  });

  it("a new semantic token that no pair mentions is reported", () => {
    const css = mutated(
      "--color-danger: var(--red-600);",
      "--color-danger: var(--red-600);\n--color-extra: #123456;",
    );
    expect(checkPairs(css).problems).toEqual(["the token extra is in no classified pair"]);
  });

  it("a pair with no class, or an invented one, is reported as unclassified", () => {
    const unclassified = [
      ...PAIRS,
      { foreground: "text", background: "muted", use: "invented" } as unknown as Pair,
      {
        foreground: "text",
        background: "muted",
        class: "large",
        use: "invented",
      } as unknown as Pair,
    ];
    expect(checkPairs(tokensCss, unclassified).problems).toEqual([
      "unclassified pair: text on muted (invented)",
      "unclassified pair: text on muted (invented)",
    ]);
  });

  it("a derived state that no pair mentions is reported", () => {
    const derived = [...DERIVED_STATES, { name: "ghost-tint", token: "text", percent: 3 }];
    expect(checkPairs(tokensCss, PAIRS, derived).problems).toEqual([
      "the derived state ghost-tint is in no classified pair",
    ]);
  });

  it("a pair that names a colour nobody defined is reported", () => {
    const pairs = [
      ...PAIRS,
      { foreground: "text", background: "nope", class: "text", use: "typo" } as const,
    ];
    expect(checkPairs(tokensCss, pairs).problems).toEqual([
      "unknown colour in pair: text on nope (typo)",
    ]);
  });

  it("a token that does not resolve to a hex colour is reported", () => {
    const css = mutated("--color-accent: var(--indigo-700);", "--color-accent: red;");
    expect(checkPairs(css).problems.join("\n")).toContain('not a six-digit hex colour: "red"');
  });

  it("a removed token is reported through its pairs", () => {
    const css = mutated("--color-muted: var(--gray-700);", "");
    expect(checkPairs(css).problems.join("\n")).toContain(
      "unknown colour in pair: muted on surface",
    );
  });
});
