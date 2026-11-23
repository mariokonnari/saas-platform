import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { formatHex, parseDeclarations, resolveColor } from "../../src/design/contrast.js";
import {
  IDENTITY_B_CHANGES,
  IDENTITY_B_CLASS,
  IDENTITY_B_NEW_PAIRS,
  pairKey,
  readIdentityPreview,
} from "../../src/design/identity.js";
import { checkPairs, DERIVED_STATES, PAIRS, type DerivedState } from "../../src/design/pairs.js";
import { compileCss, indexCss, readStyle, ruleOf } from "../support/tailwind.js";

// The visual identity, proposal B (orgs-and-invites stop 1; ADR 0009 amendment of 2026-11-20; the owner's decision D1,
// brief note N323). Four claims, each with controls that must fail:
// 1. The preview is one scoped rule that changes the accent and nothing else, and it is measured exactly as written.
// 2. Every pair, the six new ones included, meets its minimum in proposal B AND in today's identity.
// 3. The scoped rule reaches every use of the accent: each accent utility reads var(--color-accent).
// 4. No screen of the app uses it: no token points at the indigo primitive, and only the /design entry imports the rule.

const srcDir = path.join(import.meta.dirname, "../../src");
const tokens = readStyle("tokens.css");
const previewCss = readFileSync(path.join(srcDir, "design-page/identity-preview.css"), "utf8");
const preview = readIdentityPreview(previewCss);

/** The real tokens.css with one exact piece of text replaced; fails if the text is not there once. */
function mutated(from: string, to: string): string {
  expect(tokens.split(from).length - 1, `"${from}" must occur exactly once`).toBe(1);
  return tokens.replace(from, to);
}

/** The pairs that fail, as "fg on bg (class)", for a stylesheet in today's identity or in proposal B. */
function failing(
  css: string,
  identity: "today" | "b",
  derived: readonly DerivedState[] = DERIVED_STATES,
) {
  return checkPairs(css, PAIRS, derived, identity === "b" ? preview.body : "")
    .results.filter((result) => !result.passes)
    .map((result) => `${result.foreground} on ${result.background} (${result.class})`);
}

describe("1. the preview rule", () => {
  it("is exactly one rule for .identity-b that sets the accent to the indigo primitive, and nothing else", () => {
    expect(preview.problems).toEqual([]);
    expect(IDENTITY_B_CLASS).toBe("identity-b");
    expect(IDENTITY_B_CHANGES).toEqual(["--color-accent"]);
    expect([...parseDeclarations(preview.body)]).toEqual([
      ["--color-accent", ["var(--indigo-700)"]],
    ]);
  });

  it("proposal B's accent is #4338ca, today's is still #0066cc", () => {
    const today = parseDeclarations(tokens);
    const b = parseDeclarations(tokens);
    for (const [name, values] of parseDeclarations(preview.body)) b.set(name, values);
    expect(formatHex(resolveColor("--color-accent", today))).toBe("#0066cc");
    expect(formatHex(resolveColor("--color-accent", b))).toBe("#4338ca");
  });

  it("control: a second rule, another selector, or text outside the rule is refused", () => {
    const refused = ["the preview must be exactly one rule for .identity-b, and nothing else"];
    expect(
      readIdentityPreview(`${previewCss}\n.other { --color-accent: #000000; }`).problems,
    ).toEqual(refused);
    expect(readIdentityPreview(previewCss.replace(".identity-b", ".identity-c")).problems).toEqual(
      refused,
    );
    expect(readIdentityPreview(`:root { --x: 1px; }\n${previewCss}`).problems).toEqual(refused);
  });

  it("control: changing another token, adding a token, or not setting the accent is refused", () => {
    const withText = previewCss.replace(
      "--color-accent: var(--indigo-700);",
      "--color-accent: var(--indigo-700);\n  --color-text: var(--indigo-700);",
    );
    expect(readIdentityPreview(withText).problems).toEqual([
      "the preview changes --color-text: proposal B changes the accent only",
    ]);
    const withBrand = previewCss.replace(
      "--color-accent: var(--indigo-700);",
      "--color-accent: var(--indigo-700);\n  --color-brand: var(--indigo-700);",
    );
    expect(readIdentityPreview(withBrand).problems).toEqual([
      "the preview changes --color-brand: proposal B changes the accent only",
    ]);
    const without = previewCss.replace("--color-accent: var(--indigo-700);", "--gray-0: #ffffff;");
    expect(readIdentityPreview(without).problems).toEqual([
      "the preview changes --gray-0: proposal B changes the accent only",
      "the preview does not set --color-accent",
    ]);
    expect(readIdentityPreview(withText).body).toBe("");
  });

  it("control: checkPairs itself refuses an override that is not an existing semantic token", () => {
    expect(checkPairs(tokens, PAIRS, DERIVED_STATES, "--color-brand: #123456;").problems).toEqual([
      "the preview declares --color-brand, which is not a semantic token",
    ]);
    expect(checkPairs(tokens, PAIRS, DERIVED_STATES, "--gray-700: #999999;").problems).toEqual([
      "the preview declares --gray-700: only a semantic token may be replaced",
    ]);
  });
});

describe("2. every pair meets its minimum, in proposal B and today", () => {
  const today = checkPairs(tokens);
  const b = checkPairs(tokens, PAIRS, DERIVED_STATES, preview.body);

  it("has no structural problem in either identity", () => {
    expect(today.problems).toEqual([]);
    expect(b.problems).toEqual([]);
    expect(b.results).toHaveLength(PAIRS.length);
  });

  it.each(b.results)("proposal B: $class $foreground on $background ($use)", (result) => {
    expect(result.ratio).toBeGreaterThanOrEqual(result.minimum);
  });

  it("the six new pairs are in the table, with their classes, and the wash is the accent at 4%", () => {
    const keys = PAIRS.map(pairKey);
    for (const key of IDENTITY_B_NEW_PAIRS) expect(keys, key).toContain(key);
    expect(IDENTITY_B_NEW_PAIRS).toHaveLength(6);
    const wash = DERIVED_STATES.find((state) => state.name === "wash")!;
    expect([wash.name, wash.token, wash.percent]).toEqual(["wash", "accent", 4]);
  });

  it("the measured values of proposal B, pinned to two decimals (a change of the hue changes these on purpose)", () => {
    const at = (key: string) => {
      const found = b.results.find((result) => pairKey(result) === key)!;
      return Math.floor(found.ratio * 100) / 100;
    };
    expect({
      "accent on surface": at("accent/surface/text"),
      "surface on accent": at("surface/accent/text"),
      "surface on accent-hover": at("surface/accent-hover/text"),
      "accent on selected-tint": at("accent/selected-tint/text"),
      "text on wash": at("text/wash/text"),
      "muted on wash": at("muted/wash/text"),
      "accent on wash": at("accent/wash/text"),
    }).toEqual({
      "accent on surface": 7.9,
      "surface on accent": 7.9,
      "surface on accent-hover": 6.3,
      "accent on selected-tint": 6.71,
      "text on wash": 15.77,
      "muted on wash": 5.61,
      "accent on wash": 7.4,
    });
  });
});

describe("2. mutation proofs: each new text or UI pair can fail", () => {
  it("text on wash: a text grey of #8a8a8e fails it (3.22:1), in both identities", () => {
    const css = mutated("--gray-900: #1d1d1f;", "--gray-900: #8a8a8e;");
    expect(failing(css, "b")).toContain("text on wash (text)");
    expect(failing(css, "today")).toContain("text on wash (text)");
  });

  it("muted on wash: a muted grey of #76767b fails it, in both identities", () => {
    const css = mutated("--gray-700: #636366;", "--gray-700: #76767b;");
    expect(failing(css, "b")).toContain("muted on wash (text)");
    expect(failing(css, "today")).toContain("muted on wash (text)");
  });

  it("muted on wash bounds the wash: at 20% instead of 4%, muted text on it fails, in both identities (and today's accent too)", () => {
    const darker = DERIVED_STATES.map((state) =>
      state.name === "wash" ? { ...state, percent: 20 } : state,
    );
    expect(failing(tokens, "b", darker)).toEqual(["muted on wash (text)"]);
    // Today's blue has less headroom (5.57:1 on the surface against indigo's 7.90:1), so it fails on that wash as well.
    expect(failing(tokens, "today", darker)).toEqual([
      "muted on wash (text)",
      "accent on wash (text)",
    ]);
  });

  it("accent on wash, text: an indigo of #6366f1 fails it in proposal B, and today's blue is untouched", () => {
    const css = mutated("--indigo-700: #4338ca;", "--indigo-700: #6366f1;");
    expect(failing(css, "b")).toContain("accent on wash (text)");
    expect(failing(css, "b")).not.toContain("accent on wash (ui)");
    expect(failing(css, "today")).toEqual([]);
  });

  it("accent on wash, UI (the focus ring): an indigo of #a5b4fc fails it", () => {
    const css = mutated("--indigo-700: #4338ca;", "--indigo-700: #a5b4fc;");
    expect(failing(css, "b")).toContain("accent on wash (ui)");
    expect(failing(css, "b")).toContain("accent on surface (ui)");
  });

  it("accent on wash, today: the too-light blue of the design foundation's control fails it", () => {
    const css = mutated("--blue-600: #0066cc;", "--blue-600: #3b8fe8;");
    expect(failing(css, "today")).toContain("accent on wash (text)");
    expect(failing(css, "b")).toEqual([]);
  });

  it("the two decorative pairs have no minimum: even a hairline and a tint equal to their background pass", () => {
    const css = mutated("--gray-100: #e5e5ea;", "--gray-100: #ffffff;");
    const all = checkPairs(css, PAIRS, DERIVED_STATES, preview.body).results;
    const decorative = all.filter((r) =>
      ["hairline/wash/decorative", "selected-tint/surface/decorative"].includes(pairKey(r)),
    );
    expect(decorative).toHaveLength(2);
    expect(decorative.every((r) => r.passes && r.minimum === 0)).toBe(true);
  });
});

describe("3. the scoped rule reaches every use of the accent", () => {
  const ACCENT_CLASSES = [
    "bg-accent",
    "text-accent",
    "outline-accent",
    "fill-accent",
    "bg-accent/10",
    "bg-accent/90",
    "bg-accent/4",
  ];

  it("each accent utility the app and the preview use reads var(--color-accent), never a fixed value", async () => {
    const output = await compileCss(indexCss, ACCENT_CLASSES);
    for (const name of ACCENT_CLASSES) {
      const rule = ruleOf(output, name);
      expect(rule, name).not.toBeNull();
      expect(rule, name).toContain("var(--color-accent)");
      expect(rule, name).not.toMatch(/#[0-9a-f]{6}/i);
    }
    expect(indexCss).toMatch(/outline:\s*2px solid var\(--color-accent\)/);
  });

  it("control: with the tokens inlined into the utilities, the rules hold a fixed value and the preview could not reach them", async () => {
    const inlined = tokens.replace("@theme static {", "@theme inline static {");
    expect(inlined).not.toBe(tokens);
    const css = `@layer theme, base, components, utilities;\n@import "tailwindcss/utilities.css" layer(utilities);\n${inlined}`;
    const output = await compileCss(css, ["bg-accent", "text-accent"]);
    expect(ruleOf(output, "bg-accent")).not.toContain("var(--color-accent)");
    expect(ruleOf(output, "text-accent")).not.toContain("var(--color-accent)");
  });
});

describe("4. no screen of the app uses proposal B", () => {
  /** Every source file under src, as a path relative to src with forward slashes. */
  const sources = readdirSync(srcDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(ts|tsx|css)$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name));
  const relative = (file: string) => path.relative(srcDir, file).split(path.sep).join("/");

  /** The token names in a stylesheet whose value refers to the indigo primitive. */
  const pointingAtIndigo = (css: string) =>
    [...parseDeclarations(css)]
      .filter(([, values]) => values.some((v) => v.includes("--indigo-700")))
      .map(([name]) => name);

  it("no declaration of tokens.css refers to the indigo primitive: today's accent is unchanged", () => {
    expect(pointingAtIndigo(tokens)).toEqual([]);
  });

  it("control: pointing the accent at it in tokens.css is caught", () => {
    expect(
      pointingAtIndigo(
        mutated("--color-accent: var(--blue-600);", "--color-accent: var(--indigo-700);"),
      ),
    ).toEqual(["--color-accent"]);
  });

  it("the preview stylesheet is imported by the /design entry and by nothing else", () => {
    // An import statement, in either form; a comment that names the file is not an import.
    const IMPORT =
      /(?:^|\n)\s*import\s+(?:[^;]*?\s+from\s+)?["'][^"']*identity-preview\.css(?:\?raw)?["']/;
    const importing = sources
      .filter((file) => IMPORT.test(readFileSync(file, "utf8")))
      .map(relative);
    expect(sources.length).toBeGreaterThan(20);
    expect(importing).toEqual(["design-page/main.tsx"]);
  });

  it("the preview class appears only in the /design page and the identity module", () => {
    const using = sources
      .filter((file) => readFileSync(file, "utf8").includes(IDENTITY_B_CLASS))
      .map(relative)
      .sort();
    expect(using).toEqual(["design-page/identity-preview.css", "design/identity.ts"]);
  });
});
