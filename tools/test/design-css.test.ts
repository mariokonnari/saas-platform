import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { cssColourViolations, htmlColourViolations } from "../src/design/css-colours.js";

// ADR 0009 rule 11 and assumption 29: no hard-coded colour in a stylesheet or in the HTML of apps/web.
// Core ESLint does not parse CSS, so this is the other half of the colour ban (the string half is in
// tools/test/lint-design.test.ts). The one file that may hold raw colours is the tokens file. Every guard
// has a negative control: a fixture that must be flagged, and the real file with a violation injected.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const webDir = path.join(repoRoot, "apps", "web");
const TOKENS_FILE = "apps/web/src/styles/tokens.css";

function filesUnder(dir: string, extension: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
    .map((entry) =>
      path.relative(repoRoot, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
    )
    .sort();
}

const read = (file: string) => readFileSync(path.join(repoRoot, file), "utf8");
const kinds = (violations: { kind: string }[]) => violations.map((violation) => violation.kind);

describe("the real stylesheets and HTML of apps/web", () => {
  const stylesheets = filesUnder(path.join(webDir, "src"), ".css");
  const htmlFiles = readdirSync(webDir)
    .filter((name) => name.endsWith(".html"))
    .map((name) => `apps/web/${name}`);

  it("finds the stylesheets it is meant to scan, and the tokens file among them", () => {
    expect(stylesheets).toContain(TOKENS_FILE);
    expect(stylesheets).toContain("apps/web/src/styles/index.css");
    expect(stylesheets).toContain("apps/web/src/styles/utilities.css");
    expect(htmlFiles).toContain("apps/web/index.html");
  });

  it.each(stylesheets.filter((file) => file !== TOKENS_FILE))(
    "%s holds no colour literal",
    (file) => {
      expect(cssColourViolations(read(file))).toEqual([]);
    },
  );

  it.each(htmlFiles)("%s holds no colour literal", (file) => {
    expect(htmlColourViolations(read(file))).toEqual([]);
  });

  it("control: the tokens file DOES hold colours, so the exemption by path is what lets it through", () => {
    const found = cssColourViolations(read(TOKENS_FILE));
    // Seven: the primitives of the design foundation with the indigo of the identity in place of the blue (orgs-and-invites stop 6a).
    expect(found.filter((violation) => violation.kind === "hex").length).toBe(7);
    expect(found.some((violation) => violation.kind === "function")).toBe(true);
  });

  it("negative control: the real index.css with one injected colour is flagged, on the right line", () => {
    const source = read("apps/web/src/styles/index.css");
    const injected = source.replace("html {", "html {\n    border-color: #ff0000;");
    expect(injected).not.toBe(source);
    const found = cssColourViolations(injected);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ kind: "hex", found: "#ff0000" });
    expect(injected.split("\n")[found[0]!.line - 1]).toContain("#ff0000");
  });

  it("negative control: the real index.html with an inline colour is flagged", () => {
    const html = read("apps/web/index.html").replace(
      "<body>",
      '<body style="background: rgb(0 0 0)">',
    );
    expect(kinds(htmlColourViolations(html))).toEqual(["function"]);
  });
});

describe("what the scanner must flag", () => {
  it.each([
    ["hex-3", "a { color: #fff; }", "hex"],
    ["hex-4", "a { color: #fffa; }", "hex"],
    ["hex-6", "a { color: #1d1d1f; }", "hex"],
    ["hex-8", "a { color: #1d1d1f80; }", "hex"],
    ["hex-uppercase", "a { color: #FFAA00; }", "hex"],
    ["hex-in-shorthand", "a { border: 1px solid #ccc; }", "hex"],
    ["hex-in-custom-property", ":root { --x: #123456; }", "hex"],
    ["hex-in-gradient", "a { background: linear-gradient(#fff, #000); }", "hex"],
    ["hex-without-semicolon", "a { color: #fff }", "hex"],
    ["rgb", "a { color: rgb(0 0 0); }", "function"],
    ["rgba", "a { color: rgba(0, 0, 0, 0.5); }", "function"],
    ["hsl", "a { color: hsl(210 100% 40%); }", "function"],
    ["oklch", "a { color: oklch(0.6 0.2 250); }", "function"],
    ["color-function", "a { color: color(display-p3 1 0 0); }", "function"],
    ["function-uppercase", "a { color: RGB(0 0 0); }", "function"],
    ["function-in-shadow", "a { box-shadow: 0 1px 2px rgb(0 0 0 / 10%); }", "function"],
    ["named", "a { color: red; }", "named"],
    ["named-uppercase", "a { color: RebeccaPurple; }", "named"],
    ["named-in-border", "a { border: 1px solid navy; }", "named"],
    ["named-background", "a { background-color: ivory; }", "named"],
    ["named-in-custom-property", ":root { --accent: tomato; }", "named"],
    ["named-fill", "svg { fill: black; }", "named"],
    ["named-in-gradient", "a { background: linear-gradient(white, black); }", "named"],
    ["inside-media", "@media (min-width: 640px) { a { color: #fff; } }", "hex"],
    ["inside-layer", "@layer base { a { color: #fff; } }", "hex"],
    ["after-a-comment", "/* ok */ a { color: #fff; }", "hex"],
    ["important", "a { color: #fff !important; }", "hex"],
  ])("%s", (_name, css, kind) => {
    expect(kinds(cssColourViolations(css))).toContain(kind);
  });

  it("reports the line of the declaration", () => {
    const css = "a {\n  margin: 0;\n}\n\n/* a comment\n   over lines */\nb {\n  color: #fff;\n}\n";
    expect(cssColourViolations(css)).toEqual([{ line: 8, kind: "hex", found: "#fff" }]);
  });

  it.each([
    ["style-block", "<style>\n  a { color: #fff; }\n</style>", ["hex"]],
    ["style-attribute", '<div style="color: red">x</div>', ["named"]],
    ["style-attribute-single-quotes", "<div style='color: #fff'>x</div>", ["hex"]],
    ["style-attribute-function", '<p style="background: hsl(0 0% 0%)">x</p>', ["function"]],
  ])("html: %s", (_name, html, expected) => {
    expect(kinds(htmlColourViolations(html))).toEqual(expected);
  });
});

describe("what the scanner must allow", () => {
  it.each([
    ["variables", "a { color: var(--color-text); background: var(--color-surface); }"],
    ["a mix of variables", "a { color: color-mix(in oklab, var(--color-text) 6%, transparent); }"],
    [
      "transparent, currentcolor, inherit",
      "a { color: transparent; border-color: currentcolor; fill: inherit; }",
    ],
    ["a name in a string", 'a::after { content: "red"; }'],
    ["a name in a url", "a { background-image: url(red.png); }"],
    ["a name in a font list", 'a { font-family: "Tan Pearl", sans-serif; }'],
    ["an unquoted font name that is a colour name", "a { font-family: Tan; }"],
    [
      "a name inside a longer word",
      "a { color: var(--redness); border-color: var(--on-red-600); }",
    ],
    ["an id selector that looks like hex", "#add { margin: 0; }"],
    ["a hover selector", "a:hover { margin: 0; }"],
    ["a hex in a comment", "/* #ff0000 and rgb(0 0 0) */ a { margin: 0; }"],
    ["a custom property named for a colour", "a { color: var(--color-red); }"],
    ["numbers and lengths", "a { margin: 0 4px 8px; line-height: 24px; }"],
    ["a custom property holding a variable", ":root { --color-accent: var(--blue-600); }"],
    [
      "a media query",
      "@media (prefers-reduced-motion: reduce) { :root { --duration-fast: 0ms; } }",
    ],
  ])("%s", (_name, css) => {
    expect(cssColourViolations(css)).toEqual([]);
  });

  it("html: a plain file, and a meta tag, are allowed", () => {
    expect(
      htmlColourViolations('<!doctype html><meta charset="UTF-8" /><div id="root"></div>'),
    ).toEqual([]);
  });
});
