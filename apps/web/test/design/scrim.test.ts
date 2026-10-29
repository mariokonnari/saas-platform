import { describe, expect, it } from "vitest";
import { formatRatio } from "../../src/design/contrast.js";
import { scrimClass } from "../../src/components/classes.js";
import { DERIVED_STATES, PAIRS } from "../../src/design/pairs.js";
import { scrimCandidates, scrimPercent, SCRIM_PERCENTS } from "../../src/design/scrim.js";
import { readStyle } from "../support/tailwind.js";

// The scrim arithmetic (step d4a), against answers worked out by hand, and a control for each: a different
// token set gives different numbers, so the function reads the tokens and is not a table of constants.

const tokens = readStyle("tokens.css");

describe("scrimCandidates", () => {
  it("composites the text token over the surface, rounded to whole channels as a screen does", () => {
    // #1d1d1f is (29, 29, 31). At 10% over white: 255 * 0.9 + 29 * 0.1 = 232.4, and 255 * 0.9 + 31 * 0.1 = 232.6.
    const [tenth] = scrimCandidates(tokens, [10]);
    expect(tenth!.hex).toBe("#e8e8e9");
  });

  it("white against the dimmed page: 1.22:1 at 10%, 3.27:1 at 50%, and 3:1 is first met at 50%", () => {
    const byPercent = new Map(scrimCandidates(tokens).map((c) => [c.percent, c]));
    expect(formatRatio(byPercent.get(10)!.surfaceRatio)).toBe("1.22:1");
    expect(formatRatio(byPercent.get(50)!.surfaceRatio)).toBe("3.27:1");
    expect(
      scrimCandidates(tokens)
        .filter((c) => c.meetsUi)
        .map((c) => c.percent),
    ).toEqual([50]);
  });

  it("the hairline edge nearly vanishes at 10%: 1.02:1, the colour of the scrim itself", () => {
    expect(formatRatio(scrimCandidates(tokens, [10])[0]!.edgeRatio)).toBe("1.02:1");
  });

  it("a darker scrim always separates more (the ratio rises with the opacity)", () => {
    const ratios = scrimCandidates(tokens).map((c) => c.surfaceRatio);
    expect(ratios).toEqual([...ratios].sort((a, b) => a - b));
    expect(SCRIM_PERCENTS).toEqual([10, 20, 30, 40, 50]);
  });

  it("control: with a different text token the numbers change, so the tokens are what is read", () => {
    const paler = tokens.replace("--gray-900: #1d1d1f;", "--gray-900: #636366;");
    expect(paler).not.toBe(tokens);
    expect(scrimCandidates(paler, [50])[0]!.surfaceRatio).toBeLessThan(
      scrimCandidates(tokens, [50])[0]!.surfaceRatio,
    );
    expect(scrimCandidates(paler, [50])[0]!.meetsUi).toBe(false);
  });
});

describe("scrimPercent", () => {
  it("reads the opacity of a scrim class", () => {
    expect(scrimPercent("bg-text/10")).toBe(10);
    expect(scrimPercent("bg-text/50")).toBe(50);
  });

  it("control: a class with no opacity has none", () => {
    expect(scrimPercent("bg-text")).toBeNull();
  });
});

describe("the scrim derived state (owner's decision C, note N116)", () => {
  const state = DERIVED_STATES.find((candidate) => candidate.name === "scrim");

  it("is in derived-states.json, as the text token at 50%, and scrimClass is that same opacity", () => {
    expect(state).toEqual({ name: "scrim", token: "text", percent: 50 });
    expect(scrimClass).toBe(`bg-${state!.token}/${state!.percent}`);
    expect(scrimPercent(scrimClass)).toBe(state!.percent);
  });

  it("has its two pairs classified: the dialog surface is a UI pair, the hairline edge decorative", () => {
    const pair = (foreground: string) =>
      PAIRS.find(
        (candidate) => candidate.foreground === foreground && candidate.background === "scrim",
      );
    expect(pair("surface")?.class).toBe("ui");
    expect(pair("hairline")?.class).toBe("decorative");
  });

  it("the percent it is set to is one that reaches 3:1, so the UI class is true", () => {
    const [chosen] = scrimCandidates(tokens, [state!.percent]);
    expect(chosen!.meetsUi).toBe(true);
    expect(formatRatio(chosen!.surfaceRatio)).toBe("3.27:1");
  });

  it("control: 40% would not, so the pair test and this one fail if the state is lowered", () => {
    expect(scrimCandidates(tokens, [40])[0]!.meetsUi).toBe(false);
  });
});
