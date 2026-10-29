import { describe, expect, it } from "vitest";
import { formatHex, formatRatio, parseHex } from "../../src/design/contrast.js";
import { fontStack, radii, spacingScale, typeScale } from "../../src/design/scales.js";
import { readStyle } from "../support/tailwind.js";

// The readers behind the /design page: they read tokens.css and utilities.css, so the page shows the real
// values. Each has a negative control: the real file with a piece taken out, which the reader must reject.

const tokens = readStyle("tokens.css");
const utilities = readStyle("utilities.css");

describe("formatting a colour and a ratio", () => {
  it("writes a colour as lowercase #rrggbb, the way tokens.css does", () => {
    expect(formatHex([0, 102, 204])).toBe("#0066cc");
    expect(formatHex([255, 255, 255])).toBe("#ffffff");
    expect(formatHex([0, 0, 0])).toBe("#000000");
    expect(formatHex(parseHex("#8a8a8e"))).toBe("#8a8a8e");
  });

  it("cuts a ratio to two decimals and never rounds it up to a minimum it does not meet", () => {
    expect(formatRatio(21)).toBe("21.00:1");
    expect(formatRatio(4.5)).toBe("4.50:1");
    expect(formatRatio(4.4928)).toBe("4.49:1");
    expect(formatRatio(4.4999)).toBe("4.49:1");
    expect(formatRatio(3.0)).toBe("3.00:1");
    expect(formatRatio(1)).toBe("1.00:1");
  });
});

describe("the type scale", () => {
  it("is the closed list of the design principles (R10), read from the two stylesheets", () => {
    expect(typeScale(tokens, utilities)).toEqual([
      { name: "caption", size: "12px", lineHeight: "16px", weight: "400 or 500" },
      { name: "small", size: "13px", lineHeight: "20px", weight: "400 or 500" },
      { name: "body", size: "15px", lineHeight: "24px", weight: "400 or 500" },
      { name: "heading-sm", size: "17px", lineHeight: "24px", weight: "600" },
      { name: "heading", size: "22px", lineHeight: "28px", weight: "600" },
      { name: "display", size: "28px", lineHeight: "36px", weight: "600" },
    ]);
  });

  it("control: a heading utility removed from utilities.css is reported, not skipped", () => {
    const without = utilities.replace(/@utility text-heading \{[^}]*\}/, "");
    expect(without).not.toBe(utilities);
    expect(() => typeScale(tokens, without)).toThrow("utilities.css has no text-heading");
  });

  it("control: a body size removed from tokens.css is reported, not skipped", () => {
    const without = tokens.replace("--text-small: 13px;", "");
    expect(without).not.toBe(tokens);
    expect(() => typeScale(without, utilities)).toThrow("--text-small is not declared");
  });
});

describe("spacing, radii and the stack", () => {
  it("lists the nine spacing steps in file order, and the three radii", () => {
    expect(spacingScale(tokens)).toEqual([
      { name: "0", value: "0px" },
      { name: "1", value: "4px" },
      { name: "2", value: "8px" },
      { name: "3", value: "12px" },
      { name: "4", value: "16px" },
      { name: "6", value: "24px" },
      { name: "8", value: "32px" },
      { name: "12", value: "48px" },
      { name: "16", value: "64px" },
    ]);
    expect(radii(tokens)).toEqual([
      { name: "control", value: "8px" },
      { name: "card", value: "12px" },
      { name: "pill", value: "9999px" },
    ]);
  });

  it("control: a step added to tokens.css appears, so the page cannot hide it", () => {
    const wider = tokens.replace(
      "--spacing-16: 64px;",
      "--spacing-16: 64px;\n  --spacing-24: 96px;",
    );
    expect(spacingScale(wider).map((step) => step.name)).toContain("24");
  });

  it("reads the font stack as one line: SF first, then Inter Variable, then system-ui", () => {
    expect(fontStack(tokens)).toBe(
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter Variable", system-ui, sans-serif',
    );
  });
});
