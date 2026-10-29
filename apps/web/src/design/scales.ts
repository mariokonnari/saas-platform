import { parseDeclarations } from "./contrast.js";

// Readers for the scales on the /design page. They read tokens.css and utilities.css, so the page shows
// the real values and cannot drift from them. Pure functions, no DOM: test/design/design-data.test.ts.

export interface TypeStep {
  name: string;
  size: string;
  lineHeight: string;
  weight: string;
}

export interface Named {
  name: string;
  value: string;
}

const only = (declarations: Map<string, string[]>, name: string): string => {
  const values = declarations.get(name);
  if (values === undefined || values.length === 0) throw new Error(`${name} is not declared`);
  return values[0]!;
};

/** The type scale: caption, small and body from tokens.css, the three headings from their utilities. */
export function typeScale(tokens: string, utilities: string): TypeStep[] {
  const declarations = parseDeclarations(tokens);
  const body = ["caption", "small", "body"].map((name) => ({
    name,
    size: only(declarations, `--text-${name}`),
    lineHeight: only(declarations, `--text-${name}--line-height`),
    weight: `${only(declarations, "--font-weight-normal")} or ${only(declarations, "--font-weight-medium")}`,
  }));
  const headingWeight = only(declarations, "--weight-heading");
  const headings = ["heading-sm", "heading", "display"].map((name) => {
    const block = new RegExp(String.raw`@utility text-${name}\s*\{([^}]*)\}`).exec(utilities)?.[1];
    if (block === undefined) throw new Error(`utilities.css has no text-${name}`);
    const size = /font-size:\s*([^;]+);/.exec(block)?.[1];
    const lineHeight = /line-height:\s*([^;]+);/.exec(block)?.[1];
    if (size === undefined || lineHeight === undefined)
      throw new Error(`text-${name} is incomplete`);
    return { name, size, lineHeight, weight: headingWeight };
  });
  return [...body, ...headings];
}

/** Every `--<prefix>-<name>` declaration of tokens.css, in file order. */
function namespace(tokens: string, prefix: string): Named[] {
  return [...parseDeclarations(tokens)]
    .filter(([name]) => name.startsWith(`${prefix}-`) && !name.endsWith("*"))
    .map(([name, values]) => ({ name: name.slice(prefix.length + 1), value: values[0]! }));
}

export const spacingScale = (tokens: string): Named[] => namespace(tokens, "--spacing");
export const radii = (tokens: string): Named[] => namespace(tokens, "--radius");

/** The font stack, as written. */
export function fontStack(tokens: string): string {
  return only(parseDeclarations(tokens), "--font-sans").replace(/\s+/g, " ");
}
