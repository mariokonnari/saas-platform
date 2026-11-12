import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// ONE scrub (auth stop 7b). Verify and reset take their token out of the URL with the same code (src/verify/fragment-token.ts), called once
// by start.tsx before the router exists. A second copy for reset could drift from the first (run after the first render, keep the
// fragment in the history entry, push instead of replace) while every test of the first copy stayed green. So no other file of src may
// read a fragment from the address bar or rewrite it: the scan below reads every source file, with comments removed, and allows those
// operations in fragment-token.ts only.
//
// What it sees: `replaceState`, `pushState`, a `hashchange` listener, and any statement that names `location` and `hash` together
// (`location.hash`, `window.location.hash`, `const { hash } = window.location`). What it cannot see: a name built at run time, or the
// router's own navigation (react-router may change the URL, and it never adds a fragment the app did not have).

const SRC = path.join(import.meta.dirname, "../../src");
const ALLOWED = "verify/fragment-token.ts";

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

const withoutComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

/** The statements of a source that touch the address bar's fragment or history entry. */
function scrubOperations(source: string): string[] {
  const code = withoutComments(source);
  const found: string[] = [];
  for (const statement of code.split(/[;\n]/)) {
    if (/\b(replaceState|pushState)\b/.test(statement)) found.push(statement.trim());
    else if (/\bhashchange\b/.test(statement)) found.push(statement.trim());
    else if (/\blocation\b/.test(statement) && /\bhash\b/.test(statement))
      found.push(statement.trim());
  }
  return found;
}

const relative = (file: string) => path.relative(SRC, file).split(path.sep).join("/");

describe("one scrub: only fragment-token.ts reads a fragment or rewrites the URL", () => {
  const files = sourceFiles(SRC);

  it("reads the real tree (it found the source files and the allowed one)", () => {
    expect(files.length).toBeGreaterThan(20);
    expect(files.map(relative)).toContain(ALLOWED);
  });

  it("no other file of src touches the fragment or the history entry", () => {
    const offenders = files
      .filter((file) => relative(file) !== ALLOWED)
      .flatMap((file) =>
        scrubOperations(readFileSync(file, "utf8")).map((op) => `${relative(file)}: ${op}`),
      );
    expect(offenders).toEqual([]);
  });

  it("control: the allowed file is seen doing exactly that (the scan is not blind)", () => {
    const ops = scrubOperations(readFileSync(path.join(SRC, ALLOWED), "utf8"));
    expect(ops.some((op) => op.includes("replaceState"))).toBe(true);
    expect(ops.some((op) => op.includes("hashchange"))).toBe(true);
    expect(ops.some((op) => op.includes("location") && op.includes("hash"))).toBe(true);
  });

  it("control: each form of a copied scrub is reported", () => {
    const copies = [
      'const token = new URLSearchParams(window.location.hash.slice(1)).get("token");',
      'window.history.replaceState(null, "", "/reset");',
      'history.pushState({}, "", location.pathname);',
      'window.addEventListener("hashchange", read);',
      "const { pathname, hash } = window.location;",
    ];
    for (const copy of copies) expect(scrubOperations(copy)).toHaveLength(1);
  });

  it("control: a parsed URL's hash and the words in a comment are not reported", () => {
    expect(scrubOperations("return `${url.pathname}${url.search}${url.hash}`;")).toEqual([]);
    expect(scrubOperations("// history.replaceState and location.hash are explained here")).toEqual(
      [],
    );
    expect(scrubOperations("/* window.location.hash */ const x = 1;")).toEqual([]);
  });
});
