import ts from "typescript";

// The landing row "A VerifiedContext lives for one request" (the owner's rule, note N139; authorization foundation stop 2).
// A context is proof of a membership AT THE MOMENT it was issued: the WeakSet of context.ts records identity, not state, so a
// context kept past its request would still open `withOrganization` after the member was removed. The hook puts it on the
// request (`request.organization`) and nothing may keep it longer. This scan reads each shipped file's syntax tree and reports
// the forms that keep it:
//
//   module-variable     a variable declared outside any function whose type or initializer names the type
//                       (`let current: VerifiedContext | null`, `const cache = new Map<string, VerifiedContext>()`);
//   class-field         a class property, or a constructor parameter property, whose type or initializer names it (an object
//                       outlives a request unless proved otherwise);
//   augmentation        a member that names it in a `declare module` interface other than FastifyRequest (on FastifyInstance
//                       it would live as long as the app, on a session as long as the session);
//   set-elsewhere       an assignment to `request.organization` outside the membership hook (only the hook sets it);
//   stored              `request.organization` (or `req.` / `this.request.`) assigned to a property, an element or a
//                       module-level variable, or passed to `.set`, `.add`, `.push`, `.unshift` or `.setItem`.
//
// The type is followed under every name the file gives it: an aliased import, a type alias that names it (to a fixpoint), a
// qualified name (`db.VerifiedContext`) and an import type. STATED LIMITS: a context captured by a closure that outlives the
// request (a timer, an event listener) is not seen, nor one stored under a value that is not named `request.organization`
// (`const c = request.organization; cache.set(k, c)`); the tests of stop 2 show the observable property instead: a removed
// member gets the 404 on the very next request.

export const TYPE_NAME = "VerifiedContext";
export const HOOK_FILE = "apps/api/src/organizations/membership-hook.ts";

export type LifetimeForm =
  "module-variable" | "class-field" | "augmentation" | "set-elsewhere" | "stored";

export interface LifetimeFinding {
  file: string;
  line: number;
  form: LifetimeForm;
}

const STORING_METHODS = new Set(["set", "add", "push", "unshift", "setItem"]);
const REQUEST_NAMES = new Set(["request", "req"]);

/** Every identifier name inside a node (types included: a qualified name's right side, an import type's qualifier). */
function identifiersIn(node: ts.Node, out = new Set<string>()): Set<string> {
  if (ts.isIdentifier(node)) out.add(node.text);
  node.forEachChild((child) => void identifiersIn(child, out));
  return out;
}

/** True inside a function body or a function's parameters (a scope that ends when the call returns). */
function insideFunction(node: ts.Node): boolean {
  for (let current = node.parent; current !== undefined; current = current.parent) {
    if (ts.isFunctionLike(current)) return true;
    if (ts.isClassLike(current)) return false;
  }
  return false;
}

/** `request.organization`, `req.organization` or `this.request.organization`. */
function isRequestOrganization(node: ts.Node): boolean {
  if (!ts.isPropertyAccessExpression(node) || node.name.text !== "organization") return false;
  const target = node.expression;
  if (ts.isIdentifier(target)) return REQUEST_NAMES.has(target.text);
  return (
    ts.isPropertyAccessExpression(target) &&
    target.expression.kind === ts.SyntaxKind.ThisKeyword &&
    REQUEST_NAMES.has(target.name.text)
  );
}

/** Drops `(x)`, `x as T`, `x!` and `x satisfies T`. */
function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

export function lifetimeFindings(file: string, source: string): LifetimeFinding[] {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const findings: LifetimeFinding[] = [];
  const add = (node: ts.Node, form: LifetimeForm) =>
    findings.push({
      file,
      line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
      form,
    });

  // The names of the type in this file.
  const names = new Set([TYPE_NAME]);
  const aliases: ts.TypeAliasDeclaration[] = [];
  const moduleVariables = new Set<string>();
  const visitNames = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === TYPE_NAME) {
      names.add(node.name.text);
    }
    if (ts.isTypeAliasDeclaration(node)) aliases.push(node);
    if (ts.isVariableDeclaration(node) && !insideFunction(node) && ts.isIdentifier(node.name)) {
      moduleVariables.add(node.name.text);
    }
    node.forEachChild(visitNames);
  };
  visitNames(sf);
  for (let grew = true; grew;) {
    grew = false;
    for (const alias of aliases) {
      if (names.has(alias.name.text)) continue;
      if ([...identifiersIn(alias.type)].some((name) => names.has(name))) {
        names.add(alias.name.text);
        grew = true;
      }
    }
  }
  const mentions = (node: ts.Node | undefined) =>
    node !== undefined && [...identifiersIn(node)].some((name) => names.has(name));

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && !insideFunction(node)) {
      if (mentions(node.type) || mentions(node.initializer)) add(node, "module-variable");
    }
    if (ts.isPropertyDeclaration(node) && (mentions(node.type) || mentions(node.initializer))) {
      add(node, "class-field");
    }
    if (
      ts.isParameter(node) &&
      ts.isConstructorDeclaration(node.parent) &&
      ts
        .getModifiers(node)
        ?.some((m) =>
          [
            ts.SyntaxKind.PrivateKeyword,
            ts.SyntaxKind.PublicKeyword,
            ts.SyntaxKind.ProtectedKeyword,
            ts.SyntaxKind.ReadonlyKeyword,
          ].includes(m.kind),
        ) &&
      mentions(node.type)
    ) {
      add(node, "class-field");
    }
    if (
      ts.isPropertySignature(node) &&
      ts.isInterfaceDeclaration(node.parent) &&
      node.parent.name.text !== "FastifyRequest" &&
      isInModuleAugmentation(node.parent) &&
      mentions(node.type)
    ) {
      add(node, "augmentation");
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = unwrap(node.left);
      const right = unwrap(node.right);
      if (isRequestOrganization(left) && file !== HOOK_FILE) {
        add(node, "set-elsewhere");
      } else if (
        isRequestOrganization(right) &&
        (ts.isPropertyAccessExpression(left) ||
          ts.isElementAccessExpression(left) ||
          (ts.isIdentifier(left) && moduleVariables.has(left.text)))
      ) {
        add(node, "stored");
      }
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      if (
        STORING_METHODS.has(node.expression.name.text) &&
        node.arguments.some((a) => isRequestOrganization(unwrap(a)))
      ) {
        add(node, "stored");
      }
    }
    node.forEachChild(visit);
  };
  visit(sf);
  return findings;
}

function isInModuleAugmentation(node: ts.Node): boolean {
  for (let current = node.parent; current !== undefined; current = current.parent) {
    if (ts.isModuleDeclaration(current) && ts.isStringLiteral(current.name)) return true;
  }
  return false;
}
