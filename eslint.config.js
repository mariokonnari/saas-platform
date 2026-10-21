// @ts-check
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

// ---------------------------------------------------------------------------------------------
// Boundary rules (ADR 0001 rule 7, ADR 0007 rule 1 and its apps/ops amendment) and the
// skipped-test rule (ADR 0008 rule 5).
//
// Only core ESLint rules are used, no plugin (assumption 19):
// - `no-restricted-imports` sees static imports, type-only imports (both forms), `export ... from`
//   and `import x = require()`.
// - `no-restricted-syntax` selectors cover what that rule cannot see: `import()`, `require()` and
//   `import("x").Type`.
// Every message starts with a [tag] that the meta-tests in tools/ assert on.
//
// Known gaps, with the second guard for each (the brief's "Guardrail landing table" lists them):
// - A computed specifier (`import(name)`), `createRequire(...)("pg")`, `module.require`, an alias of
//   `require`, `vi.importActual("pg")`, a path alias in a tsconfig or `package.json#imports`:
//   syntax cannot see them. Second guard: pnpm's strict resolution, because apps do not list the
//   driver as a dependency (assumption 18; proven once the driver is installed, in the spike).
// - A relative path that reaches into another workspace in a shape the patterns below do not match,
//   for example a sibling folder (`../ops/src/x.js`): text cannot tell it from a legitimate folder.
//   Second guard: `tsc -b`, but only for a workspace the importing project does NOT reference
//   (`rootDir: "src"` plus an explicit file list gives TS6059 and TS6307; shown for apps/api to
//   apps/ops and apps/worker to tools, in both shapes).
// - NOT guarded at all: a relative path into a workspace the project DOES reference, for example
//   apps/api to packages/shared or packages/db source. TypeScript accepts it as part of the
//   referenced project, and no rule here bans it, so it bypasses the package's `exports`. This
//   matters once the data layer exists (ADR 0001: the API must use only the public surface of
//   @saas/db). Decided: a general "no relative import across workspaces" rule is built, with fixtures, in the first sub-step of the data foundation, before any data-layer code.
// - `// eslint-disable` comments: `noInlineConfig` below makes them inert and ESLint warns about
//   each one, and `--max-warnings 0` turns the warning into a failure.
// ---------------------------------------------------------------------------------------------

// A path separator, written without "/" so the same source works inside an ESLint selector
// (esquery regexes cannot contain a slash). It matches "/" and "\", and it does not match "-",
// "." or "@", so `pg-boss` and `drizzle-orm-foo` are not mistaken for `pg` and `drizzle-orm`.
const SEP = "[^\\w.@-]";
// "../" repeated, then anything, then the named folder.
const REACH = `^(?:\\.\\.${SEP})+(?:.*${SEP})?`;

/** @typedef {{ tag: string, message: string, regex: string }} Boundary */

/** @type {Boundary} */
const DRIVER = {
  tag: "boundary:driver",
  message:
    "Only packages/db may import the database driver or ORM (ADR 0001 rule 7, ADR 0007 rule 1). Use the data layer's functions.",
  regex:
    `^(?:pg|postgres|drizzle-orm|drizzle-kit)(?:${SEP}|$)` +
    `|(?:^|${SEP})node_modules${SEP}(?:pg|postgres|drizzle-orm|drizzle-kit)(?:${SEP}|$)`,
};

/** @type {Boundary} */
const WEB_DB = {
  tag: "boundary:web-db",
  message:
    "apps/web may not import @saas/db (ADR 0007 rule 1). The browser app talks to the API and imports only @saas/shared.",
  regex: `^@saas${SEP}db(?:${SEP}|$)|${REACH}packages${SEP}db(?:${SEP}|$)`,
};

/** @type {Boundary} */
const OPS = {
  tag: "boundary:ops",
  message:
    "Nothing may import apps/ops (ADR 0007 amendment). It is a command-line app and is imported by nothing.",
  regex: `^@saas${SEP}ops(?:${SEP}|$)|${REACH}apps${SEP}ops(?:${SEP}|$)`,
};

/** @type {Boundary} */
const TOOLS = {
  tag: "boundary:tools",
  message:
    "Nothing may import tools/ (decision note N16). It holds the lint meta-tests and the skipped-test guard, no product code.",
  regex: `^@saas${SEP}tools(?:${SEP}|$)|${REACH}tools(?:${SEP}|$)`,
};

// The skipped-test rule, layer (a) of the guard. Layer (b) reads Vitest's JSON report (tools/).
const SKIP_NAMES = "^(?:only|skip|todo|skipIf|runIf)$";
const SKIP_MESSAGE =
  "[tests:no-skip] Skipped, todo, conditionally skipped and focused tests are not allowed (ADR 0008 rule 5). Fix the test or delete it.";
const SKIP_SELECTORS = [
  `MemberExpression[computed=false][property.name=/${SKIP_NAMES}/]`,
  `MemberExpression[computed=true][property.value=/${SKIP_NAMES}/]`,
  "Identifier[name=/^(?:xit|xtest|xdescribe|fit|fdescribe)$/]",
].map((selector) => ({ selector, message: SKIP_MESSAGE }));

/** @param {Boundary} boundary */
function importPattern({ tag, message, regex }) {
  return { regex, message: `[${tag}] ${message}` };
}

/** @param {Boundary} boundary */
function syntaxSelectors({ tag, message, regex }) {
  const text = `[${tag}] ${message}`;
  return [
    `ImportExpression[source.value=/${regex}/]`,
    `ImportExpression > TemplateLiteral[expressions.length=0][quasis.0.value.cooked=/${regex}/]`,
    `CallExpression[callee.name='require'][arguments.0.value=/${regex}/]`,
    `CallExpression[callee.name='require'] > TemplateLiteral[expressions.length=0][quasis.0.value.cooked=/${regex}/]`,
    `TSImportType[source.value=/${regex}/]`,
  ].map((selector) => ({ selector, message: text }));
}

/**
 * A rule's options are replaced, not merged, when two config blocks match one file. So every block
 * built here carries the complete list for the files it covers.
 * @param {Boundary[]} boundaries
 * @param {{ tests: boolean }} options
 */
function boundaryRules(boundaries, { tests }) {
  return {
    "no-restricted-imports": ["error", { patterns: boundaries.map(importPattern) }],
    "no-restricted-syntax": [
      "error",
      ...boundaries.flatMap(syntaxSelectors),
      ...(tests ? SKIP_SELECTORS : []),
    ],
  };
}

const CODE_FILES = ["**/*.{js,mjs,cjs,ts,tsx}"];
const TEST_FILES = ["**/*.test.{ts,tsx}", "**/test/**/*.{ts,tsx}"];

/** Who may import what. The first profile covers everything not matched by a later one. */
const PROFILES = [
  { name: "default", scope: null, boundaries: [DRIVER, OPS, TOOLS] },
  // packages/db is the only place that may import the driver and the ORM.
  { name: "packages-db", scope: "packages/db", boundaries: [OPS, TOOLS] },
  // apps/web may not import @saas/db. apps/ops may import db and shared, so it needs no extra rule.
  { name: "apps-web", scope: "apps/web", boundaries: [DRIVER, OPS, TOOLS, WEB_DB] },
];
const SCOPES = PROFILES.flatMap((profile) => (profile.scope ? [profile.scope] : []));

const boundaryBlocks = PROFILES.flatMap(({ name, scope, boundaries }) => [
  {
    name: `boundaries/${name}`,
    files: scope ? [`${scope}/**`] : CODE_FILES,
    rules: boundaryRules(boundaries, { tests: false }),
  },
  {
    name: `boundaries/${name}/tests`,
    files: scope ? TEST_FILES.map((glob) => glob.replace(/^\*\*\//, `${scope}/**/`)) : TEST_FILES,
    ignores: scope ? [] : SCOPES.map((other) => `${other}/**`),
    rules: boundaryRules(boundaries, { tests: true }),
  },
]);

export default defineConfig([
  {
    name: "ignores",
    ignores: [
      "**/dist/**",
      // apps/web: declaration-only output of tsc. Vite's own output goes to dist/.
      "**/build/**",
      "**/node_modules/**",
      "reports/**",
      // Fixtures contain deliberate violations. The meta-tests lint them through the Node API and
      // expect each one to fail, so the normal run must not see them.
      "tools/lint-fixtures/**",
      "tools/guard-fixtures/**",
      "tools/.tmp-guard/**",
    ],
  },
  js.configs.recommended,
  tseslint.configs.recommended,
  // `noInlineConfig` stays on (decision note N26): an eslint-disable comment does nothing. An
  // exception is a scoped block in this file with a reason and its exceptions-register row.
  {
    name: "linter-options",
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: "error" },
  },
  ...boundaryBlocks,
]);
