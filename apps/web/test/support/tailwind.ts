import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { compile } from "tailwindcss";

// Compiles a stylesheet with Tailwind's own compiler, for the tests that ask "does this class make a rule,
// and what does the rule select?". Node only: no DOM.

const require = createRequire(import.meta.url);
// import.meta.dirname, not new URL(...): under jsdom the global URL is jsdom's class, which fileURLToPath rejects.
export const stylesDir = path.join(import.meta.dirname, "../../src/styles/");
export const readStyle = (file: string) => readFileSync(path.join(stylesDir, file), "utf8");
export const indexCss = readStyle("index.css");

/** Compiles a stylesheet whose relative imports resolve in src/styles and `tailwindcss/...` in node_modules. */
export async function compileCss(css: string, classes: readonly string[]): Promise<string> {
  const compiler = await compile(css, {
    base: stylesDir,
    loadStylesheet: async (id, base) => {
      const file = id.startsWith("tailwindcss")
        ? require.resolve(id.endsWith(".css") ? id : `${id}/index.css`)
        : path.resolve(base, id);
      return { path: file, base: path.dirname(file), content: readFileSync(file, "utf8") };
    },
  });
  return compiler.build([...classes]);
}

/** Tailwind writes `hover:bg-text/6` as `.hover\:bg-text\/6`; this is the form that appears in the output. */
function inCss(name: string): string {
  return name.replace(/[^\w-]/g, (character) => `\\${character}`);
}

/** The CSS text of the one rule that a class makes, or null when it makes none. */
export function ruleOf(output: string, name: string): string | null {
  const start = output.search(
    new RegExp(`\\.${inCss(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`),
  );
  if (start === -1) return null;
  let depth = 0;
  for (let index = output.indexOf("{", start); index < output.length; index++) {
    if (output[index] === "{") depth++;
    if (output[index] === "}" && --depth === 0) return output.slice(start, index + 1);
  }
  return null;
}

/** Which of these classes make a rule. */
export async function generated(css: string, classes: string[]): Promise<Set<string>> {
  const output = await compileCss(css, classes);
  return new Set(classes.filter((name) => ruleOf(output, name) !== null));
}
