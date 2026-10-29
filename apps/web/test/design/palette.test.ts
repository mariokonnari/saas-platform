import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import { describe, expect, it } from "vitest";

// Assumption 28 and ADR 0009 rule 1: Tailwind's default palette and scales do not exist, so only the
// seven semantic tokens and our own scales can be named in a class. The real stylesheet entry is
// compiled by Tailwind's own compiler and asked for classes: a class either produces a rule or it does
// not. The controls compile the same tokens with the default theme brought back, and must produce the
// forbidden classes, so the test is shown able to fail.

const require = createRequire(import.meta.url);
const stylesDir = fileURLToPath(new URL("../../src/styles/", import.meta.url));
const read = (file: string) => readFileSync(path.join(stylesDir, file), "utf8");
const indexCss = read("index.css");

/** Compiles a stylesheet whose relative imports resolve in src/styles and `tailwindcss/...` in node_modules. */
async function generated(css: string, classes: string[]): Promise<Set<string>> {
  const compiler = await compile(css, {
    base: stylesDir,
    loadStylesheet: async (id, base) => {
      const file = id.startsWith("tailwindcss")
        ? require.resolve(id.endsWith(".css") ? id : `${id}/index.css`)
        : path.resolve(base, id);
      return { path: file, base: path.dirname(file), content: readFileSync(file, "utf8") };
    },
  });
  const output = compiler.build(classes);
  // Tailwind writes `hover:bg-text/6` as `.hover\:bg-text\/6`; the regex has to match those backslashes.
  const inCss = (name: string) => name.replace(/[^\w-]/g, (character) => `\\${character}`);
  const inRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new Set(
    classes.filter((name) => new RegExp(`\\.${inRegex(inCss(name))}(?![\\w-])`).test(output)),
  );
}

/** The imports of a stylesheet that would bring Tailwind's default theme back. */
function themeImports(source: string): string[] {
  const css = source.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...css.matchAll(/@import\s+["']([^"']+)["']/g)]
    .map((match) => match[1]!)
    .filter((id) => id === "tailwindcss" || /^tailwindcss\/(?:theme|index)(?:\.css)?$/.test(id));
}

const ALLOWED = [
  "bg-surface",
  "text-text",
  "text-muted",
  "border-hairline",
  "border-control-border",
  "text-accent",
  "bg-accent",
  "text-danger",
  "outline-accent",
  "bg-text/6",
  "p-2",
  "p-3",
  "gap-4",
  "px-16",
  "rounded-control",
  "rounded-card",
  "text-caption",
  "text-small",
  "text-body",
  "text-heading",
  "text-heading-sm",
  "text-display",
  "font-medium",
  "font-normal",
  "duration-fast",
  "duration-slow",
  "shadow-float",
  "max-w-page",
];

const FORBIDDEN = [
  // The default palette: names, shades, white, black.
  "bg-red-500",
  "text-slate-700",
  "border-gray-200",
  "bg-blue-600",
  "text-white",
  "bg-black",
  // The default scales: spacing off the closed list, radii, sizes, weights, shadows.
  "p-5",
  "p-7",
  "gap-10",
  "rounded-lg",
  "rounded-md",
  "text-sm",
  "text-xl",
  "font-semibold",
  "font-bold",
  "shadow-lg",
];

describe("the real stylesheet entry", () => {
  it("imports only the reset and the utilities of Tailwind, never its default theme", () => {
    expect(themeImports(indexCss)).toEqual([]);
    expect(indexCss).toContain('@import "tailwindcss/preflight.css" layer(base);');
    expect(indexCss).toContain('@import "tailwindcss/utilities.css" layer(utilities);');
  });

  it("negative control: an entry that imports the whole of Tailwind is flagged", () => {
    expect(themeImports(`${indexCss}\n@import "tailwindcss";`)).toEqual(["tailwindcss"]);
    expect(themeImports(`${indexCss}\n@import 'tailwindcss/theme.css' layer(theme);`)).toEqual([
      "tailwindcss/theme.css",
    ]);
  });

  it("makes a rule for every token and scale class we use", async () => {
    expect([...(await generated(indexCss, ALLOWED))].sort()).toEqual([...ALLOWED].sort());
  });

  it("makes NO rule for the default palette or the default scales", async () => {
    expect([...(await generated(indexCss, FORBIDDEN))]).toEqual([]);
  });
});

describe("negative controls: the same tokens with the default theme brought back", () => {
  const tokens = '@import "./tokens.css" layer(theme);\n@import "./utilities.css";';
  const withTheme = `@import "tailwindcss/theme.css" layer(theme);\n@import "tailwindcss/utilities.css" layer(utilities);\n${tokens}`;

  it("the default scales come back, so the test can see them (spacing, radii, sizes, weights)", async () => {
    const found = await generated(withTheme, FORBIDDEN);
    for (const name of ["p-5", "p-7", "rounded-lg", "text-sm", "font-semibold", "shadow-lg"]) {
      expect(found.has(name), name).toBe(true);
    }
  });

  it("`--color-*: initial` is a second guard: the palette stays gone even with the theme imported", async () => {
    const found = await generated(withTheme, FORBIDDEN);
    for (const name of [
      "bg-red-500",
      "text-slate-700",
      "border-gray-200",
      "text-white",
      "bg-black",
    ]) {
      expect(found.has(name), name).toBe(false);
    }
  });

  it("without that line, the palette comes back with the theme: the control that proves the line matters", async () => {
    const tokensWithoutReset = read("tokens.css").replace("--color-*: initial;", "");
    expect(tokensWithoutReset).not.toBe(read("tokens.css"));
    const css = `@import "tailwindcss/theme.css" layer(theme);\n@import "tailwindcss/utilities.css" layer(utilities);\n${tokensWithoutReset}`;
    const found = await generated(css, FORBIDDEN);
    for (const name of [
      "bg-red-500",
      "text-slate-700",
      "border-gray-200",
      "bg-blue-600",
      "text-white",
      "bg-black",
    ]) {
      expect(found.has(name), name).toBe(true);
    }
  });
});

describe("known limits of Tailwind itself (the lint rules are the guard, see tools/test/lint-design.test.ts)", () => {
  it("arbitrary values and arbitrary opacity DO generate rules: Tailwind cannot switch them off", async () => {
    const found = await generated(indexCss, [
      "p-[13px]",
      "bg-[#ff0000]",
      "bg-text/50",
      "data-[selected]:bg-accent",
    ]);
    expect([...found].sort()).toEqual([
      "bg-[#ff0000]",
      "bg-text/50",
      "data-[selected]:bg-accent",
      "p-[13px]",
    ]);
  });

  it("the bracket-free state variant works, so no state needs brackets", async () => {
    expect(
      [...(await generated(indexCss, ["data-selected:bg-accent", "hover:bg-text/6"]))].sort(),
    ).toEqual(["data-selected:bg-accent", "hover:bg-text/6"]);
  });
});
