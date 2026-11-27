import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

// Auth stop 7a: no secret of the browser app is ever kept in browser storage or written to the console. The CSRF token, a verification
// token and a password live in memory only (apps/web/src/api/client.ts, apps/web/src/verify/fragment-token.ts). The simplest rule that
// guarantees it is that apps/web/src uses NO browser storage and NO console at all: any later need for one is then a visible decision
// (a change to this list), not a line nobody noticed. The web tests check the same thing at run time, after the whole journey.
//
// It reads the AST, so a word in a comment or a string is not a use. What it sees: an identifier or a property name (`localStorage`,
// `window.sessionStorage`, `indexedDB.open`, `caches`, `cookieStore`), `x.cookie` on anything, a bracket with a literal
// (`window["localStorage"]`, `document["cookie"]`), and `console` as an object (`console.log(...)`, `console["error"]`) or alone.
// What it CANNOT see: a name built at run time (`window["local" + "Storage"]`), a global reached through `globalThis` with a computed
// key, or a dependency's own code. It is a tripwire for our code, not a sandbox.
//
// ONE EXCEPTION (orgs-and-invites stop 6a, the owner's decision N373): the last-used organization, a convenience that is never authority
// (ADR 0011 rule 8). In EXACTLY the file LAST_USED_FILE, `localStorage` may be used, and only as
// `localStorage.getItem(LAST_ORGANIZATION_KEY)`, `.setItem(LAST_ORGANIZATION_KEY, value)` or `.removeItem(LAST_ORGANIZATION_KEY)`, where
// LAST_ORGANIZATION_KEY is declared once in that file as a `const` holding exactly LAST_USED_KEY. Anything else there is still a finding:
// another method (`clear`, `key`, `length`), another key or a key held in another name, `window.localStorage`, a bracket, an alias, and every
// other banned name (sessionStorage, console, ...). If the declaration is missing or holds another value, every use in the file is a
// finding. Widening it (another file, another key) is a change to these two constants, which is a visible decision.

export const BANNED_NAMES = [
  "localStorage",
  "sessionStorage",
  "indexedDB",
  "caches",
  "cookieStore",
  "cookie",
  "console",
] as const;

export interface StorageUse {
  file: string;
  line: number;
  name: string;
}

const banned = new Set<string>(BANNED_NAMES);

/** The one file allowed to use localStorage, and the one key it may use (the owner's decision N373). */
export const LAST_USED_FILE = "apps/web/src/organizations/last-used.ts";
export const LAST_USED_KEY = "saas.lastOrganization";
const KEY_NAME = "LAST_ORGANIZATION_KEY";
const ALLOWED_METHODS = new Set(["getItem", "setItem", "removeItem"]);

/** True when the file declares `const LAST_ORGANIZATION_KEY = "<LAST_USED_KEY>"` exactly once, and nothing else by that name. */
function declaresTheKey(sf: ts.SourceFile): boolean {
  let found = 0;
  let exact = true;
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === KEY_NAME
    ) {
      found += 1;
      const list = node.parent;
      const isConst = ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0;
      const init = node.initializer;
      if (
        !isConst ||
        init === undefined ||
        !ts.isStringLiteralLike(init) ||
        init.text !== LAST_USED_KEY
      ) {
        exact = false;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found === 1 && exact;
}

/** `localStorage.<getItem|setItem|removeItem>(LAST_ORGANIZATION_KEY, ...)`, with `node` the bare `localStorage`. */
function isAllowedKeyCall(node: ts.Identifier): boolean {
  const access = node.parent;
  if (!ts.isPropertyAccessExpression(access) || access.expression !== node) return false;
  if (!ALLOWED_METHODS.has(access.name.text)) return false;
  const call = access.parent;
  if (!ts.isCallExpression(call) || call.expression !== access) return false;
  const first = call.arguments[0];
  return first !== undefined && ts.isIdentifier(first) && first.text === KEY_NAME;
}

export function browserStorageUses(file: string, source: string): StorageUse[] {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const uses: StorageUse[] = [];
  const hit = (node: ts.Node, name: string) =>
    uses.push({ file, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, name });
  const exception = file === LAST_USED_FILE && declaresTheKey(sf);

  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && banned.has(node.text)) {
      const parent = node.parent;
      // `cookie` alone is an ordinary word (a variable, a parameter); only `x.cookie` is the document's cookie jar.
      const isProperty = ts.isPropertyAccessExpression(parent) && parent.name === node;
      // A key in an object literal, or an imported or declared name, is not the global.
      // (The NAME only: in `const c = console` the initializer is a use.)
      const isDeclaration =
        ((ts.isPropertyAssignment(parent) ||
          ts.isVariableDeclaration(parent) ||
          ts.isParameter(parent)) &&
          parent.name === node) ||
        ts.isImportSpecifier(parent);
      const allowed = exception && node.text === "localStorage" && isAllowedKeyCall(node);
      if (!isDeclaration && !allowed && (node.text !== "cookie" || isProperty))
        hit(node, node.text);
    }
    if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      banned.has(node.argumentExpression.text)
    ) {
      hit(node, node.argumentExpression.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return uses;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.d\.ts$/.test(entry.name) ? [full] : [];
  });
}

/** Every use in apps/web/src of the real tree. */
export function scanWebSource(repoRoot: string): { files: string[]; uses: StorageUse[] } {
  const root = path.join(repoRoot, "apps", "web", "src");
  const files = sourceFiles(root);
  const uses = files.flatMap((full) =>
    browserStorageUses(
      path.relative(repoRoot, full).split(path.sep).join("/"),
      readFileSync(full, "utf8"),
    ),
  );
  return { files, uses };
}
