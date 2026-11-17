// @ts-check
// `authz:role-name` (ADR 0004 rule 1 and its "Required tests"; ADR 0007 rule 3; authorization foundation stop 1): code
// asks for a PERMISSION through `authorize`, never compares a ROLE. "Is this an admin?" is the question that drifts
// away from the matrix; "may this member do X?" is the one the matrix answers. The one file allowed to compare roles is
// the authorization module itself, packages/shared/src/authorization.ts, named by its exact path in eslint.config.js;
// test files are not checked (they are not handlers, and they assert on roles by design).
//
// A local rule with its own config block, like `boundary:relative-workspace` (note N121), not `no-restricted-syntax`:
// that rule's options are REPLACED by every later profile block, so a selector added once would silently vanish from
// the files of every profile that does not repeat it.
//
// What it flags, in every code file (the fixtures under tools/lint-fixtures prove each form):
// - a role name (a string literal or a template without expressions, exactly one of ROLE_NAMES) on either side of
//   ==, ===, != or !==, in a `case`, in `Object.is(...)`, as an argument of includes/indexOf/lastIndexOf/has, or as an
//   element of an array (or of `new Set([...])`) that such a method is called on;
// - a ROLE VALUE in the same places: an identifier or a property named `role` or ending in `Role` (`role`,
//   `membership.role`, `m["role"]`, `currentRole`), also as the `switch` discriminant. This catches the comparison
//   with a constant that holds a role name (`role === ADMIN`), which the literal check alone would miss. A role value
//   compared with `null` or `undefined` is not flagged: that asks whether there is a role, not which one.
// - `ROLES.includes(role)` is flagged too: validate a role with `roleSchema`, which is not a comparison.
//
// Known gaps (syntax cannot see them; the second guard for each is that permissions come only from `authorize`, whose
// matrix test pins every cell, and code review):
// - a role value under another name (`const r = membership.role; r === x`), or destructured and renamed;
// - a lookup keyed by role (`{ admin: true }[r]`), a regex (`/^admin$/.test(r)`), `startsWith`, string building;
// - a role name compared with something that is not a role (`kind === "member"`) IS flagged: reword it, as the design
//   rules ask (note N26: there is no inline exception).
// ROLE_NAMES must equal ROLES in packages/shared/src/roles.ts; tools/test/role-name-rule.test.ts compares them.

/** The membership roles of ADR 0004, most powerful first. */
export const ROLE_NAMES = Object.freeze(["owner", "admin", "member", "viewer"]);
const ROLE_NAME = new Set(ROLE_NAMES);

/** `role`, or a camelCase name ending in `Role` (`currentRole`, `newRole`). `parole` and `roles` are not. */
const ROLE_KEY = /^(?:role|[a-zA-Z0-9_$]*[a-z0-9_$]Role)$/;

const EQUALITY = new Set(["==", "===", "!=", "!=="]);
const MEMBERSHIP_METHODS = new Set(["includes", "indexOf", "lastIndexOf", "has"]);

/** The text of a string literal or a template literal without expressions, otherwise undefined. */
export function stringValue(/** @type {any} */ node) {
  if (!node) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

/** Drops the wrappers that do not change the value: `a?.b`, `a!`, `a as T`, `a satisfies T`, `<T>a`. */
function unwrap(/** @type {any} */ node) {
  let current = node;
  while (
    current &&
    (current.type === "ChainExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSTypeAssertion")
  ) {
    current = current.expression;
  }
  return current;
}

/** The name of a member's property, `a.b` or `a["b"]`, otherwise undefined. */
function propertyName(/** @type {any} */ member) {
  if (member?.type !== "MemberExpression") return undefined;
  if (!member.computed && member.property.type === "Identifier") return member.property.name;
  if (member.computed) return stringValue(member.property);
  return undefined;
}

export function isRoleName(/** @type {any} */ node) {
  const text = stringValue(unwrap(node));
  return text !== undefined && ROLE_NAME.has(text);
}

/** @param {string | undefined} name */
export function isRoleKey(name) {
  return name !== undefined && ROLE_KEY.test(name);
}

export function isRoleValue(/** @type {any} */ node) {
  const inner = unwrap(node);
  if (inner?.type === "Identifier") return isRoleKey(inner.name);
  return isRoleKey(propertyName(inner));
}

const isRoleOperand = (/** @type {any} */ node) => isRoleName(node) || isRoleValue(node);

/** `null` or `undefined`: comparing a role value with them asks whether there is one, not which one. */
function isNothing(/** @type {any} */ node) {
  const inner = unwrap(node);
  return (
    (inner?.type === "Literal" && inner.value === null && inner.raw === "null") ||
    (inner?.type === "Identifier" && inner.name === "undefined")
  );
}

/** A comparison of two operands that involves a role: a role name on either side, or a role value against anything
 * but null or undefined. */
function comparesRole(/** @type {any} */ a, /** @type {any} */ b) {
  if (isRoleName(a) || isRoleName(b)) return true;
  return (isRoleValue(a) && !isNothing(b)) || (isRoleValue(b) && !isNothing(a));
}

/** An array literal, or `new Set([...])`, holding a role name. */
function holdsRoleName(/** @type {any} */ node) {
  const inner = unwrap(node);
  if (inner?.type === "ArrayExpression") return inner.elements.some(isRoleName);
  if (inner?.type === "NewExpression" && inner.callee.type === "Identifier") {
    return holdsRoleName(inner.arguments[0]);
  }
  return false;
}

/** @type {import("eslint").Rule.RuleModule} */
export const noRoleCheck = {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      roleCheck:
        '[authz:role-name] Do not compare roles outside the authorization module (ADR 0004 rule 1). Ask for a permission instead: authorize(actor, "project:update:own", project), or one of the role-assignment rules (mayInvite, mayChangeRole, ...). The matrix in packages/shared/src/authorization.ts is the only place a role becomes a permission.',
    },
  },
  create(context) {
    /** @param {any} node */
    const report = (node) => context.report({ node, messageId: "roleCheck" });

    return {
      BinaryExpression(node) {
        if (EQUALITY.has(node.operator) && comparesRole(node.left, node.right)) report(node);
      },
      SwitchStatement(node) {
        if (isRoleValue(node.discriminant)) report(node.discriminant);
      },
      SwitchCase(node) {
        if (node.test && isRoleName(node.test)) report(node.test);
      },
      CallExpression(node) {
        const callee = unwrap(node.callee);
        if (callee?.type !== "MemberExpression") return;
        const method = propertyName(callee);
        if (
          method === "is" &&
          callee.object.type === "Identifier" &&
          callee.object.name === "Object" &&
          node.arguments.length === 2 &&
          comparesRole(node.arguments[0], node.arguments[1])
        ) {
          report(node);
          return;
        }
        if (method === undefined || !MEMBERSHIP_METHODS.has(method)) return;
        if (node.arguments.some(isRoleOperand) || holdsRoleName(callee.object)) report(node);
      },
    };
  },
};

export default {
  rules: { "no-role-check": noRoleCheck },
};
