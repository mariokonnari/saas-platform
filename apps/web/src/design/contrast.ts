// WCAG 2.x contrast arithmetic and the reader of tokens.css. Pure functions, no DOM: the test reads the
// real file, and the /design page (sub-step d3) shows the same numbers computed by the same code.

/** Red, green and blue, 0 to 255. */
export type Rgb = readonly [number, number, number];

const HEX = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i;

export function parseHex(value: string): Rgb {
  const match = HEX.exec(value.trim());
  if (match === null) throw new Error(`not a six-digit hex colour: "${value}"`);
  return [
    Number.parseInt(match[1]!, 16),
    Number.parseInt(match[2]!, 16),
    Number.parseInt(match[3]!, 16),
  ];
}

function linear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance([r, g, b]: Rgb): number {
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** The ratio of two colours, from 1 to 21, whichever order they are given in. */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const [la, lb] = [relativeLuminance(a), relativeLuminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/**
 * `foreground` at `opacity` (0 to 1) over an opaque `background`, each channel rounded to a whole number
 * because that is what an 8-bit screen shows. Without the rounding a ratio near its minimum can be off by
 * about 0.01 in either direction.
 */
export function compositeOver(foreground: Rgb, opacity: number, background: Rgb): Rgb {
  const [r, g, b] = foreground.map((c, i) =>
    Math.round(c * opacity + background[i]! * (1 - opacity)),
  );
  return [r!, g!, b!];
}

/** Every custom property declaration in a stylesheet, in order. A name can be declared more than once. */
export function parseDeclarations(css: string): Map<string, string[]> {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const declarations = new Map<string, string[]>();
  for (const match of withoutComments.matchAll(/(--[\w-]+\*?)\s*:\s*([^;{}]+);/g)) {
    const name = match[1]!;
    declarations.set(name, [...(declarations.get(name) ?? []), match[2]!.trim()]);
  }
  return declarations;
}

/** Follows `var(--x)` chains to a hex colour. Throws on an unknown name, a repeat declaration, a cycle or a non-colour. */
export function resolveColor(name: string, declarations: Map<string, string[]>): Rgb {
  const seen = new Set<string>();
  let current = name;
  for (;;) {
    if (seen.has(current)) throw new Error(`${name}: the var() chain loops at ${current}`);
    seen.add(current);
    const values = declarations.get(current);
    if (values === undefined) throw new Error(`${name}: ${current} is not declared`);
    if (values.length !== 1) throw new Error(`${current} is declared ${values.length} times`);
    const value = values[0]!;
    const reference = /^var\((--[\w-]+)\)$/.exec(value);
    if (reference === null) return parseHex(value);
    current = reference[1]!;
  }
}

/** The names of the semantic colour tokens: every `--color-*` declaration except the `initial` reset. */
export function semanticTokens(declarations: Map<string, string[]>): string[] {
  return [...declarations.keys()]
    .filter((name) => name.startsWith("--color-") && name !== "--color-*")
    .map((name) => name.slice("--color-".length));
}

/** A colour as `#rrggbb`, lowercase: the form tokens.css uses. */
export function formatHex([r, g, b]: Rgb): string {
  return `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * A ratio as shown to a person: cut to two decimals, never rounded up. A ratio of 4.499 must not read
 * "4.50:1" next to a minimum of 4.5, because the test compares the unrounded number and fails it.
 */
export function formatRatio(ratio: number): string {
  return `${(Math.floor(ratio * 100 + 1e-9) / 100).toFixed(2)}:1`;
}
