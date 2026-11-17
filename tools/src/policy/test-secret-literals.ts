import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

// CLAUDE.md rule 15 and note N225: a test must not hold a string that looks like a credential. GitGuardian found one in commit 06ae17e, passed
// positionally to a function named after passwords, so this reads the AST of every test and support file and looks at three shapes:
//   assignment: a password-like NAME given a string literal (`const adminPassword = "..."`, `{ password: "..." }`, `x.token = "..."`, a default);
//   container:  a literal inside an object or array held by such a name (`PASSWORDS = { admin: "..." }`, `tokens = ["..."]`);
//   argument:   a literal handed to a function with such a name (`checkPassword("...", hash)`).
// A template with a `${...}` part is built at run time and is not a literal.
//
// What it CANNOT see (a stated limit, note N225): a literal under an innocent name (`const value = "..."`; `login({ a: value })`), a credential inside a longer
// string (a `postgres://user:pw@host` URL held by a name like `URL`), a literal in an assertion (`expect(password).toBe("...")`), a value built from pieces
// (`"a" + "b"`), and any file that is not a test or support file. It is a rule about this repository's habits, not a secret scanner: it knows names, not entropy.

const SECRET_WORDS = new Set([
  "password",
  "passwords",
  "passwd",
  "passphrase",
  "pwd",
  "secret",
  "secrets",
  "token",
  "tokens",
  "credential",
  "credentials",
  "apikey",
]);

/** `key` alone is a map key, a React key or a limiter name, so it counts only behind one of these words. */
const KEY_QUALIFIERS = new Set([
  "api",
  "private",
  "signing",
  "encryption",
  "hmac",
  "access",
  "auth",
]);

/** A value this short looks like no credential to any scanner: the `"x"` and `"abc"` of the shape tests. */
export const MIN_LITERAL_LENGTH = 4;

/**
 * The allowlist: one entry per file and name, with the exact number of literals and the reason. A different number fails the test in either direction, so an
 * entry cannot go stale and cannot hide a new literal under a name already listed. A reason says why the value cannot be a credential; "old file" is not one.
 */
export const SECRET_LITERAL_ALLOWLIST: readonly AllowedSecretLiteral[] = [
  {
    file: "apps/web/test/design/contrast.test.ts",
    name: "token",
    count: 1,
    reason: "A design token: the name of a colour in tokens.css, not a credential.",
  },
  {
    file: "apps/web/test/design/palette.test.ts",
    name: "tokens",
    count: 1,
    reason: "Design tokens: CSS import lines of the palette test, not a credential.",
  },
  {
    file: "apps/web/test/design/scrim.test.ts",
    name: "token",
    count: 1,
    reason: "A design token: the name of a colour in tokens.css, not a credential.",
  },
  {
    file: "apps/web/test/spike/state-styling.test.ts",
    name: "tokensWith",
    count: 2,
    reason:
      "Replaces one Tailwind class by another in the design tokens; the arguments are class names.",
  },
  {
    file: "tools/test/design-css.test.ts",
    name: "TOKENS_FILE",
    count: 1,
    reason: "The repository path of the design tokens file.",
  },
  {
    file: "tools/test/lint-design.test.ts",
    name: "design:token-role",
    count: 3,
    reason: "A lint tag and the fixture files it applies to, in a table of lint expectations.",
  },
  {
    file: "packages/core/test/logger.test.ts",
    name: "token",
    count: 1,
    reason:
      "The redaction marker the logger writes, the expected output of the test; not an input.",
  },
  {
    file: "packages/core/test/mail-link.test.ts",
    name: "token",
    count: 1,
    reason:
      "A fixed sample of the characters URL encoding must escape, compared with its hand-written encoding; a generated value would not contain them.",
  },
  {
    file: "packages/core/test/password-secrets.test.ts",
    name: "PasswordBusyError",
    count: 2,
    reason:
      "The argument is the internal reason the gate refused (queue or timeout words), not a password.",
  },
  {
    file: "packages/db/test/api-auth-races.test.ts",
    name: "INVALID_TOKEN",
    count: 2,
    reason: "The public error code and message of the verification route, a response body.",
  },
  {
    file: "packages/db/test/api-auth-verify.test.ts",
    name: "INVALID_TOKEN",
    count: 2,
    reason: "The public error code and message of the verification route, a response body.",
  },
  {
    file: "packages/db/test/support/auth-flows.ts",
    name: "INVALID_TOKEN_BODY",
    count: 2,
    reason: "The public error code and message of the token routes (stop 5b), a response body.",
  },
  {
    file: "packages/db/test/api-auth-verify.test.ts",
    name: "issueToken",
    count: 1,
    reason: "The argument is the token purpose from the schema's enumeration.",
  },
  {
    file: "packages/db/test/auth-schema.test.ts",
    name: "newToken",
    count: 12,
    reason:
      "The argument is the token purpose from the schema's enumeration; the token itself is generated in the helper.",
  },
  {
    file: "packages/db/test/grants-manifest.test.ts",
    name: "auth_tokens",
    count: 5,
    reason: "Column names of the table, in the expected grants.",
  },
  {
    file: "packages/db/test/grants-manifest.test.ts",
    name: "user_credentials",
    count: 1,
    reason: "A column name of the table, in the expected grants.",
  },
  {
    file: "packages/db/test/scoped-layer.test.ts",
    name: "auth_tokens",
    count: 1,
    reason: "The property name of the data scope that serves this table.",
  },
  {
    file: "packages/db/test/scoped-layer.test.ts",
    name: "user_credentials",
    count: 1,
    reason: "The property name of the data scope that serves this table.",
  },
  {
    file: "packages/db/test/support/api-server.ts",
    name: "CREDENTIAL_VARIABLES",
    count: 3,
    reason:
      "The names of environment variables to strip from the child's environment, never their values.",
  },
  {
    file: "packages/db/test/support/email-worker.ts",
    name: "CREDENTIAL_VARIABLES",
    count: 3,
    reason:
      "The names of environment variables to strip from the child's environment, never their values.",
  },
  {
    file: "packages/db/test/support/ops-cli.ts",
    name: "CREDENTIAL_VARIABLES",
    count: 4,
    reason:
      "The names of environment variables to strip from the child's environment, never their values.",
  },
  {
    file: "packages/db/test/support/worker-process.ts",
    name: "CREDENTIAL_VARIABLES",
    count: 4,
    reason:
      "The names of environment variables to strip from the child's environment, never their values.",
  },
  {
    file: "tools/test/ci-workflow.test.ts",
    name: "CREDENTIAL_VARIABLES",
    count: 1,
    reason: "The name of an environment variable in the workflow, never its value.",
  },
];

export interface AllowedSecretLiteral {
  file: string;
  name: string;
  count: number;
  reason: string;
}

export interface SecretLiteral {
  file: string;
  line: number;
  name: string;
  kind: "assignment" | "container" | "argument";
}

const wordsOf = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word !== "")
    .map((word) => word.toLowerCase());

export function isSecretName(name: string): boolean {
  const words = wordsOf(name);
  return words.some(
    (word, index) =>
      SECRET_WORDS.has(word) || (word === "key" && KEY_QUALIFIERS.has(words[index - 1] ?? "")),
  );
}

const isLiteral = (node: ts.Node): node is ts.StringLiteralLike =>
  ts.isStringLiteralLike(node) && node.text.length >= MIN_LITERAL_LENGTH;

/** Looks through `(x)`, `x as T`, `x satisfies T`, `x!`, `a ? x : y` and `a ?? x` to the expressions that are the value. */
function valueNodes(node: ts.Expression): ts.Expression[] {
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
  ) {
    return valueNodes(node.expression);
  }
  if (ts.isConditionalExpression(node)) {
    return [...valueNodes(node.whenTrue), ...valueNodes(node.whenFalse)];
  }
  if (
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    return [...valueNodes(node.left), ...valueNodes(node.right)];
  }
  return [node];
}

/** Every literal inside an object or array value, however deep; a call or a function inside stops the descent (its result is not this literal). */
function literalsInside(node: ts.Expression): ts.StringLiteralLike[] {
  return valueNodes(node).flatMap((value) => {
    if (isLiteral(value)) return [value];
    if (ts.isArrayLiteralExpression(value)) {
      return value.elements.flatMap((element) =>
        ts.isSpreadElement(element) ? [] : literalsInside(element),
      );
    }
    if (ts.isObjectLiteralExpression(value)) {
      return value.properties.flatMap((property) =>
        ts.isPropertyAssignment(property) ? literalsInside(property.initializer) : [],
      );
    }
    return [];
  });
}

/** The name a declaration, property or assignment target goes by, when it has a plain one. */
function bindingName(node: ts.Node): string | undefined {
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return node.text;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isComputedPropertyName(node)) return bindingName(node.expression);
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) return bindingName(node.argumentExpression);
  return undefined;
}

export function secretLiterals(file: string, source: string): SecretLiteral[] {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const found: SecretLiteral[] = [];
  const report = (literal: ts.Node, name: string, how: SecretLiteral["kind"]) => {
    found.push({
      file,
      line: tree.getLineAndCharacterOfPosition(literal.getStart(tree)).line + 1,
      name,
      kind: how,
    });
  };
  const assigned = (name: string | undefined, value: ts.Expression | undefined) => {
    if (name === undefined || value === undefined || !isSecretName(name)) return;
    for (const literal of literalsInside(value)) {
      report(literal, name, valueNodes(value).includes(literal) ? "assignment" : "container");
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isParameter(node)) {
      assigned(bindingName(node.name), node.initializer);
    } else if (ts.isBindingElement(node)) {
      assigned(bindingName(node.name), node.initializer);
    } else if (ts.isPropertyAssignment(node)) {
      assigned(bindingName(node.name), node.initializer);
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      assigned(bindingName(node.left), node.right);
    } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = bindingName(node.expression);
      if (callee !== undefined && isSecretName(callee)) {
        for (const argument of node.arguments ?? []) {
          for (const value of valueNodes(argument)) {
            if (isLiteral(value)) report(value, callee, "argument");
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

/** A test or support file, repository-relative with forward slashes. Lint fixtures are samples of other rules and are read as source text only. */
export const isTestFile = (file: string): boolean =>
  /\.[cm]?[jt]sx?$/.test(file) &&
  !file.startsWith("tools/lint-fixtures/") &&
  !file.startsWith("tools/guard-fixtures/") &&
  (/(^|\/)(test|tests|__tests__)\//.test(file) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(file));

/** What the allowlist does not cover: literals with no entry, and entries whose number is not the number found. No value is ever part of the result. */
export function checkSecretLiterals(
  literals: readonly SecretLiteral[],
  allowlist: readonly AllowedSecretLiteral[] = SECRET_LITERAL_ALLOWLIST,
): {
  unlisted: SecretLiteral[];
  wrongCount: { file: string; name: string; expected: number; actual: number }[];
} {
  const actual = (entry: AllowedSecretLiteral): number =>
    literals.filter(({ file, name }) => file === entry.file && name === entry.name).length;
  return {
    unlisted: literals.filter(
      ({ file, name }) => !allowlist.some((e) => e.file === file && e.name === name),
    ),
    wrongCount: allowlist
      .filter((entry) => actual(entry) !== entry.count)
      .map(({ file, name, count }) => ({
        file,
        name,
        expected: count,
        actual: actual({ file, name, count, reason: "" }),
      })),
  };
}

const GENERATED_DIRS = new Set(["node_modules", "dist", "build", "coverage"]);

/** Every file below the three source roots, without `node_modules`, build output or dot-folders (a sibling test's scratch space lives in one). It needs no git, because the Linux check runs on a copy without `.git`. */
function listFiles(repoRoot: string, dir: string): string[] {
  return readdirSync(path.join(repoRoot, dir), { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory()) return [`${dir}/${entry.name}`];
    return GENERATED_DIRS.has(entry.name) || entry.name.startsWith(".")
      ? []
      : listFiles(repoRoot, `${dir}/${entry.name}`);
  });
}

/** Every file below `apps`, `packages` and `tools`, repository-relative with forward slashes (also read by the scan of server-wide views, note N277). */
export const listSourceFiles = (repoRoot: string): string[] =>
  ["apps", "packages", "tools"].flatMap((dir) => listFiles(repoRoot, dir));

export function scanSecretLiterals(repoRoot: string): {
  literals: SecretLiteral[];
  filesRead: number;
} {
  const files = listSourceFiles(repoRoot).filter(isTestFile);
  return {
    literals: files.flatMap((file) =>
      secretLiterals(file, readFileSync(path.join(repoRoot, file), "utf8")),
    ),
    filesRead: files.length,
  };
}
