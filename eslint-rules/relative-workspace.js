// @ts-check
// `boundary:relative-workspace` (decision note N18, data foundation sub-step 1): a relative import may not
// reach into a DIFFERENT workspace. A workspace is `apps/<name>`, `packages/<name>` or `tools`. Reaching
// into another one by a relative path bypasses that package's `exports` (TypeScript accepts it when the
// project references the other one), so the only way across is the package name, which pnpm resolves.
//
// Pure path arithmetic, no file system and no plugin: it works on the virtual paths the fixtures are
// linted under, and it only knows the folder layout of this repository. Files of the repository root
// (`vitest.base.ts`, `eslint.config.js`) are not in any workspace, so a workspace may import them
// (every `vitest.config.ts` does) and the rule never flags that.
//
// Known gaps, none of them reachable by syntax: a computed specifier, `createRequire`, `vi.importActual`,
// `new URL("../x", import.meta.url)`, a path alias. Second guards: pnpm's strict resolution for the
// driver (tools/test/driver-resolution.test.ts) and `tsc -b` for a workspace the project does not reference.

import path from "node:path";

/** `apps/<name>`, `packages/<name>` or `tools`, as a whole path segment (`apps/node_modules` is not a
 * workspace). Case-insensitive on purpose: on Windows `../../API/src/x` is the same folder as `../../api/src/x`. */
const WORKSPACE = /^(?:(?:apps|packages)\/(?!node_modules(?:\/|$))[^/]+|tools)(?=\/|$)/i;

/** `./x`, `../x`, `.`, `..`, and the backslash spellings of them. Anything else is a package name. */
const RELATIVE = /^\.{1,2}(?:[\\/]|$)/;

/** @param {string} specifier */
export function isRelativeSpecifier(specifier) {
  return RELATIVE.test(specifier);
}

/**
 * The workspace a repository-relative posix path lives in, lowercased, or null for a file of the root.
 * @param {string} repoPath
 * @returns {string | null}
 */
export function workspaceOf(repoPath) {
  const match = WORKSPACE.exec(repoPath);
  return match ? match[0].toLowerCase() : null;
}

/**
 * Where a relative `specifier`, written in `fromFile`, lands: another workspace, or outside the
 * repository. Null when it stays in its own workspace or reaches a root file, and for a package name.
 * @param {string} fromFile a path relative to the repository root, any separator
 * @param {string} specifier
 * @returns {{ from: string | null, target: string } | null}
 */
export function crossing(fromFile, specifier) {
  if (!isRelativeSpecifier(specifier)) return null;
  const from = fromFile.split("\\").join("/");
  const target = path.posix.normalize(
    path.posix.join(path.posix.dirname(from), specifier.split("\\").join("/")),
  );
  const fromWorkspace = workspaceOf(from);
  if (target === ".." || target.startsWith("../")) return { from: fromWorkspace, target };
  const targetWorkspace = workspaceOf(target);
  if (targetWorkspace === null || targetWorkspace === fromWorkspace) return null;
  return { from: fromWorkspace, target };
}

/** The text of a string literal or a template literal without expressions, otherwise undefined. */
function specifierText(/** @type {any} */ node) {
  if (!node) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

/** @type {import("eslint").Rule.RuleModule} */
export const noCrossWorkspaceRelativeImport = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      crossing:
        "[boundary:relative-workspace] A relative import may not reach into another workspace ({{ where }}). Import it by its package name (for example @saas/shared) so the package's `exports` is the only way in (decision note N18).",
    },
  },
  create(context) {
    const relative = path.relative(context.cwd, context.filename).split(path.sep).join("/");
    // A file outside the repository (a scratch lint of a string) has no place to compare against.
    if (relative === "" || relative.startsWith("../") || path.isAbsolute(relative)) return {};

    /** @param {any} node the node that holds the specifier */
    function check(node) {
      const specifier = specifierText(node);
      if (specifier === undefined) return;
      const found = crossing(relative, specifier);
      if (found === null) return;
      const where = found.target.startsWith("..")
        ? `it leaves the repository`
        : `${found.from ?? "the repository root"} to ${found.target}`;
      context.report({ node, messageId: "crossing", data: { where } });
    }

    return {
      ImportDeclaration: (node) => check(node.source),
      ExportAllDeclaration: (node) => check(node.source),
      ExportNamedDeclaration: (node) => check(node.source),
      ImportExpression: (node) => check(node.source),
      CallExpression(node) {
        if (node.callee.type === "Identifier" && node.callee.name === "require") {
          check(node.arguments[0]);
        }
      },
      // `import x = require("..")` and `import("..").T`: typescript-eslint node types that ESLint's own
      // visitor keys know by name.
      TSImportEqualsDeclaration(/** @type {any} */ node) {
        if (node.moduleReference?.type === "TSExternalModuleReference") {
          check(node.moduleReference.expression);
        }
      },
      TSImportType(/** @type {any} */ node) {
        check(node.source ?? node.argument?.literal);
      },
    };
  },
};

export default {
  rules: { "no-cross-workspace-relative-import": noCrossWorkspaceRelativeImport },
};
