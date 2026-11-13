import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";

// The real-browser checks of a screen (auth stop 8a; the landing row "The real-browser accessibility pass", notes N97 and N100; ADR 0013
// D6). Each returns a list of findings and asserts nothing, so the controls in accessibility.spec.ts run EXACTLY this code on a page that
// is broken on purpose and require a finding: a green run of the screens then means the checks could have failed.
//
// What jsdom could not do and these do: axe's `color-contrast` rule on rendered pixels and computed colours, layout (a horizontal scroll at
// a phone width), and the focus ring as drawn.

/** WCAG 2.0, 2.1 and 2.2 at levels A and AA: the standard of ADR 0009 rule 8. `color-contrast` is a 2.0 AA rule, so it is in. */
export const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22a", "wcag22aa"];

export interface AxeOutcome {
  /** Violations of any rule. */
  findings: string[];
  /**
   * Text whose contrast axe could not decide, as "<axe's reason key>: <element>". Undecided is NOT a pass: a spec must expect this list
   * to be empty, or name the reasons it accepts on that page and why (accessibility.spec.ts), so an undecided element is never silent.
   */
  undecided: string[];
  /** Whether axe ran `color-contrast` on this page at all (passed, failed or could not decide). */
  colorContrastRan: boolean;
}

export async function axeFindings(page: Page): Promise<AxeOutcome> {
  const results = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  const findings = results.violations.map(
    (violation) =>
      `${violation.id} (${violation.impact ?? "?"}): ${violation.nodes.map((node) => node.target.join(" ")).join(", ")}`,
  );
  const undecided = results.incomplete
    .filter((entry) => entry.id === "color-contrast")
    .flatMap((entry) =>
      entry.nodes.map((node) => {
        const reason =
          node.any
            .map((check) => (check.data as { messageKey?: string } | null)?.messageKey)
            .find((key) => typeof key === "string") ?? "unknown";
        return `${reason}: ${node.target.join(" ")}`;
      }),
    );
  const colorContrastRan = [...results.passes, ...results.violations, ...results.incomplete].some(
    (entry) => entry.id === "color-contrast",
  );
  return { findings, undecided, colorContrastRan };
}

/** The reason keys of a list of undecided elements, each once, sorted. */
export const undecidedReasons = (undecided: string[]): string[] =>
  [...new Set(undecided.map((entry) => entry.slice(0, entry.indexOf(":"))))].sort();

/**
 * A horizontal scroll at the current viewport: the document wider than the window, and the window scrolled sideways after asking it to.
 * Names the elements that reach past the right edge, so a failure says where.
 */
export async function overflowFindings(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const root = document.documentElement;
    const found: string[] = [];
    if (root.scrollWidth > root.clientWidth) {
      found.push(`the page is ${root.scrollWidth}px wide in a ${root.clientWidth}px window`);
    }
    window.scrollTo(10_000, window.scrollY);
    if (window.scrollX !== 0) found.push(`the window scrolled ${window.scrollX}px sideways`);
    window.scrollTo(0, window.scrollY);
    if (found.length > 0) {
      for (const element of Array.from(document.body.querySelectorAll("*"))) {
        const box = element.getBoundingClientRect();
        if (box.right > root.clientWidth + 0.5) {
          const name = `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}`;
          found.push(`${name} ends at ${Math.round(box.right)}px`);
          if (found.length > 8) break;
        }
      }
    }
    return found;
  });
}

/**
 * Presses Tab through the page (at most `limit` stops, or until focus comes back to the first one) and, for each element that receives
 * keyboard focus, requires a visible ring: it matches :focus-visible, its computed outline is a line at least 2px wide (R13: a 2px accent
 * outline), and the pixels around it change when focus leaves (a ring drawn in the background colour, or hidden by an ancestor's
 * `overflow: hidden`, would not change them).
 */
export async function focusRingFindings(
  page: Page,
  limit = 30,
): Promise<{ stops: number; findings: string[] }> {
  const findings: string[] = [];
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    window.scrollTo(0, 0);
  });
  let first: string | null = null;
  let stops = 0;
  for (let index = 0; index < limit; index += 1) {
    await page.keyboard.press("Tab");
    const handle = await page.evaluateHandle(() => document.activeElement);
    const element = handle.asElement();
    if (element === null) break;
    const info = await element.evaluate((node) => {
      const style = getComputedStyle(node);
      const label =
        (node.getAttribute("aria-label") ?? node.textContent ?? "").trim().slice(0, 40) ||
        node.getAttribute("name") ||
        node.tagName.toLowerCase();
      return {
        id: `${node.tagName.toLowerCase()}:${label}`,
        isBody: node === document.body,
        focusVisible: node.matches(":focus-visible"),
        outlineStyle: style.outlineStyle,
        outlineWidth: Number.parseFloat(style.outlineWidth),
      };
    });
    if (info.isBody) break;
    if (info.id === first) break;
    first ??= info.id;
    stops += 1;
    if (!info.focusVisible) findings.push(`${info.id}: not :focus-visible after Tab`);
    if (info.outlineStyle === "none" || !(info.outlineWidth >= 2)) {
      findings.push(`${info.id}: outline ${info.outlineStyle} ${info.outlineWidth}px`);
    }
    await element.scrollIntoViewIfNeeded();
    const box = await element.boundingBox();
    if (box !== null) {
      const pad = 6;
      const viewport = page.viewportSize() ?? { width: 0, height: 0 };
      const x = Math.max(0, box.x - pad);
      const y = Math.max(0, box.y - pad);
      const clip = {
        x,
        y,
        width: Math.min(viewport.width - x, box.width + 2 * pad),
        height: Math.min(viewport.height - y, box.height + 2 * pad),
      };
      const focused = await page.screenshot({ clip, animations: "disabled", caret: "hide" });
      await element.evaluate((node) => (node as HTMLElement).blur());
      const blurred = await page.screenshot({ clip, animations: "disabled", caret: "hide" });
      await element.focus();
      if (focused.equals(blurred)) findings.push(`${info.id}: no pixel changes when focus leaves`);
    }
    await handle.dispose();
  }
  if (stops === 0) findings.push("Tab reached no element");
  return { stops, findings };
}
