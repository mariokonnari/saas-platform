import {
  compositeOver,
  contrastRatio,
  formatHex,
  parseDeclarations,
  resolveColor,
} from "./contrast.js";

// The dialog scrim, as numbers (step d4a). A scrim is the text token at an opacity over the page, rounded to
// whole channels as a screen does. The question for each candidate is how well a dialog (the surface colour)
// and its hairline edge stand out from the dimmed page behind them. Pure functions over tokens.css, shared
// by the /design page and its test; no new token or derived state is added by asking.

export const SCRIM_PERCENTS = [10, 20, 30, 40, 50] as const;

export interface ScrimCandidate {
  percent: number;
  /** The dimmed page, as `#rrggbb`. */
  hex: string;
  /** The dialog surface against the dimmed page. */
  surfaceRatio: number;
  /** The dialog's hairline edge against the dimmed page. */
  edgeRatio: number;
  /** Whether the surface stands out at 3:1, the minimum the design principles give a UI component. */
  meetsUi: boolean;
}

export function scrimCandidates(
  tokens: string,
  percents: readonly number[] = SCRIM_PERCENTS,
): ScrimCandidate[] {
  const declarations = parseDeclarations(tokens);
  const text = resolveColor("--color-text", declarations);
  const surface = resolveColor("--color-surface", declarations);
  const hairline = resolveColor("--color-hairline", declarations);
  return percents.map((percent) => {
    const scrim = compositeOver(text, percent / 100, surface);
    const surfaceRatio = contrastRatio(surface, scrim);
    return {
      percent,
      hex: formatHex(scrim),
      surfaceRatio,
      edgeRatio: contrastRatio(hairline, scrim),
      meetsUi: surfaceRatio >= 3,
    };
  });
}

/** The opacity in a scrim class such as `bg-text/10`, or null when it has none. */
export function scrimPercent(scrimClass: string): number | null {
  const match = /\/(\d+)$/.exec(scrimClass);
  return match === null ? null : Number(match[1]);
}
