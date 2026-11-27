import ts from "typescript";
import { stripComments } from "./db-scoped-layer.js";

// Two guards of the plan's section 3 (authorization foundation stop 2; ADR 0004 rule 1): a role becomes a permission in ONE
// place, so nothing else may get its hands on either side of that translation.
//
//   role-read      `.role` (or `?.role`, `["role"]`) read in a shipped file of apps/<x>/src, except the organization group's
//                  hook, which hands the membership's role to the matrix. A handler that reads the role is one step from
//                  comparing it (the lint rule `authz:role-name` catches the comparison, this catches the read).
//   role-destructure  (orgs-and-invites stop 5, the owner's decision N365) a `role` taken out of an object by destructuring in a shipped file
//                  of apps/<x>/src outside the hook: `const { role } = x`, `const { role: r } = x`, a parameter `({ role }) =>` or
//                  `function f({ role })`, nested patterns and `for (const { role } of rows)` included. A destructuring would otherwise
//                  dodge the `.role` text scan. Read from the TypeScript syntax tree (an ObjectBindingPattern element whose property is
//                  `role`), so an object LITERAL `{ role: x }`, which builds a value, is not a finding.
//   matrix-name    the matrix, the reach table or their factories (`PERMISSION_MATRIX`, `ROLE_ASSIGNMENT`, `createAuthorizer`,
//                  `createHoldsAtSomeScope`, `createRoleAssignmentRules`) named in any shipped file but
//                  packages/shared/src/authorization.ts. The package entry does not export them (note N300); this also covers
//                  the files inside packages/shared, which could import them by a relative path.
//
// A text scan with the comments removed, like the other scans of this repository. STATED LIMITS: a role read under another
// property name, or through destructuring (`const { role } = membership`), is not a `.role` read; a name built at run time is
// not seen. The second guard for both is that permissions only come from `authorize`, whose test pins every cell.

export const ROLE_READ_ALLOWED: readonly string[] = [
  "apps/api/src/organizations/membership-hook.ts",
];
export const MATRIX_MODULE = "packages/shared/src/authorization.ts";
export const MATRIX_NAMES: readonly string[] = [
  "PERMISSION_MATRIX",
  "ROLE_ASSIGNMENT",
  "createAuthorizer",
  "createHoldsAtSomeScope",
  "createRoleAssignmentRules",
];

export interface ReachFinding {
  file: string;
  line: number;
  form: "role-read" | "role-destructure" | "matrix-name";
}

const ROLE_READ = /(?:(?<=[\w$)\]])\s*(?:\?\.|\.)\s*role(?![\w$])|\[\s*(["'`])role\1\s*\])/g;
const MATRIX_NAME = new RegExp(`(?<![\\w$])(?:${MATRIX_NAMES.join("|")})(?![\\w$])`, "g");

export function reachFindings(file: string, source: string): ReachFinding[] {
  const code = stripComments(source);
  const lineOf = (index: number) => code.slice(0, index).split("\n").length;
  const findings: ReachFinding[] = [];
  if (file.startsWith("apps/") && !ROLE_READ_ALLOWED.includes(file)) {
    for (const m of code.matchAll(ROLE_READ)) {
      findings.push({ file, line: lineOf(m.index), form: "role-read" });
    }
    for (const line of roleDestructurings(file, source)) {
      findings.push({ file, line, form: "role-destructure" });
    }
  }
  if (file !== MATRIX_MODULE) {
    for (const m of code.matchAll(MATRIX_NAME)) {
      findings.push({ file, line: lineOf(m.index), form: "matrix-name" });
    }
  }
  return findings;
}

/** The lines of every object binding pattern element that takes the property `role` (`{ role }`, `{ role: r }`, `{ role = x }`). */
export function roleDestructurings(file: string, source: string): number[] {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const lines: number[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = node.propertyName ?? node.name;
      const named =
        (ts.isIdentifier(key) ||
          ts.isStringLiteral(key) ||
          ts.isNoSubstitutionTemplateLiteral(key)) &&
        key.text === "role";
      if (named) lines.push(tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return lines;
}
