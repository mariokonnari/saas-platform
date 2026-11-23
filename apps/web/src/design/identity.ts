import { parseDeclarations } from "./contrast.js";
import type { Pair } from "./pairs.js";

// The visual identity, proposal B (ADR 0009 amendment of 2026-11-20; the owner's decision D1 of the orgs-and-invites
// plan, brief note N323). The preview is one CSS rule in src/design-page/identity-preview.css that sets the accent to
// the indigo primitive inside an element with IDENTITY_B_CLASS. This module reads that rule, so the /design page and
// the contrast test measure exactly the CSS that paints the preview, and it refuses a rule that does anything else.
// Pure functions, no DOM.

/** The class that switches an element and everything inside it to proposal B. Used only by the /design page. */
export const IDENTITY_B_CLASS = "identity-b";

/** Proposal B changes the accent's value and nothing else: no new token, no other token. */
export const IDENTITY_B_CHANGES = ["--color-accent"] as const;

export interface IdentityPreview {
  /** The declarations inside the rule, to pass to checkPairs as `overrides`. Empty when there is a problem. */
  body: string;
  /** Everything wrong with the stylesheet. Empty when it is exactly the one allowed rule. */
  problems: string[];
}

/** Reads identity-preview.css: exactly one rule, for `.identity-b`, declaring exactly the accent. */
export function readIdentityPreview(css: string): IdentityPreview {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = new RegExp(`^\\s*\\.${IDENTITY_B_CLASS}\\s*\\{([^{}]*)\\}\\s*$`).exec(text);
  if (rule === null) {
    return {
      body: "",
      problems: [`the preview must be exactly one rule for .${IDENTITY_B_CLASS}, and nothing else`],
    };
  }
  const body = rule[1]!;
  const names = [...parseDeclarations(body).keys()];
  const problems = [
    ...names
      .filter((name) => !(IDENTITY_B_CHANGES as readonly string[]).includes(name))
      .map((name) => `the preview changes ${name}: proposal B changes the accent only`),
    ...IDENTITY_B_CHANGES.filter((name) => !names.includes(name)).map(
      (name) => `the preview does not set ${name}`,
    ),
  ];
  return { body: problems.length === 0 ? body : "", problems };
}

/** The pairs this stop added for proposal B, shown as "New" on the /design page. */
export const IDENTITY_B_NEW_PAIRS: readonly string[] = [
  "text/wash/text",
  "muted/wash/text",
  "accent/wash/text",
  "accent/wash/ui",
  "hairline/wash/decorative",
  "selected-tint/surface/decorative",
];

export const pairKey = (pair: Pick<Pair, "foreground" | "background" | "class">): string =>
  `${pair.foreground}/${pair.background}/${pair.class}`;
