// @ts-check
// `authz:verified-context-cast` (ADR 0011 rule 3 and its "Required tests"; decision D7, deferred to this step by note N120;
// authorization foundation stop 2): nothing may TELL the compiler that a value is a VerifiedContext. The type carries a brand,
// so a string or a hand-built object is a type error; a cast is the one way around the brand, and the runtime check in
// `withOrganization` (the module-private WeakSet of packages/db/src/context.ts) is then the only lock left. This rule closes the
// compile-time door everywhere but in the file that issues the contexts, packages/db/src/context.ts, named by its exact path in
// eslint.config.js; test files are not checked (the forgery tests cast on purpose, to prove the runtime refusal).
//
// A local rule with its own config block, like `authz:role-name` (note N300 (a)): `no-restricted-syntax` options are replaced
// by every later profile block, and a selector cannot follow an alias.
//
// What it flags, in every code file (the fixtures under tools/lint-fixtures prove each form):
// - `x as T`, `<T>x` and `x as unknown as T`, where T names the type anywhere inside it (`VerifiedContext | null`,
//   `Readonly<VerifiedContext>`, `VerifiedContext[]`);
// - a user-defined type guard or assertion: `(x): x is T` and `asserts x is T` (a guard is a cast written as a function);
// - the type under any name the file gives it: an aliased import (`import type { VerifiedContext as V }`), a type alias that
//   names it (`type Ctx = VerifiedContext`), a qualified name (`db.VerifiedContext`) and an import type
//   (`import("@saas/db").VerifiedContext`).
// Known gaps (the runtime WeakSet is the second guard for each): a generic helper that casts to its type parameter
// (`cast<VerifiedContext>(x)`), `JSON.parse` into a variable annotated with the type (an annotation is not a cast: the
// compiler refuses a plain object there, but not `any`), and an `any` flowing in from an untyped module.

//
// THE SAME RULE FOR THE JOB CONTEXT (exceptions-register row 24, orgs-and-invites stop 4a): `authz:job-context-cast` refuses a cast to
// `JobContext`, the organization-bound context of a tenant job, everywhere but packages/db/src/jobs/job-context.ts, the file that
// issues it. Two rules with two exemptions, not one rule that exempts both files: each issuer may cast only to its own type.

export const TYPE_NAME = "VerifiedContext";
export const JOB_TYPE_NAME = "JobContext";

/** Every identifier inside a type node, including the right side of a qualified name and an import type's qualifier. */
function namesIn(/** @type {any} */ node, /** @type {Set<string>} */ out = new Set()) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) namesIn(item, out);
    return out;
  }
  if (node.type === "Identifier") out.add(node.name);
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "loc" || key === "range") continue;
    if (value && typeof value === "object") namesIn(value, out);
  }
  return out;
}

/**
 * A rule that refuses a cast to one branded type.
 * @param {string} typeName
 * @param {string} message
 * @returns {import("eslint").Rule.RuleModule}
 */
function castRule(typeName, message) {
  return {
    meta: {
      type: "problem",
      schema: [],
      messages: { cast: message },
    },
    create(context) {
      /** The names this file gives the type: its own name, aliased imports and type aliases that name it. */
      const names = new Set([typeName]);
      /** @type {any[]} */
      const pending = [];
      const mentions = (/** @type {any} */ typeNode) => {
        for (const name of namesIn(typeNode)) if (names.has(name)) return true;
        return false;
      };
      const report = (/** @type {any} */ node) => context.report({ node, messageId: "cast" });

      return {
        ImportSpecifier(node) {
          const imported =
            node.imported.type === "Identifier" ? node.imported.name : node.imported.value;
          if (imported === typeName) names.add(node.local.name);
        },
        TSTypeAliasDeclaration(node) {
          // Resolved at the end of the file, so an alias declared after its use, or an alias of an alias, is still seen.
          pending.push(node);
        },
        TSAsExpression(node) {
          pending.push(node);
        },
        TSTypeAssertion(node) {
          pending.push(node);
        },
        TSTypePredicate(node) {
          pending.push(node);
        },
        "Program:exit"() {
          const aliases = pending.filter((node) => node.type === "TSTypeAliasDeclaration");
          for (let grew = true; grew;) {
            grew = false;
            for (const alias of aliases) {
              if (!names.has(alias.id.name) && mentions(alias.typeAnnotation)) {
                names.add(alias.id.name);
                grew = true;
              }
            }
          }
          for (const node of pending) {
            if (node.type === "TSTypeAliasDeclaration") continue;
            if (node.typeAnnotation && mentions(node.typeAnnotation)) report(node);
          }
        },
      };
    },
  };
}

/** @type {import("eslint").Rule.RuleModule} */
export const noVerifiedContextCast = castRule(
  TYPE_NAME,
  "[authz:verified-context-cast] Do not cast to VerifiedContext (ADR 0011 rule 3). Only verifyMembership, through the organization group's hook, issues one; take request.organization, or pass the context you were given.",
);

/** @type {import("eslint").Rule.RuleModule} */
export const noJobContextCast = castRule(
  JOB_TYPE_NAME,
  "[authz:job-context-cast] Do not cast to JobContext (exceptions-register row 24). Only the job layer issues one, after it finds the organization; a handler gets its tenant context from the worker.",
);

export default {
  rules: {
    "no-verified-context-cast": noVerifiedContextCast,
    "no-job-context-cast": noJobContextCast,
  },
};
