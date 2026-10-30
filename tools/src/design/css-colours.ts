// The part of "no hard-coded colours" that ESLint cannot see (ADR 0009 rule 11, assumption 29): the
// stylesheets and the HTML of apps/web. Core ESLint does not parse CSS, so this reads it as text, with the
// same job as the string rules in eslint.config.js: find a colour that is not a token.
//
// It is a tripwire, not a CSS parser. It blanks comments, strings and url(...) first (so "red" in a
// content string or a file name is not a colour), then reads each `property: value` pair. Hex values and
// colour functions are flagged in any value; a named colour is flagged only where the property takes a
// colour (or is a custom property), so a font called "Tan" is not. `transparent`, `currentcolor` and
// `inherit` are not colours of ours and are allowed.
//
// Known limits: a colour built by a preprocessor or by JavaScript is invisible; `@import` of a remote
// stylesheet is not followed; a property this file does not list as colour-bearing is checked for hex and
// functions only.

export interface ColourViolation {
  /** 1-based line of the declaration. */
  line: number;
  kind: "hex" | "function" | "named";
  /** The offending text, as written. */
  found: string;
}

// prettier-ignore
const NAMED = [
  "aliceblue", "antiquewhite", "aqua", "aquamarine", "azure", "beige", "bisque", "black",
  "blanchedalmond", "blue", "blueviolet", "brown", "burlywood", "cadetblue", "chartreuse", "chocolate",
  "coral", "cornflowerblue", "cornsilk", "crimson", "cyan", "darkblue", "darkcyan", "darkgoldenrod",
  "darkgray", "darkgreen", "darkgrey", "darkkhaki", "darkmagenta", "darkolivegreen", "darkorange",
  "darkorchid", "darkred", "darksalmon", "darkseagreen", "darkslateblue", "darkslategray",
  "darkslategrey", "darkturquoise", "darkviolet", "deeppink", "deepskyblue", "dimgray", "dimgrey",
  "dodgerblue", "firebrick", "floralwhite", "forestgreen", "fuchsia", "gainsboro", "ghostwhite", "gold",
  "goldenrod", "gray", "green", "greenyellow", "grey", "honeydew", "hotpink", "indianred", "indigo",
  "ivory", "khaki", "lavender", "lavenderblush", "lawngreen", "lemonchiffon", "lightblue", "lightcoral",
  "lightcyan", "lightgoldenrodyellow", "lightgray", "lightgreen", "lightgrey", "lightpink",
  "lightsalmon", "lightseagreen", "lightskyblue", "lightslategray", "lightslategrey", "lightsteelblue",
  "lightyellow", "lime", "limegreen", "linen", "magenta", "maroon", "mediumaquamarine", "mediumblue",
  "mediumorchid", "mediumpurple", "mediumseagreen", "mediumslateblue", "mediumspringgreen",
  "mediumturquoise", "mediumvioletred", "midnightblue", "mintcream", "mistyrose", "moccasin",
  "navajowhite", "navy", "oldlace", "olive", "olivedrab", "orange", "orangered", "orchid",
  "palegoldenrod", "palegreen", "paleturquoise", "palevioletred", "papayawhip", "peachpuff", "peru",
  "pink", "plum", "powderblue", "purple", "rebeccapurple", "red", "rosybrown", "royalblue",
  "saddlebrown", "salmon", "sandybrown", "seagreen", "seashell", "sienna", "silver", "skyblue",
  "slateblue", "slategray", "slategrey", "snow", "springgreen", "steelblue", "tan", "teal", "thistle",
  "tomato", "turquoise", "violet", "wheat", "white", "whitesmoke", "yellow", "yellowgreen",
];

const HEX = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![0-9a-z_-])/gi;
const FUNCTION = /(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|light-dark)\(/gi;
const NAMED_COLOUR = new RegExp(`(?<![\\w-])(?:${NAMED.join("|")})(?![\\w-])`, "gi");
const COLOUR_PROPERTY =
  /^(?:--[\w-]+|[\w-]*(?:color|background|border|outline|fill|stroke|shadow|caret|accent|decoration|rule|gradient)[\w-]*)$/i;

/** Replaces every character of a match with a space, keeping newlines, so line numbers stay true. */
function blank(source: string, pattern: RegExp): string {
  return source.replace(pattern, (match) => match.replace(/[^\n]/g, " "));
}

/** The violations in a block of declarations, with `offset` added to the line numbers. */
function scanDeclarations(css: string, lineOffset: number): ColourViolation[] {
  let text = blank(css, /\/\*[\s\S]*?\*\//g);
  text = blank(text, /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g);
  text = blank(text, /url\([^)]*\)/gi);
  const violations: ColourViolation[] = [];
  for (const match of text.matchAll(/([\w-]+)\s*:\s*([^;{}]+)(?=[;}])/g)) {
    const [, property, value] = match;
    const line = text.slice(0, match.index).split("\n").length + lineOffset;
    for (const found of value!.matchAll(HEX))
      violations.push({ line, kind: "hex", found: found[0] });
    for (const found of value!.matchAll(FUNCTION)) {
      violations.push({ line, kind: "function", found: found[0] });
    }
    if (COLOUR_PROPERTY.test(property!)) {
      for (const found of value!.matchAll(NAMED_COLOUR)) {
        violations.push({ line, kind: "named", found: found[0] });
      }
    }
  }
  return violations;
}

/** Colour literals in a stylesheet. */
export function cssColourViolations(css: string): ColourViolation[] {
  return scanDeclarations(css, 0);
}

/** Colour literals in an HTML file: `<style>` blocks and `style="..."` attributes. */
export function htmlColourViolations(html: string): ColourViolation[] {
  const violations: ColourViolation[] = [];
  const lineAt = (index: number) => html.slice(0, index).split("\n").length - 1;
  for (const block of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    const start = block.index + block[0].indexOf(block[1]!);
    violations.push(...scanDeclarations(block[1]!, lineAt(start)));
  }
  for (const attribute of html.matchAll(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const value = attribute[1] ?? attribute[2] ?? "";
    violations.push(...scanDeclarations(`x{${value};}`, lineAt(attribute.index)));
  }
  return violations;
}
