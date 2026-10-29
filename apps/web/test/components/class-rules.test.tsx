// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Components } from "../../src/design-page/Components.js";
import { renderedPairProblems } from "../support/rendered-pairs.js";
import { setup } from "../support/dom.js";
import { compileCss, indexCss } from "../support/tailwind.js";

// The class rules of the own components (step d3c), read from the RENDERED page, not from the source: every
// colour combination is a classified pair, an interactive control has a control-border edge and never a
// hairline one, the focus ring is never removed, and each state class makes the CSS it names.

const render = () => setup(<Components />).container;

/** Every class on every element of `root`, apart from the icon library's own marker classes. */
function classesOf(root: Element): string[] {
  const all = [...root.querySelectorAll("[class]")].flatMap((element) =>
    element.getAttribute("class")!.split(/\s+/),
  );
  return [
    ...new Set(all.filter((name) => name !== "" && !/^(lucide(-|$)|react-aria-)/.test(name))),
  ].sort();
}

const INTERACTIVE = "button, input, select, textarea, a[href], [tabindex]";

describe("every colour combination on the components page is classified", () => {
  it("text, in every state, and borders, against what is outside them", () => {
    expect(renderedPairProblems(render())).toEqual([]);
  });

  it("the check looks at something: it reads text on many elements and the borders of many", () => {
    const container = render();
    expect(container.querySelectorAll("button").length).toBeGreaterThan(20);
    expect(container.querySelectorAll("[class*='border-']").length).toBeGreaterThan(30);
  });
});

describe("negative controls: the check reports what it must", () => {
  const problems = (html: string) => {
    const root = document.createElement("div");
    root.innerHTML = html;
    document.body.append(root);
    const found = renderedPairProblems(root);
    root.remove();
    return found;
  };

  it("muted text on an accent fill", () => {
    expect(problems('<button class="bg-accent text-muted">x</button>')).toEqual([
      '<button class="bg-accent text-muted"> in state "default": muted text on accent is not a classified text pair',
    ]);
  });

  it("a text colour that is only unclassified in a state (hovered)", () => {
    expect(
      problems('<button class="bg-surface text-text hovered:bg-accent/90">x</button>').join("\n"),
    ).toContain('in state "hovered": text text on accent-hover is not a classified text pair');
  });

  it("text inside a parent inherits the parent's background", () => {
    expect(problems('<div class="bg-accent"><span class="text-muted">x</span></div>')).toHaveLength(
      1,
    );
    expect(problems('<div class="bg-accent"><span class="text-surface">x</span></div>')).toEqual(
      [],
    );
  });

  it("a hairline edge on a button is refused, and on a card it is allowed", () => {
    expect(
      problems('<button class="border border-hairline text-text">x</button>').join("\n"),
    ).toContain("an interactive control needs a UI-component edge");
    expect(problems('<div class="border border-hairline"><p>x</p></div>')).toEqual([]);
  });

  it("a border colour that is no classified pair, and an unclassified opacity", () => {
    expect(problems('<div class="border border-text"><p>x</p></div>')).toEqual([
      '<div class="border border-text">: a text border on surface is not a classified ui or decorative pair',
    ]);
    expect(problems('<p class="bg-text/50 text-text">x</p>').join(" ")).toContain("text/50");
  });

  it("a tabindex of -1 is a focus container, not a control: a hairline edge on it is allowed, on tabindex 0 it is not", () => {
    expect(problems('<div tabindex="-1" class="border border-hairline"><p>x</p></div>')).toEqual(
      [],
    );
    expect(
      problems('<div tabindex="0" class="border border-hairline"><p>x</p></div>').join(" "),
    ).toContain("an interactive control needs a UI-component edge");
  });

  it("an input is text on its background too", () => {
    expect(problems('<input class="bg-accent text-muted" />')).toHaveLength(1);
  });

  it("clean markup is clean", () => {
    expect(
      problems(
        '<button class="border border-control-border bg-surface text-text hovered:bg-text/6 pressed:bg-text/10">x</button>',
      ),
    ).toEqual([]);
  });
});

describe("the edge of a control", () => {
  it("every interactive element has a control-border, danger or transparent edge, never a hairline one", () => {
    const container = render();
    const controls = [...container.querySelectorAll(INTERACTIVE)];
    expect(controls.length).toBeGreaterThan(25);
    for (const control of controls) {
      const classes = (control.getAttribute("class") ?? "").split(/\s+/);
      expect(classes, control.outerHTML.slice(0, 80)).not.toContain("border-hairline");
      const edge = classes.filter((name) =>
        /^border-(control-border|danger|transparent|hairline|accent|text|muted|surface)$/.test(
          name,
        ),
      );
      expect(edge.length, control.outerHTML.slice(0, 80)).toBeLessThanOrEqual(1);
      for (const name of edge) {
        expect(["border-control-border", "border-danger", "border-transparent"]).toContain(name);
      }
    }
  });

  it("the secondary button and the input use control-border by name", () => {
    const container = render();
    const secondary = [...container.querySelectorAll("button")].filter((b) =>
      b.className.includes("border-control-border"),
    );
    const inputs = [...container.querySelectorAll("input")].filter((i) =>
      i.className.includes("border-control-border"),
    );
    expect(secondary.length).toBeGreaterThan(5);
    expect(inputs.length).toBeGreaterThan(2);
  });
});

describe("the focus ring is never removed", () => {
  it("no class on the page is outline-none, outline-0 or outline-hidden", () => {
    expect(
      classesOf(render()).filter((name) => /(^|:)outline-(none|0|hidden)$/.test(name)),
    ).toEqual([]);
  });

  it("control: the pattern does find those classes", () => {
    const names = [
      "outline-none",
      "focus-visible:outline-none",
      "outline-0",
      "outline-hidden",
      "outline-2",
    ];
    expect(names.filter((name) => /(^|:)outline-(none|0|hidden)$/.test(name))).toEqual(
      names.slice(0, 4),
    );
  });

  it("one global rule draws the ring, for the real state and for the attribute", () => {
    expect(indexCss).toMatch(
      /:focus-visible,\s*\[data-focus-visible\]\s*\{[^}]*outline:\s*2px solid var\(--color-accent\)/,
    );
  });
});

/** The selector text of every rule that the class `name` makes in `output`. */
function selectorsOf(output: string, name: string): string[] {
  const escaped = name.replace(/[^\w-]/g, (c) => `\\${c}`);
  const found: string[] = [];
  const pattern = new RegExp(
    `\\.${escaped.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^{,]*)\\{`,
    "g",
  );
  for (const match of output.matchAll(pattern)) found.push(match[1]!.trim());
  return found;
}

describe("each state class makes the CSS it names", () => {
  // The exact set of classes the components use for each state. A new state class has to be added here, so it
  // is checked too, and a removed one fails.
  const withState = (prefix: RegExp) => classesOf(render()).filter((name) => prefix.test(name));

  it("hovered: matches :hover (only where a pointer can hover) and [data-hovered]", async () => {
    const names = withState(/hovered:/);
    expect(names).toEqual([
      "actionable:hovered:bg-accent/90",
      "actionable:hovered:bg-danger/90",
      "actionable:hovered:bg-text/6",
    ]);
    const output = await compileCss(indexCss, names);
    for (const name of names) {
      const selectors = selectorsOf(output, name);
      expect(
        selectors.some((s) => s.endsWith(":hover")),
        name,
      ).toBe(true);
      expect(
        selectors.some((s) => s.endsWith("[data-hovered]")),
        name,
      ).toBe(true);
    }
    expect(output).toMatch(/@media \(hover: hover\) \{\s*\.[^{]*:hover/);
  });

  it("pressed: matches :active and [data-pressed]", async () => {
    const names = withState(/pressed:/);
    expect(names).toEqual([
      "actionable:pressed:bg-accent/90",
      "actionable:pressed:bg-danger/90",
      "actionable:pressed:bg-text/10",
      "actionable:pressed:translate-y-px",
    ]);
    const output = await compileCss(indexCss, names);
    for (const name of names) {
      const selectors = selectorsOf(output, name);
      expect(
        selectors.some((s) => s.endsWith(":active")),
        name,
      ).toBe(true);
      expect(
        selectors.some((s) => s.endsWith("[data-pressed]")),
        name,
      ).toBe(true);
    }
  });

  it("actionable: hover and press apply only to an enabled button that is not busy", async () => {
    const names = withState(/^actionable:/);
    expect(names).toHaveLength(7);
    const output = await compileCss(indexCss, names);
    for (const name of names) {
      const selectors = selectorsOf(output, name);
      expect(selectors.length, name).toBeGreaterThan(0);
      for (const selector of selectors) {
        expect(selector, name).toContain(':enabled:not([aria-busy="true"])');
      }
    }
  });

  it("disabled: and aria-busy: make rules for :disabled and the busy attribute", async () => {
    const names = withState(/^(disabled|aria-busy):/);
    expect(names).toEqual([
      "aria-busy:cursor-progress",
      "disabled:bg-text/6",
      "disabled:cursor-not-allowed",
      "disabled:text-muted",
    ]);
    const output = await compileCss(indexCss, names);
    for (const name of names) {
      const selectors = selectorsOf(output, name).join(" ");
      expect(selectors, name).toMatch(name.startsWith("disabled:") ? /:disabled/ : /aria-busy/);
    }
  });

  it("control: a misspelt state makes no rule, so the checks above could fail", async () => {
    const output = await compileCss(indexCss, ["hoverd:bg-text/6", "actionabel:hovered:bg-text/6"]);
    expect(selectorsOf(output, "hoverd:bg-text/6")).toEqual([]);
    expect(selectorsOf(output, "actionabel:hovered:bg-text/6")).toEqual([]);
  });
});

describe("motion", () => {
  it("the spinner takes its time from a token that reduced motion sets to 0ms", () => {
    const utilities = readFileSync(
      path.join(import.meta.dirname, "../../src/styles/utilities.css"),
      "utf8",
    );
    const tokens = readFileSync(
      path.join(import.meta.dirname, "../../src/styles/tokens.css"),
      "utf8",
    );
    expect(utilities).toContain("animation: spin var(--duration-spin) linear infinite;");
    expect(tokens).toMatch(/prefers-reduced-motion: reduce\) \{[^}]*--duration-spin: 0ms;/);
  });
});
