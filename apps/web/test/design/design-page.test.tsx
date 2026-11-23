// @vitest-environment jsdom
import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  contrastRatio,
  formatRatio,
  parseDeclarations,
  resolveColor,
} from "../../src/design/contrast.js";
import {
  IDENTITY_B_CLASS,
  IDENTITY_B_NEW_PAIRS,
  pairKey,
  readIdentityPreview,
} from "../../src/design/identity.js";
import { checkPairs, DERIVED_STATES, PAIRS } from "../../src/design/pairs.js";
import { AVATAR_PEOPLE } from "../../src/design-page/Identity.js";
import { initials } from "../../src/components/avatar.js";
import { APP_NAME } from "../../src/screens/page.js";
import { radii, spacingScale, typeScale } from "../../src/design/scales.js";
import {
  DesignPage,
  DESIGN_PAGE_MARKER,
  RADIUS_CLASS,
  SPACE_CLASS,
  SWATCH_CLASS,
  TYPE_CLASS,
} from "../../src/design-page/DesignPage.js";
import { axeViolations } from "../support/axe.js";
import { setup } from "../support/dom.js";
import { renderedPairProblems } from "../support/rendered-pairs.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import { compileCss, indexCss, readStyle, ruleOf } from "../support/tailwind.js";

// The /design page (decision note N99). It must show every token, step and radius of the real stylesheets,
// show the ratio the contrast test computes (and the word "Fail" when a pair fails), be accessible, and use
// no class that makes no CSS. Each check has a control that must fail.

const tokens = readStyle("tokens.css");
const utilities = readStyle("utilities.css");

const previewCss = readFileSync(
  path.join(import.meta.dirname, "../../src/design-page/identity-preview.css"),
  "utf8",
);
const previewBody = readIdentityPreview(previewCss).body;

const page = (css = tokens, preview = previewCss) =>
  setup(<DesignPage tokens={css} utilities={utilities} preview={preview} />);

/** The stylesheet's declarations as proposal B sets them (the page's default view). */
function proposalDeclarations(css = tokens) {
  const declarations = parseDeclarations(css);
  for (const [name, values] of parseDeclarations(previewBody)) declarations.set(name, values);
  return declarations;
}

/** The rows of the table with this caption, each as the text of its cells. */
function rowsOf(caption: RegExp): string[][] {
  const table = screen.getByRole("table", { name: caption });
  return within(table)
    .getAllByRole("row")
    .slice(1)
    .map((row) => [...row.querySelectorAll("th, td")].map((cell) => cell.textContent ?? ""));
}

describe("what the page shows", () => {
  it("has one main landmark with the marker, and one h1", () => {
    page();
    expect(screen.getByRole("main").getAttribute("data-design")).toBe(DESIGN_PAGE_MARKER);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(DESIGN_PAGE_MARKER).toBe("design-page-marker-7b3f0a");
  });

  it("lists every semantic token with its value, and the ratio on the surface, as proposal B sets them by default", () => {
    page();
    const declarations = proposalDeclarations();
    const rows = rowsOf(/seven semantic tokens/);
    expect(rows.map((row) => row[0])).toEqual([
      "surface",
      "text",
      "muted",
      "hairline",
      "control-border",
      "accent",
      "danger",
    ]);
    const surface = resolveColor("--color-surface", declarations);
    for (const [name, , value, ratio] of rows) {
      const colour = resolveColor(`--color-${name!}`, declarations);
      expect(value).toBe(`#${colour.map((c) => c.toString(16).padStart(2, "0")).join("")}`);
      expect(ratio).toBe(
        name === "surface" ? "the background" : formatRatio(contrastRatio(colour, surface)),
      );
    }
  });

  it("lists every derived state with its recipe", () => {
    page();
    const rows = rowsOf(/Derived states/);
    expect(rows.map((row) => [row[0], row[2]])).toEqual(
      DERIVED_STATES.map((state) => [state.name, `${state.token} at ${state.percent}%`]),
    );
  });

  it("shows every classified pair with the ratios checkPairs computes for today and for proposal B, and every one passes", () => {
    page();
    const { results } = checkPairs(tokens);
    const proposal = checkPairs(tokens, PAIRS, DERIVED_STATES, previewBody).results;
    const rows = rowsOf(/Every classified pair/);
    expect(rows).toHaveLength(results.length);
    results.forEach((pair, index) => {
      const [foreground, background, , cls, ratio, result, ratioB, resultB, minimum, added] =
        rows[index]!;
      const b = proposal[index]!;
      expect(pairKey(b)).toBe(pairKey(pair));
      expect([foreground, background, cls, ratio, result, ratioB, resultB]).toEqual([
        pair.foreground,
        pair.background,
        pair.class,
        formatRatio(pair.ratio),
        pair.passes ? "Pass" : "Fail",
        formatRatio(b.ratio),
        b.passes ? "Pass" : "Fail",
      ]);
      expect(minimum).toBe(pair.minimum === 0 ? "none" : `${pair.minimum}:1`);
      expect(added).toBe(IDENTITY_B_NEW_PAIRS.includes(pairKey(pair)) ? "New" : "");
    });
    expect(rows.map((row) => row[5])).not.toContain("Fail");
    expect(rows.map((row) => row[7])).not.toContain("Fail");
    expect(rows.filter((row) => row[9] === "New")).toHaveLength(6);
  });

  it("shows the type scale, the spacing steps and the radii of the stylesheets", () => {
    page();
    expect(rowsOf(/type scale/).map((row) => [row[0], row[1], row[2]])).toEqual(
      typeScale(tokens, utilities).map((s) => [
        `text-${s.name}`,
        `${s.size} / ${s.lineHeight}`,
        s.weight,
      ]),
    );
    expect(rowsOf(/spacing scale/).map((row) => [row[0], row[1]])).toEqual(
      spacingScale(tokens).map((s) => [s.name, s.value]),
    );
    const items = within(screen.getByRole("region", { name: "Spacing and radii" }))
      .getAllByRole("list")
      .flatMap((list) => within(list).getAllByRole("listitem"));
    expect(items.map((item) => item.textContent)).toEqual(
      radii(tokens).map((radius) => radius.name + radius.value),
    );
  });

  it("every token, step, radius and type size has a class entry, so nothing is shown blank", () => {
    const names = (rows: { name: string }[]) => rows.map((row) => row.name).sort();
    const semantic = rowsOfTokens();
    expect(Object.keys(SWATCH_CLASS).sort()).toEqual(
      [...semantic, ...DERIVED_STATES.map((state) => state.name)].sort(),
    );
    expect(Object.keys(SPACE_CLASS).sort()).toEqual(names(spacingScale(tokens)));
    expect(Object.keys(RADIUS_CLASS).sort()).toEqual(names(radii(tokens)));
    expect(Object.keys(TYPE_CLASS).sort()).toEqual(names(typeScale(tokens, utilities)));
  });
});

function rowsOfTokens(): string[] {
  return [...parseDeclarations(tokens).keys()]
    .filter((name) => name.startsWith("--color-") && name !== "--color-*")
    .map((name) => name.slice("--color-".length));
}

describe("the page shows a failing token", () => {
  it("control: a muted grey that fails on the hover tint at 4.49:1 shows its value, its ratio and the word Fail", () => {
    const light = tokens.replace("--gray-700: #636366;", "--gray-700: #6e6e73;");
    expect(light).not.toBe(tokens);
    page(light);
    const failing = rowsOf(/Every classified pair/).filter((row) => row[5] === "Fail");
    expect(failing.map((row) => [row[0], row[1], row[3], row[4]])).toContainEqual([
      "muted",
      "hover-tint",
      "text",
      "4.49:1",
    ]);
    expect(failing.map((row) => row[0] + " on " + row[1])).toEqual([
      "muted on hover-tint",
      "muted on pressed-tint",
    ]);
    // The same grey fails in proposal B too: the muted token is the same in both identities.
    expect(rowsOf(/Every classified pair/).filter((row) => row[7] === "Fail")).toHaveLength(2);
    expect(rowsOf(/seven semantic tokens/).find((row) => row[0] === "muted")![2]).toBe("#6e6e73");
  });

  it("control: a token that no pair classifies is reported on the page", () => {
    page(
      tokens.replace(
        "--color-danger: var(--red-600);",
        "--color-danger: var(--red-600);\n  --color-extra: #123456;",
      ),
    );
    expect(screen.getByText(/the token extra is in no classified pair/)).toBeTruthy();
  });

  it("the real tokens show no problem", () => {
    page();
    expect(screen.queryByText(/Problem with the tokens/)).toBeNull();
  });
});

describe("the page is accessible and its classes are real", () => {
  // axe walks the whole page, which took about 4.6 s on a machine under load (the default timeout is 5 s), so these
  // tests carry an explicit generous timeout, as the slow component tests do (a flaky timeout is not a result).
  it("has no axe violation (colour contrast is judged by the token test, not here)", async () => {
    page();
    expect(await axeViolations()).toEqual([]);
  }, 60_000);

  it("every table has a caption, column headers and row headers", () => {
    page();
    const tables = screen.getAllByRole("table");
    // The five tables of the stylesheet sections and the sample table of the components.
    expect(tables.length).toBeGreaterThanOrEqual(6);
    for (const table of tables) {
      expect(within(table).getAllByRole("caption", { hidden: false }).length).toBe(1);
      expect(within(table).getAllByRole("columnheader").length).toBeGreaterThan(0);
      expect(within(table).getAllByRole("rowheader").length).toBeGreaterThan(0);
    }
  });

  /** Every class on every element of the rendered page. */
  function classesOnPage(container: HTMLElement): string[] {
    const all = [...container.querySelectorAll("[class]")].flatMap((element) =>
      element.getAttribute("class")!.split(/\s+/),
    );
    // `lucide` and `lucide-<name>` (the icon library) and `react-aria-<Name>` (React Aria Components) are marker
    // classes that the libraries add to their own elements, not classes we write.
    return [
      ...new Set(all.filter((name) => name !== "" && !/^(lucide(-|$)|react-aria-)/.test(name))),
    ].sort();
  }

  it("every class on the page makes a rule with the real stylesheet (no dead class)", async () => {
    const { container } = page();
    const classes = classesOnPage(container);
    expect(classes.length).toBeGreaterThan(30);
    // The preview class is a plain CSS rule of design-page/identity-preview.css, not a Tailwind utility.
    expect(classes).toContain(IDENTITY_B_CLASS);
    expect(previewCss).toContain(`.${IDENTITY_B_CLASS} {`);
    const utilitiesOnly = classes.filter((name) => name !== IDENTITY_B_CLASS);
    const output = await compileCss(indexCss, utilitiesOnly);
    expect(utilitiesOnly.filter((name) => ruleOf(output, name) === null)).toEqual([]);
  });

  it("control: a class outside the closed scale makes no rule, so the check can fail", async () => {
    const output = await compileCss(indexCss, ["w-5", "bg-red-500", "w-4"]);
    expect(ruleOf(output, "w-5")).toBeNull();
    expect(ruleOf(output, "bg-red-500")).toBeNull();
    expect(ruleOf(output, "w-4")).not.toBeNull();
  });
});

describe("the focus ring demonstration", () => {
  it("Tab reaches the link, the button and the text field, and not the always-drawn sample", async () => {
    const { user } = page();
    const section = screen.getByRole("region", { name: "Focus ring" });
    await user.click(section);
    await user.tab();
    // Auth stop 8a made the colour tables' scroll boxes tab stops (axe scrollable-region-focusable in a real browser), and they come
    // before this section; jsdom's Tab starts from the body, so step to the section's first stop (bounded) before recording.
    for (let i = 0; i < 20 && !section.contains(document.activeElement); i++) await user.tab();
    expect(section.contains(document.activeElement)).toBe(true);
    const stops: (string | null)[] = [];
    for (let i = 0; i < 3; i++) {
      stops.push(document.activeElement?.tagName ?? null);
      await user.tab();
    }
    expect(stops).toEqual(["A", "BUTTON", "INPUT"]);
    const sample = screen.getByText("The ring, always drawn");
    expect(document.activeElement).not.toBe(sample);
    expect(sample.closest("[aria-hidden]")).not.toBeNull();
  });

  it("the sample draws the outline the global rule draws: 2px, offset 2px, accent", async () => {
    const output = await compileCss(indexCss, ["outline-2", "outline-offset-2", "outline-accent"]);
    expect(ruleOf(output, "outline-2")).toContain("2px");
    expect(ruleOf(output, "outline-offset-2")).toContain("2px");
    expect(ruleOf(output, "outline-accent")).toContain("var(--color-accent)");
    expect(indexCss).toMatch(
      /:focus-visible,\s*\[data-focus-visible\]\s*\{[^}]*outline:\s*2px solid var\(--color-accent\)[^}]*outline-offset:\s*2px/,
    );
  });
});

describe("the visual identity, proposal B (orgs-and-invites stop 1)", () => {
  it("is the page's default: the main element carries the preview class, and the switch says so", () => {
    page();
    const main = screen.getByRole("main");
    expect(main.classList.contains(IDENTITY_B_CLASS)).toBe(true);
    expect(main.getAttribute("data-identity")).toBe("proposal-b");
    expect(
      (screen.getByRole("radio", { name: "Proposal B: indigo, for review" }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    expect(screen.getByRole("group", { name: "Identity shown on this page" })).toBeTruthy();
  });

  it("the switch shows today's identity: the class goes, and the accent row shows today's blue", async () => {
    const { user } = page();
    const accentValue = () =>
      rowsOf(/seven semantic tokens/).find((row) => row[0] === "accent")![2];
    expect(accentValue()).toBe("#4338ca");
    await user.click(screen.getByRole("radio", { name: "Today: blue, what the app uses" }));
    const main = screen.getByRole("main");
    expect(main.classList.contains(IDENTITY_B_CLASS)).toBe(false);
    expect(main.getAttribute("data-identity")).toBe("current");
    expect(accentValue()).toBe("#0066cc");
    expect(screen.getByRole("table", { name: /as the app uses them today/ })).toBeTruthy();
    await user.click(screen.getByRole("radio", { name: "Proposal B: indigo, for review" }));
    expect(accentValue()).toBe("#4338ca");
  });

  it("shows each element: the monogram and wordmark, the avatars, the empty state, and the wash behind a sample auth card", () => {
    const { container } = page();
    const section = screen.getByRole("region", { name: "Visual identity: proposal B" });
    expect(within(section).getAllByText(APP_NAME)).toHaveLength(2);
    for (const person of AVATAR_PEOPLE) {
      expect(within(section).getByText(person)).toBeTruthy();
      expect(within(section).getAllByText(initials(person)).length).toBeGreaterThanOrEqual(2);
    }
    expect(within(section).getByRole("heading", { name: "No invitations yet" })).toBeTruthy();
    expect(within(section).getByRole("button", { name: "Invite someone" })).toBeTruthy();
    const wash = container.querySelector(".bg-accent\\/4")!;
    expect(wash).not.toBeNull();
    expect(within(wash as HTMLElement).getByRole("group", { name: "Log in" })).toBeTruthy();
    expect(
      within(wash as HTMLElement).getByRole("link", { name: "Forgot your password?" }),
    ).toBeTruthy();
    expect(within(section).getByText(/No screen of the app uses any of this/)).toBeTruthy();
  });

  it("every colour combination the section renders is a classified pair (text on the wash included)", () => {
    page();
    const section = screen.getByRole("region", { name: "Visual identity: proposal B" });
    expect(renderedPairProblems(section)).toEqual([]);
  });

  it("control: the rendered check reaches the wash: a text colour no pair classifies on it is named", () => {
    page();
    const section = screen.getByRole("region", { name: "Visual identity: proposal B" });
    const problems = renderedPairProblems(section);
    expect(problems).toEqual([]);
    // The check reads the classes; prove it reaches the wash by asking about a pair the table does not hold.
    const probe = document.createElement("span");
    probe.className = "text-danger";
    probe.textContent = "probe";
    section.querySelector(".bg-accent\\/4")!.appendChild(probe);
    expect(renderedPairProblems(section)).toEqual([
      '<span class="text-danger"> in state "default": danger text on wash is not a classified text pair',
    ]);
  });

  it("control: a preview rule that changes another token is reported on the page, and proposal B is then not measured", () => {
    page(
      tokens,
      previewCss.replace(
        "--color-accent: var(--indigo-700);",
        "--color-accent: var(--indigo-700);\n  --color-text: var(--indigo-700);",
      ),
    );
    expect(
      screen.getByText(/Problem with the identity preview: the preview changes --color-text/),
    ).toBeTruthy();
  });

  it("control: an indigo that is too light shows Fail in the proposal B column only", () => {
    page(tokens.replace("--indigo-700: #4338ca;", "--indigo-700: #6366f1;"));
    const rows = rowsOf(/Every classified pair/);
    expect(rows.filter((row) => row[5] === "Fail")).toEqual([]);
    const failingB = rows.filter((row) => row[7] === "Fail").map((row) => `${row[0]} on ${row[1]}`);
    expect(failingB).toContain("accent on surface");
    expect(failingB).toContain("accent on wash");
  });
});
