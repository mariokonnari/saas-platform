import {
  compositeOver,
  contrastRatio,
  parseDeclarations,
  resolveColor,
  semanticTokens,
  type Rgb,
} from "./contrast.js";
import derivedStates from "./derived-states.json" with { type: "json" };

// ADR 0009 rule 8: every semantic pair is classified. text = 4.5:1, ui = 3:1 (a control's boundary or a
// focus indicator), decorative = no minimum. A colour is a token, or a derived state: a token at an
// opacity over the surface. The opacity-derived states are the only ones allowed (the lint rule reads
// derived-states.json too), so a tint that nobody classified cannot be written in a class.

export type ContrastClass = "text" | "ui" | "decorative";
export const MINIMUM: Record<ContrastClass, number> = { text: 4.5, ui: 3, decorative: 0 };

export interface DerivedState {
  name: string;
  token: string;
  percent: number;
}
export const DERIVED_STATES: readonly DerivedState[] = derivedStates;

/** The foreground and the background are each a semantic token or a derived state, by name. */
export interface Pair {
  foreground: string;
  background: string;
  class: ContrastClass;
  use: string;
}

export const PAIRS: readonly Pair[] = [
  { foreground: "text", background: "surface", class: "text", use: "body text" },
  { foreground: "muted", background: "surface", class: "text", use: "secondary text, reasons" },
  { foreground: "accent", background: "surface", class: "text", use: "links and accent text" },
  { foreground: "danger", background: "surface", class: "text", use: "error text" },
  { foreground: "surface", background: "accent", class: "text", use: "filled button label" },
  { foreground: "surface", background: "accent-hover", class: "text", use: "filled button, hover" },
  { foreground: "surface", background: "danger", class: "text", use: "danger button label" },
  { foreground: "surface", background: "danger-hover", class: "text", use: "danger button, hover" },
  { foreground: "text", background: "hover-tint", class: "text", use: "text on a hovered row" },
  { foreground: "muted", background: "hover-tint", class: "text", use: "secondary, hovered row" },
  { foreground: "text", background: "pressed-tint", class: "text", use: "text on a pressed item" },
  { foreground: "muted", background: "pressed-tint", class: "text", use: "secondary, pressed" },
  { foreground: "accent", background: "selected-tint", class: "text", use: "selected item label" },
  { foreground: "text", background: "selected-tint", class: "text", use: "text on a selected row" },
  {
    foreground: "accent",
    background: "hover-tint",
    class: "text",
    use: "accent text, hovered (selected tab, toast dismiss)",
  },
  { foreground: "accent", background: "pressed-tint", class: "text", use: "accent text, pressed" },
  { foreground: "control-border", background: "surface", class: "ui", use: "control edge" },
  {
    foreground: "control-border",
    background: "hover-tint",
    class: "ui",
    use: "control edge, hover",
  },
  { foreground: "accent", background: "surface", class: "ui", use: "focus ring" },
  { foreground: "danger", background: "surface", class: "ui", use: "invalid control edge" },
  { foreground: "muted", background: "surface", class: "ui", use: "icon that carries meaning" },
  { foreground: "hairline", background: "surface", class: "decorative", use: "card edge, divider" },
  { foreground: "hairline", background: "hover-tint", class: "decorative", use: "divider, hover" },
  {
    foreground: "surface",
    background: "scrim",
    class: "ui",
    use: "dialog boundary against the scrim",
  },
  {
    foreground: "hairline",
    background: "scrim",
    class: "decorative",
    use: "dialog edge on the scrim",
  },
  // The visual identity, proposal B (ADR 0009 amendment of 2026-11-20). The wash is the tinted background behind the auth
  // pages; the soft circle of an empty state and an avatar's disc are the selected tint on the surface.
  { foreground: "text", background: "wash", class: "text", use: "wordmark and text on the wash" },
  { foreground: "muted", background: "wash", class: "text", use: "secondary text on the wash" },
  { foreground: "accent", background: "wash", class: "text", use: "a link on the wash" },
  { foreground: "accent", background: "wash", class: "ui", use: "focus ring on the wash" },
  { foreground: "hairline", background: "wash", class: "decorative", use: "card edge on the wash" },
  {
    foreground: "selected-tint",
    background: "surface",
    class: "decorative",
    use: "avatar disc, empty-state circle",
  },
];

export interface PairResult extends Pair {
  ratio: number;
  minimum: number;
  passes: boolean;
}

export interface Report {
  results: PairResult[];
  /** Everything wrong with the table or the stylesheet that is not a failed ratio. Empty when sound. */
  problems: string[];
}

/**
 * Checks a pair table against a stylesheet. It reports instead of throwing, so a test can assert on the
 * list: an unclassified pair, a pair naming an unknown colour, a semantic token that no pair uses, and a
 * derived state that no pair uses. A failed ratio is in `results` (`passes: false`).
 *
 * `overrides` is the body of a preview rule (src/design/identity.ts): declarations that replace the
 * stylesheet's own, as a scoped CSS rule does inside its element. Only an existing semantic token may be
 * replaced; anything else is a problem, so a preview cannot add a colour.
 */
export function checkPairs(
  css: string,
  pairs: readonly Pair[] = PAIRS,
  derived: readonly DerivedState[] = DERIVED_STATES,
  overrides = "",
): Report {
  const declarations = parseDeclarations(css);
  const problems: string[] = [];
  for (const [name, values] of parseDeclarations(overrides)) {
    if (!name.startsWith("--color-") || name === "--color-*") {
      problems.push(`the preview declares ${name}: only a semantic token may be replaced`);
    } else if (!declarations.has(name)) {
      problems.push(`the preview declares ${name}, which is not a semantic token`);
    } else {
      declarations.set(name, values);
    }
  }
  const tokens = semanticTokens(declarations);

  const colors = new Map<string, Rgb>();
  for (const token of tokens) {
    try {
      colors.set(token, resolveColor(`--color-${token}`, declarations));
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }
  const surface = colors.get("surface");
  if (surface === undefined) problems.push("the token surface is missing: derived states need it");
  for (const state of derived) {
    const base = colors.get(state.token);
    if (base === undefined || surface === undefined) {
      problems.push(`derived state ${state.name} names the unknown token ${state.token}`);
      continue;
    }
    colors.set(state.name, compositeOver(base, state.percent / 100, surface));
  }

  const used = new Set<string>();
  const results: PairResult[] = [];
  for (const pair of pairs) {
    const label = `${pair.foreground} on ${pair.background} (${pair.use})`;
    if (!Object.hasOwn(MINIMUM, pair.class)) {
      problems.push(`unclassified pair: ${label}`);
      continue;
    }
    const foreground = colors.get(pair.foreground);
    const background = colors.get(pair.background);
    if (foreground === undefined || background === undefined) {
      problems.push(`unknown colour in pair: ${label}`);
      continue;
    }
    used.add(pair.foreground).add(pair.background);
    const ratio = contrastRatio(foreground, background);
    const minimum = MINIMUM[pair.class];
    results.push({ ...pair, ratio, minimum, passes: ratio >= minimum });
  }
  for (const token of tokens) {
    if (!used.has(token)) problems.push(`the token ${token} is in no classified pair`);
  }
  for (const state of derived) {
    if (!used.has(state.name))
      problems.push(`the derived state ${state.name} is in no classified pair`);
  }
  return { results, problems };
}
