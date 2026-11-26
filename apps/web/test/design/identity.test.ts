import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { formatHex, parseDeclarations, resolveColor } from "../../src/design/contrast.js";
import {
  checkPairs,
  DERIVED_STATES,
  PAIRS,
  pairKey,
  type DerivedState,
} from "../../src/design/pairs.js";
import { compileCss, indexCss, readStyle, ruleOf } from "../support/tailwind.js";

// The visual identity, LIVE (orgs-and-invites stop 6a; the ADR 0009 amendment of 2026-11-25). Proposal B, approved by the owner on /design
// (brief note N333), is the app's identity: the accent is the indigo primitive, the blue it replaced is deleted, and the preview (its rule,
// its class and the switch on /design) is gone. Five claims, each with controls that must fail:
// 1. The accent has ONE value, the indigo, and no second accent value or preview is left anywhere.
// 2. Every pair, the identity's six included, meets its minimum; the identity's values are pinned.
// 3. Each of the identity's text and UI pairs can fail (mutations of the real tokens.css).
// 4. Every use of the accent reads var(--color-accent), so the one value paints all of them.
// 5. The wash, the one tinted background, is painted by the auth frame only (and shown on /design).

const srcDir = path.join(import.meta.dirname, "../../src");
const tokens = readStyle("tokens.css");

/** The pairs the identity added (stop 1), kept named so their mutations below stay pointed at them. */
const IDENTITY_PAIRS = [
  "text/wash/text",
  "muted/wash/text",
  "accent/wash/text",
  "accent/wash/ui",
  "hairline/wash/decorative",
  "selected-tint/surface/decorative",
];

/** The real tokens.css with one exact piece of text replaced; fails if the text is not there once. */
function mutated(from: string, to: string): string {
  expect(tokens.split(from).length - 1, `"${from}" must occur exactly once`).toBe(1);
  return tokens.replace(from, to);
}

/** The pairs that fail, as "fg on bg (class)". */
function failing(css: string, derived: readonly DerivedState[] = DERIVED_STATES) {
  return checkPairs(css, PAIRS, derived)
    .results.filter((result) => !result.passes)
    .map((result) => `${result.foreground} on ${result.background} (${result.class})`);
}

/** Every source file under src, as a path relative to src with forward slashes. */
const sources = readdirSync(srcDir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.(ts|tsx|css)$/.test(entry.name))
  .map((entry) => path.join(entry.parentPath, entry.name));
const relative = (file: string) => path.relative(srcDir, file).split(path.sep).join("/");

describe("1. the accent has one value, the indigo", () => {
  it("the accent token points at the indigo primitive, #4338ca", () => {
    const declarations = parseDeclarations(tokens);
    expect(declarations.get("--color-accent")).toEqual(["var(--indigo-700)"]);
    expect(formatHex(resolveColor("--color-accent", declarations))).toBe("#4338ca");
  });

  it("the blue it replaced is deleted: no primitive, no token and no value of it is left in tokens.css", () => {
    expect(tokens).not.toMatch(/--blue-/);
    expect(tokens.toLowerCase()).not.toContain("#0066cc");
  });

  it("the indigo primitive is declared once and named by exactly one token, the accent", () => {
    const declared = [...parseDeclarations(tokens)].filter(([name]) => name === "--indigo-700");
    expect(declared).toEqual([["--indigo-700", ["#4338ca"]]]);
    const naming = [...parseDeclarations(tokens)]
      .filter(([, values]) => values.some((value) => value.includes("--indigo-700")))
      .map(([name]) => name);
    expect(naming).toEqual(["--color-accent"]);
  });

  it("control: an accent pointed back at a raw value, or a second token naming the indigo, is caught", () => {
    const raw = mutated("--color-accent: var(--indigo-700);", "--color-accent: #0066cc;");
    expect(parseDeclarations(raw).get("--color-accent")).not.toEqual(["var(--indigo-700)"]);
    const second = mutated("--color-danger: var(--red-600);", "--color-danger: var(--indigo-700);");
    const naming = [...parseDeclarations(second)]
      .filter(([, values]) => values.some((value) => value.includes("--indigo-700")))
      .map(([name]) => name);
    expect(naming).toEqual(["--color-accent", "--color-danger"]);
  });

  it("no preview is left: the preview stylesheet and the identity module are deleted, and no source names the preview class", () => {
    expect(existsSync(path.join(srcDir, "design-page/identity-preview.css"))).toBe(false);
    expect(existsSync(path.join(srcDir, "design/identity.ts"))).toBe(false);
    expect(sources.length).toBeGreaterThan(40);
    const naming = sources
      .filter((file) => /identity-b|identity-preview|IDENTITY_B/.test(readFileSync(file, "utf8")))
      .map(relative);
    expect(naming).toEqual([]);
  });
});

describe("2. every pair meets its minimum", () => {
  const report = checkPairs(tokens);

  it("has no structural problem, and measures every pair", () => {
    expect(report.problems).toEqual([]);
    expect(report.results).toHaveLength(PAIRS.length);
  });

  it.each(report.results)("$class $foreground on $background ($use)", (result) => {
    expect(result.ratio).toBeGreaterThanOrEqual(result.minimum);
  });

  it("the identity's six pairs are in the table, with their classes, and the wash is the accent at 4%", () => {
    const keys = PAIRS.map(pairKey);
    for (const key of IDENTITY_PAIRS) expect(keys, key).toContain(key);
    const wash = DERIVED_STATES.find((state) => state.name === "wash")!;
    expect([wash.name, wash.token, wash.percent]).toEqual(["wash", "accent", 4]);
  });

  it("the measured values, pinned to two decimals (the values of proposal B in N328; a change of the hue changes these on purpose)", () => {
    const at = (key: string) => {
      const found = report.results.find((result) => pairKey(result) === key)!;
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

describe("3. mutation proofs: each of the identity's text or UI pairs can fail", () => {
  it("text on wash: a text grey of #8a8a8e fails it (3.22:1)", () => {
    const css = mutated("--gray-900: #1d1d1f;", "--gray-900: #8a8a8e;");
    expect(failing(css)).toContain("text on wash (text)");
  });

  it("muted on wash: a muted grey of #76767b fails it", () => {
    const css = mutated("--gray-700: #636366;", "--gray-700: #76767b;");
    expect(failing(css)).toContain("muted on wash (text)");
  });

  it("muted on wash bounds the wash: at 20% instead of 4%, muted text on it fails, and nothing else", () => {
    const darker = DERIVED_STATES.map((state) =>
      state.name === "wash" ? { ...state, percent: 20 } : state,
    );
    expect(failing(tokens, darker)).toEqual(["muted on wash (text)"]);
  });

  it("accent on wash, text: an indigo of #6366f1 fails it, and the UI pair still passes", () => {
    const css = mutated("--indigo-700: #4338ca;", "--indigo-700: #6366f1;");
    expect(failing(css)).toContain("accent on wash (text)");
    expect(failing(css)).not.toContain("accent on wash (ui)");
  });

  it("accent on wash, UI (the focus ring): an indigo of #a5b4fc fails it, and the focus ring on the surface too", () => {
    const css = mutated("--indigo-700: #4338ca;", "--indigo-700: #a5b4fc;");
    expect(failing(css)).toContain("accent on wash (ui)");
    expect(failing(css)).toContain("accent on surface (ui)");
  });

  it("the two decorative pairs have no minimum: even a hairline and a tint equal to their background pass", () => {
    const css = mutated("--gray-100: #e5e5ea;", "--gray-100: #ffffff;");
    const decorative = checkPairs(css).results.filter((r) =>
      ["hairline/wash/decorative", "selected-tint/surface/decorative"].includes(pairKey(r)),
    );
    expect(decorative).toHaveLength(2);
    expect(decorative.every((r) => r.passes && r.minimum === 0)).toBe(true);
  });
});

describe("4. every use of the accent reads the one value", () => {
  const ACCENT_CLASSES = [
    "bg-accent",
    "text-accent",
    "outline-accent",
    "fill-accent",
    "bg-accent/10",
    "bg-accent/90",
    "bg-accent/4",
  ];

  it("each accent utility the app uses reads var(--color-accent), never a fixed value", async () => {
    const output = await compileCss(indexCss, ACCENT_CLASSES);
    for (const name of ACCENT_CLASSES) {
      const rule = ruleOf(output, name);
      expect(rule, name).not.toBeNull();
      expect(rule, name).toContain("var(--color-accent)");
      expect(rule, name).not.toMatch(/#[0-9a-f]{6}/i);
    }
    expect(indexCss).toMatch(/outline:\s*2px solid var\(--color-accent\)/);
  });

  it("control: with the tokens inlined into the utilities, the rules hold a fixed value", async () => {
    const inlined = tokens.replace("@theme static {", "@theme inline static {");
    expect(inlined).not.toBe(tokens);
    const css = `@layer theme, base, components, utilities;\n@import "tailwindcss/utilities.css" layer(utilities);\n${inlined}`;
    const output = await compileCss(css, ["bg-accent", "text-accent"]);
    expect(ruleOf(output, "bg-accent")).not.toContain("var(--color-accent)");
    expect(ruleOf(output, "text-accent")).not.toContain("var(--color-accent)");
  });
});

describe("5. the wash is behind the auth pages only", () => {
  const WASH = "bg-accent/4";

  it("the auth frame (screens/page.tsx) and the dev-only /design page (its sample and its swatch) are the only sources that paint it", () => {
    const painting = sources
      .filter((file) => readFileSync(file, "utf8").includes(WASH))
      .map(relative)
      .sort();
    expect(painting).toEqual([
      "design-page/DesignPage.tsx",
      "design-page/Identity.tsx",
      "screens/page.tsx",
    ]);
  });

  it("in screens/page.tsx it is in AuthPage, not in Page", () => {
    const page = readFileSync(path.join(srcDir, "screens/page.tsx"), "utf8");
    const authPage = page.slice(page.indexOf("export function AuthPage"));
    const plainPage = page.slice(
      page.indexOf("export function Page"),
      page.indexOf("/**", page.indexOf("export function Page")),
    );
    expect(authPage).toContain(WASH);
    expect(plainPage).not.toContain(WASH);
    expect(plainPage).toContain("<main");
  });
});
