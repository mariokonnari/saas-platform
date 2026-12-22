// @ts-check
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import tseslint from "typescript-eslint";
import relativeWorkspace from "./eslint-rules/relative-workspace.js";
import roleName from "./eslint-rules/role-name.js";
import verifiedContextCast from "./eslint-rules/verified-context-cast.js";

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
// - A relative path into another workspace is banned by `boundary:relative-workspace` (note N18, built in
//   the data foundation): see eslint-rules/relative-workspace.js. It resolves the specifier against the
//   importing file and fails when the target is in a different workspace (apps/<x>, packages/<x>, tools),
//   whatever the shape, including a sibling folder (`../ops/src/x.js`). Files of the repository root stay
//   legal. TypeScript accepts such a path for a workspace the project references, so `tsc -b` was never a
//   guard for those; for a workspace it does not reference it still is (TS6059 and TS6307). What syntax
//   cannot see (a computed specifier, `new URL(..., import.meta.url)`) keeps the second guards: pnpm's
//   strict resolution for the driver (assumption 18).
// - `// eslint-disable` comments: `noInlineConfig` below makes them inert and ESLint warns about
//   each one, and `--max-warnings 0` turns the warning into a failure.
//
// The design rules (ADR 0009, assumptions 28 and 29) are in the "Design rules" section below. They read
// string literals and the JSX `style` attribute under apps/web/src only. Core ESLint does not parse CSS
// and cannot tell a class list from any other string; what it cannot see is listed there, and
// tools/test/design-css.test.ts covers the stylesheets.
//
// Raw SQL and the public surface of @saas/db (decision note N71):
// - `boundary:db-deep`: @saas/db has exactly two entries, `@saas/db` and `@saas/db/ops` (ADR 0007 amendment of
//   2026-11-02); any other subpath is banned. Its relative-path branch was replaced by
//   `boundary:relative-workspace` (data foundation, note N18).
// - `boundary:db-ops`: `@saas/db/ops` (migrate, bootstrap, the pg-boss schema) is for apps/ops only. Every other
//   profile bans it, and apps/web bans all of @saas/db.
// - `boundary:pgboss`: `pg-boss` is imported only inside packages/db (ADR 0005 amendment of 2026-11-02, note N145).
// - `boundary:nodemailer`: `nodemailer` is imported only inside packages/core/src/mail (jobs-and-email sub-step 6, decision D5,
//   note N147). Its address parser and its file and URL reading have a long advisory history (note N179), so one folder
//   wraps it behind the `Mailer` interface and nothing else sees it.
// - `boundary:core-isolation` and `boundary:core-users` (ADR 0007 amendment of 2026-11-02, note N145): packages/core is
//   server-side infrastructure only, so it imports nothing from packages/db or from an app; and only the server apps may
//   import it (not apps/web, packages/shared, packages/db or tools).
// - `server:static-log-messages`: in apps/api, apps/worker and packages/core a log call (trace, debug, info, warn, error,
//   fatal) whose message is a template literal with expressions or a concatenation is an error: the variable parts go in
//   the fields object, where redaction sees them by key name (notes N29 and N162). What it cannot see: a message built
//   elsewhere and passed as a variable, a conditional or a function call that returns one, and the messages a library
//   writes itself (Fastify's, pino's).
// - `server:no-console`: no `console.log` and its relatives in apps/api, apps/worker and packages/core (the logger is the
//   one way to write a line). `console.error` stays legal for the one case where no logger exists yet: the environment
//   failure in main.ts, before the level is known.
//   It closed exceptions-register row #18 (`createJobs` returned a PgBoss, whose `getDb().executeSql` runs raw SQL):
//   the facade is the only way an app reaches the queue, and a surface test fails if a pg-boss type is exported.
// - `server:no-child-logger` (auth stop 3, notes N188 and N206): in apps/api, `.child(` on anything named `log` (request.log,
//   app.log), `childLoggerFactory` and `setChildLoggerFactory` are errors. By name: a destructured alias is not seen.
// - `auth:sensitive-callers` (auth stop 3, notes N195 and N206): in apps/api/src outside apps/api/src/auth, and in apps/worker,
//   a reference to `sessions.create`, `credentials.set`, `authTokens.issue`, `authTokens.consume` or `users.markEmailVerified`
//   is an error; so is `invitations.storeTokenHash` (orgs-and-invites stop 4a, the owner's decision N355), in the auth module too: only
//   the worker's token file may write an invitation's hash. By name: a destructured alias is not seen; a scan in tools/ lists the callers found in the real tree.
// - Inside packages/db/src: `boundary:raw-sql` (`sql` from drizzle-orm, `new SQL()`), `boundary:connection`
//   (`pg`) and `boundary:raw-call` (`.execute()`, `.query()`, `.$client`). The last is name-based: there
//   is no type information (note N23), so a renamed method escapes it. Each file that legitimately needs
//   one of them has its own block at the bottom (DB_EXCEPTIONS), with a reason and a register row.
// - The tests under packages/db are outside this scope on purpose (note N71).
// - What no rule here can see: a function in packages/db that returns a connection or an SQL object
//   to an app. That is the job of tools/test/db-public-surface.test.ts, which reads the types.
// ---------------------------------------------------------------------------------------------

// A path separator, written without "/" so the same source works inside an ESLint selector
// (esquery regexes cannot contain a slash). It matches "/" and "\", and it does not match "-",
// "." or "@", so `pg-boss` and `drizzle-orm-foo` are not mistaken for `pg` and `drizzle-orm`.
const SEP = "[^\\w.@-]";
// "../" repeated, then anything, then the named folder.
const REACH = `^(?:\\.\\.${SEP})+(?:.*${SEP})?`;

/**
 * `regex` bans a module path. With `importNames` it bans only those names from it (and then the forms
 * that cannot be checked by name, `import()` and `require()`, ban the whole module). `selectors` are
 * extra `no-restricted-syntax` selectors, for a boundary that is about syntax and not about a module.
 * @typedef {{ tag: string, message: string, regex?: string, importNames?: string[], selectors?: string[] }} Boundary
 */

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

/** @type {Boundary} */
const DB_DEEP = {
  tag: "boundary:db-deep",
  message:
    "Import @saas/db only through its two entries, @saas/db and @saas/db/ops, never another subpath or a path into its node_modules folder (ADR 0001 rule 7, ADR 0007 rule 1 and its amendment of 2026-11-02). A deep import bypasses the package's `exports`. A relative path into packages/db is banned by boundary:relative-workspace.",
  // The lookahead lets exactly `@saas/db/ops` through (it is judged by DB_OPS); `ops/`, `ops.js` and `OPS` are deep.
  regex: `^@saas${SEP}db${SEP}(?!ops$)` + `|(?:^|${SEP})node_modules${SEP}@saas${SEP}db${SEP}`,
};

/** @type {Boundary} */
const DB_OPS = {
  tag: "boundary:db-ops",
  message:
    "@saas/db/ops (migrate, bootstrap, the pg-boss schema and queue creation) is for apps/ops only (ADR 0007 amendment of 2026-11-02). The API and the worker hold the runtime role and import @saas/db.",
  regex: `^@saas${SEP}db${SEP}ops$`,
};

/** @type {Boundary} */
const PGBOSS = {
  tag: "boundary:pgboss",
  message:
    "Only packages/db may import pg-boss (ADR 0005 amendment of 2026-11-02, note N145). Its PgBoss object can run raw SQL (getDb().executeSql), so an app uses the facade: scope.jobs.enqueue and createJobWorker from @saas/db.",
  regex: `^pg-boss(?:${SEP}|$)` + `|(?:^|${SEP})node_modules${SEP}pg-boss(?:${SEP}|$)`,
};

/** @type {Boundary} */
const NODEMAILER = {
  tag: "boundary:nodemailer",
  message:
    "Only packages/core/src/mail may import nodemailer (decision D5, note N147). Its address parsing and its file and URL reading have a long advisory history, so every other file uses the Mailer interface of @saas/core.",
  regex: `^nodemailer(?:${SEP}|$)` + `|(?:^|${SEP})node_modules${SEP}nodemailer(?:${SEP}|$)`,
};

/** @type {Boundary} */
const CORE_ISOLATION = {
  tag: "boundary:core-isolation",
  message:
    "packages/core is server-side infrastructure only (logging, shutdown, mail) and imports nothing from packages/db or from an app (ADR 0007 amendment of 2026-11-02, note N145). Domain logic does not belong in it.",
  regex:
    `^@saas${SEP}(?:db|api|worker|ops|web)(?:${SEP}|$)` +
    `|(?:^|${SEP})node_modules${SEP}@saas${SEP}(?:db|api|worker|ops|web)(?:${SEP}|$)`,
};

/** @type {Boundary} */
const CORE_USERS = {
  tag: "boundary:core-users",
  message:
    "@saas/core is for the server apps (apps/api, apps/worker, apps/ops) only (ADR 0007 amendment of 2026-11-02, note N145). The browser app, packages/shared, packages/db and tools do not import it: it would bring server code into the browser bundle or make the persistence layer depend on logging.",
  regex: `^@saas${SEP}core(?:${SEP}|$)|(?:^|${SEP})node_modules${SEP}@saas${SEP}core(?:${SEP}|$)`,
};

const CONSOLE_METHODS = "^(?:log|info|debug|warn|trace|dir|table)$";

/** @type {Boundary} */
const NO_CONSOLE = {
  tag: "server:no-console",
  message:
    "No console.log (or info, debug, warn, trace, dir, table) in server code: write a line with the logger from @saas/core, which redacts. console.error is allowed only for the environment failure in main.ts, before a logger exists.",
  selectors: [
    `MemberExpression[computed=false][object.name='console'][property.name=/${CONSOLE_METHODS}/]`,
    `MemberExpression[computed=true][object.name='console'][property.value=/${CONSOLE_METHODS}/]`,
  ],
};

const LOG_LEVELS = "^(?:trace|debug|info|warn|error|fatal)$";
const LOG_CALL = `CallExpression[callee.type='MemberExpression'][callee.computed=false][callee.property.name=/${LOG_LEVELS}/]`;
const LOG_CALL_COMPUTED = `CallExpression[callee.type='MemberExpression'][callee.computed=true][callee.property.value=/${LOG_LEVELS}/]`;

/** @type {Boundary} */
const STATIC_LOG_MESSAGES = {
  tag: "server:static-log-messages",
  message:
    'A log message is a fixed string. Put the variable parts in the fields object, where redaction can see them by key name: log.info({ userId }, "email sent"), not log.info(`email sent to ${id}`) and not "email sent to " + id. A value inside a message string is written as it is (notes N29 and N162).',
  selectors: [
    `${LOG_CALL} > TemplateLiteral[expressions.length>0]`,
    `${LOG_CALL} > BinaryExpression[operator='+']`,
    `${LOG_CALL_COMPUTED} > TemplateLiteral[expressions.length>0]`,
    `${LOG_CALL_COMPUTED} > BinaryExpression[operator='+']`,
  ],
};

/**
 * Selectors for `X.<outer>.<inner>` in the four spellings of a dot or a bracket on each side (`a.log.child`, `a["log"].child`,
 * `a.log["child"]`, `a["log"]["child"]`). A reference is flagged, not only a call, so `const f = a.log.child` is caught too.
 * By NAME only: ESLint has no types here. A destructured alias (`const { log } = request; log.child()`), `const l = request.log`
 * and a call through a variable are not seen (stated limit, notes N188 and N206).
 * @param {string} outer
 * @param {string} inner
 */
function memberPairSelectors(outer, inner) {
  return [false, true].flatMap((innerComputed) =>
    [false, true].map((outerComputed) => {
      const innerKey = innerComputed ? `value='${inner}'` : `name='${inner}'`;
      const outerKey = outerComputed ? `value='${outer}'` : `name='${outer}'`;
      return `MemberExpression[computed=${innerComputed}][property.${innerKey}][object.type='MemberExpression'][object.computed=${outerComputed}][object.property.${outerKey}]`;
    }),
  );
}

/** @type {Boundary} */
const NO_CHILD_LOGGER = {
  tag: "server:no-child-logger",
  message:
    "No child logger in apps/api: .child( on request.log or app.log is banned (note N188). A child logger carries bindings that the redaction walk does not see by key name, and Fastify's per-request child is the one the redaction tests prove. Put the variable parts in the fields object of each call.",
  selectors: [
    ...memberPairSelectors("log", "child"),
    "Property[key.name='childLoggerFactory']",
    "CallExpression[callee.type='MemberExpression'][callee.property.name='setChildLoggerFactory']",
  ],
};

/** The data functions that only the API's auth module may call (landing row of stop 1b, note N195; `replaceIfUnchanged` stop 5b, note N226). */
const SENSITIVE_FUNCTIONS = [
  ["sessions", "create"],
  ["credentials", "set"],
  ["credentials", "replaceIfUnchanged"],
  ["authTokens", "issue"],
  ["authTokens", "consume"],
  ["users", "markEmailVerified"],
  // The invitation token's hash (orgs-and-invites stop 4a, the owner's decision N355): only apps/worker/src/email-tokens.ts may write it.
  ["invitations", "storeTokenHash"],
];

/** @type {Boundary} */
const AUTH_ONLY_CALLERS = {
  tag: "auth:sensitive-callers",
  message:
    "Only the API's auth module (apps/api/src/auth) may use sessions.create, credentials.set, credentials.replaceIfUnchanged, authTokens.issue, authTokens.consume and users.markEmailVerified (notes N195, N206 and N226), and only apps/worker/src/email-tokens.ts may use invitations.storeTokenHash (N355). Each is an account takeover when reached from the wrong place. This check is by name only: a destructured alias or a variable holding the function is not seen.",
  selectors: SENSITIVE_FUNCTIONS.flatMap(([outer, inner]) => memberPairSelectors(outer, inner)),
};

/**
 * The same rule for the ONE worker file that may call `authTokens.issue` (the owner's decisions, notes N221 and N226) and
 * `invitations.storeTokenHash` (N355): the others stay banned.
 */
const AUTH_ONLY_CALLERS_EXCEPT_ISSUE = {
  ...AUTH_ONLY_CALLERS,
  selectors: SENSITIVE_FUNCTIONS.filter(
    ([outer, inner]) =>
      !(outer === "authTokens" && inner === "issue") &&
      !(outer === "invitations" && inner === "storeTokenHash"),
  ).flatMap(([outer, inner]) => memberPairSelectors(outer, inner)),
};

/** The API's auth module may use the auth functions, but not the invitation token's hash (N355): that is the worker's token file alone. */
const INVITATION_HASH_NOT_IN_AUTH = {
  ...AUTH_ONLY_CALLERS,
  selectors: memberPairSelectors("invitations", "storeTokenHash"),
};

/** @type {Boundary} */
const RAW_SQL = {
  tag: "boundary:raw-sql",
  message:
    "No raw SQL in packages/db/src outside the registered modules (note N71, exceptions register). Use the query builder and the scoping helpers. `sql` from drizzle-orm, `new SQL()`, and import() or require() of drizzle-orm are banned here.",
  regex: `^drizzle-orm(?:${SEP}|$)`,
  importNames: ["sql"],
  selectors: ["NewExpression[callee.name='SQL']"],
};

/** @type {Boundary} */
const DB_CONNECTION = {
  tag: "boundary:connection",
  message:
    "No database connection primitives (pg, postgres) in packages/db/src outside the registered modules (note N71, exceptions register).",
  regex:
    `^(?:pg|postgres)(?:${SEP}|$)` + `|(?:^|${SEP})node_modules${SEP}(?:pg|postgres)(?:${SEP}|$)`,
};

/** @type {Boundary} */
const RAW_CALL = {
  tag: "boundary:raw-call",
  message:
    "No .execute(), .query() or .$client in packages/db/src outside the registered modules (note N71, exceptions register). They run SQL text or expose the connection. This check is by name only, without types.",
  selectors: [
    "CallExpression[callee.computed=false][callee.property.name=/^(?:execute|query)$/]",
    "CallExpression[callee.computed=true][callee.property.value=/^(?:execute|query)$/]",
    "MemberExpression[computed=false][property.name='$client']",
    "MemberExpression[computed=true][property.value='$client']",
  ],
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

/** @param {Boundary & { regex: string }} boundary */
function importPattern({ tag, message, regex, importNames }) {
  return { regex, ...(importNames ? { importNames } : {}), message: `[${tag}] ${message}` };
}

/** @param {Boundary} boundary */
function syntaxSelectors({ tag, message, regex, importNames, selectors = [] }) {
  const text = `[${tag}] ${message}`;
  const forms =
    regex === undefined
      ? []
      : [
          `ImportExpression[source.value=/${regex}/]`,
          `ImportExpression > TemplateLiteral[expressions.length=0][quasis.0.value.cooked=/${regex}/]`,
          `CallExpression[callee.name='require'][arguments.0.value=/${regex}/]`,
          `CallExpression[callee.name='require'] > TemplateLiteral[expressions.length=0][quasis.0.value.cooked=/${regex}/]`,
          // `import("x").Type` is a type and cannot call anything, so a by-name boundary leaves it.
          // `import x = require("x")` is not checked by name by no-restricted-imports, so for a
          // by-name boundary it is banned whole, like import() and require().
          ...(importNames
            ? [`TSImportEqualsDeclaration > TSExternalModuleReference[expression.value=/${regex}/]`]
            : [`TSImportType[source.value=/${regex}/]`]),
        ];
  return [...forms, ...selectors].map((selector) => ({ selector, message: text }));
}

/**
 * A rule's options are replaced, not merged, when two config blocks match one file. So every block
 * built here carries the complete list for the files it covers.
 * @param {Boundary[]} boundaries
 * @param {{ tests: boolean, extra?: { selector: string, message: string }[] }} options
 */
function boundaryRules(boundaries, { tests, extra = [] }) {
  return {
    "no-restricted-imports": [
      "error",
      {
        patterns: boundaries.flatMap((boundary) =>
          boundary.regex === undefined
            ? []
            : [importPattern({ ...boundary, regex: boundary.regex })],
        ),
      },
    ],
    "no-restricted-syntax": [
      "error",
      ...boundaries.flatMap(syntaxSelectors),
      ...extra,
      ...(tests ? SKIP_SELECTORS : []),
    ],
  };
}

const CODE_FILES = ["**/*.{js,mjs,cjs,ts,tsx}"];
const TEST_FILES = ["**/*.test.{ts,tsx}", "**/test/**/*.{ts,tsx}"];
/** The one file where a role may be compared by name (ADR 0004 rule 1). */
export const AUTHORIZATION_MODULE = "packages/shared/src/authorization.ts";
/** The one file that may cast to VerifiedContext: the file that issues it (ADR 0011 rule 3, decision D7). */
export const CONTEXT_MODULE = "packages/db/src/context.ts";
/** The one file that may cast to JobContext: the file that issues it (exceptions-register row 24, orgs-and-invites stop 4a). */
export const JOB_CONTEXT_MODULE = "packages/db/src/jobs/job-context.ts";

// What packages/db/src may not do (note N71). The tests under packages/db are outside this list on
// purpose: they are not reachable through the package's `exports`.
const SRC_BOUNDARIES = [OPS, TOOLS, CORE_USERS, NODEMAILER, RAW_SQL, DB_CONNECTION, RAW_CALL];

// What packages/db/test/leak may not do (decision D6, note N120): the same three forms as the source, with a
// message that says where the SQL goes instead. `.query()` is banned with `sql` and `pg` because a client that a
// helper hands back can run raw SQL without importing either.
const LEAK_BOUNDARIES = [
  OPS,
  TOOLS,
  CORE_USERS,
  NODEMAILER,
  {
    ...RAW_SQL,
    message:
      "No raw SQL in the cross-tenant leak suite (decision D6, note N120). Put the statement in a function of packages/db/test/support/leak-db.ts and give it a name that says what it shows.",
  },
  {
    ...DB_CONNECTION,
    message:
      "No pg in the cross-tenant leak suite (decision D6, note N120): it attacks through the public API. A direct read of the database is a function of packages/db/test/support/leak-db.ts.",
  },
  {
    ...RAW_CALL,
    message:
      "No .query(), .execute() or .$client in the cross-tenant leak suite (decision D6, note N120): a raw statement belongs in packages/db/test/support/leak-db.ts.",
  },
];

/** What the API and the worker share: the import boundaries and the two logging rules. */
const SERVICE_BOUNDARIES = [
  DRIVER,
  OPS,
  TOOLS,
  DB_DEEP,
  DB_OPS,
  PGBOSS,
  NODEMAILER,
  NO_CONSOLE,
  STATIC_LOG_MESSAGES,
];

/**
 * Who may import what. The first profile covers everything not matched by a later one. A later
 * profile replaces the earlier ones for its files, so it lists every boundary that applies to them.
 */
const PROFILES = [
  {
    name: "default",
    scopes: null,
    boundaries: [DRIVER, OPS, TOOLS, DB_DEEP, DB_OPS, PGBOSS, NODEMAILER, CORE_USERS],
  },
  // packages/db is the only place that may import the driver and the ORM, and may reach itself by
  // any path, so it has no DB_DEEP.
  {
    name: "packages-db",
    scopes: ["packages/db"],
    boundaries: [OPS, TOOLS, CORE_USERS, NODEMAILER],
  },
  // Inside packages/db the production source is stricter than the tests.
  { name: "packages-db-src", scopes: ["packages/db/src"], boundaries: SRC_BOUNDARIES },
  // The cross-tenant leak suite writes no SQL and opens no connection (decision D6, note N120): it attacks through
  // the public API, and what it asks the database directly lives in packages/db/test/support/leak-db.ts, which is
  // outside this profile. The three tags are the in-package ones, so tools/test/lint-leak-profile.test.ts reads them.
  { name: "packages-db-leak", scopes: ["packages/db/test/leak"], boundaries: LEAK_BOUNDARIES },
  // apps/web may not import @saas/db at all, and that pattern already covers every deep form.
  {
    name: "apps-web",
    scopes: ["apps/web"],
    boundaries: [DRIVER, OPS, TOOLS, WEB_DB, PGBOSS, NODEMAILER, CORE_USERS],
  },
  // The API and the worker import the app entry of @saas/db and nothing of its ops entry.
  {
    name: "apps-services",
    scopes: ["apps/worker"],
    boundaries: [...SERVICE_BOUNDARIES, AUTH_ONLY_CALLERS],
  },
  // One exact file, not a folder (notes N221 and N226): the worker's email tokens. It must come after apps-services, because a later block wins.
  {
    name: "apps-worker-email-tokens",
    files: ["apps/worker/src/email-tokens.ts"],
    boundaries: [...SERVICE_BOUNDARIES, AUTH_ONLY_CALLERS_EXCEPT_ISSUE],
  },
  // apps/api: no child logger anywhere (note N188). Its source, but not its tests, may not use the sensitive data
  // functions outside the auth module; the auth module has its own profile, which lifts only that one boundary.
  { name: "apps-api", scopes: ["apps/api"], boundaries: [...SERVICE_BOUNDARIES, NO_CHILD_LOGGER] },
  {
    name: "apps-api-src",
    scopes: ["apps/api/src"],
    boundaries: [...SERVICE_BOUNDARIES, NO_CHILD_LOGGER, AUTH_ONLY_CALLERS],
  },
  {
    name: "apps-api-auth",
    scopes: ["apps/api/src/auth"],
    boundaries: [...SERVICE_BOUNDARIES, NO_CHILD_LOGGER, INVITATION_HASH_NOT_IN_AUTH],
  },
  // packages/core: infrastructure only. It may import neither the data layer nor an app, and it writes no console line.
  {
    name: "packages-core",
    scopes: ["packages/core"],
    boundaries: [
      DRIVER,
      OPS,
      TOOLS,
      PGBOSS,
      NODEMAILER,
      CORE_ISOLATION,
      NO_CONSOLE,
      STATIC_LOG_MESSAGES,
    ],
  },
  // The one folder that may import nodemailer: the same boundaries as the rest of packages/core, without that one.
  {
    name: "packages-core-mail",
    scopes: ["packages/core/src/mail"],
    boundaries: [DRIVER, OPS, TOOLS, PGBOSS, CORE_ISOLATION, NO_CONSOLE, STATIC_LOG_MESSAGES],
  },
  // apps/ops is the one place that may import @saas/db/ops.
  {
    name: "apps-ops",
    scopes: ["apps/ops"],
    boundaries: [DRIVER, OPS, TOOLS, DB_DEEP, PGBOSS, NODEMAILER],
  },
];
const SCOPES = PROFILES.flatMap((profile) => profile.scopes ?? []);

const boundaryBlocks = PROFILES.flatMap(({ name, scopes, files, boundaries }) => [
  {
    name: `boundaries/${name}`,
    files: files ?? (scopes ? scopes.map((scope) => `${scope}/**`) : CODE_FILES),
    rules: boundaryRules(boundaries, { tests: false }),
  },
  ...(files
    ? []
    : [
        {
          name: `boundaries/${name}/tests`,
          files: scopes
            ? scopes.flatMap((scope) =>
                TEST_FILES.map((glob) => glob.replace(/^\*\*\//, `${scope}/**/`)),
              )
            : TEST_FILES,
          ignores: scopes ? [] : SCOPES.map((other) => `${other}/**`),
          rules: boundaryRules(boundaries, { tests: true }),
        },
      ]),
]);

// ---------------------------------------------------------------------------------------------
// Design rules (ADR 0009 rules 1, 11 and 19; docs/design-principles.md). Under apps/web/src only, tests
// excepted (they hold deliberate violations). The one file allowed to write a raw colour is
// apps/web/src/styles/tokens.css, which is CSS and so outside ESLint: the stylesheets are scanned by
// tools/src/design/css-colours.ts instead.
//
// Every rule reads string literals and template strings, because ESLint cannot tell which string is a
// class list. They are tripwires, not a class-aware linter. What they cannot see:
// - A class built at run time (`"bg-" + name`, or an interpolated part of a template string): not caught.
//   The tokens make most such classes produce nothing (test/design/palette.test.ts).
// - A string that only looks like a violation (prose containing `#abcdef`): flagged. There is no inline
//   exception (decision note N26); reword the string.
// - A class that Tailwind ignores because it names nothing (a typo, a removed palette class): not
//   detected. A dead-class detector is a known gap (decision note N101).
// ---------------------------------------------------------------------------------------------

/** The seven semantic tokens (ADR 0009). tools/test/lint-design.test.ts checks this list against tokens.css. */
export const SEMANTIC_TOKENS = [
  "surface",
  "text",
  "muted",
  "hairline",
  "control-border",
  "accent",
  "danger",
];

/**
 * The only colour-with-opacity classes allowed: a token at a percentage that the contrast test classifies.
 * Read from apps/web/src/design/derived-states.json, the file the contrast test reads.
 * @type {{ name: string, token: string, percent: number }[]}
 */
export const DERIVED_STATES = JSON.parse(
  readFileSync(join(import.meta.dirname, "apps/web/src/design/derived-states.json"), "utf8"),
);

// prettier-ignore
const CSS_COLOR_NAMES = [
  "aliceblue", "antiquewhite", "aqua", "aquamarine", "azure", "beige", "bisque", "black",
  "blanchedalmond", "blue", "blueviolet", "brown", "burlywood", "cadetblue", "chartreuse", "chocolate",
  "coral", "cornflowerblue", "cornsilk", "crimson", "cyan", "darkblue", "darkcyan", "darkgoldenrod",
  "darkgray", "darkgreen", "darkgrey", "darkkhaki", "darkmagenta", "darkolivegreen", "darkorange",
  "darkorchid", "darkred", "darksalmon", "darkseagreen", "darkslateblue", "darkslategray",
  "darkslategrey", "darkturquoise", "darkviolet", "deeppink", "deepskyblue", "dimgray", "dimgrey",
  "dodgerblue", "firebrick", "floralwhite", "forestgreen", "fuchsia", "gainsboro", "ghostwhite", "gold",
  "goldenrod", "gray", "green", "greenyellow", "grey", "honeydew", "hotpink", "indianred", "indigo",
  "ivory", "khaki", "lavender", "lavenderblush", "lawngreen", "lemonchiffon", "lightblue", "lightcoral",
  "lightcyan", "lightgoldenrodyellow", "lightgray", "lightgreen", "lightgrey", "lightpink",
  "lightsalmon", "lightseagreen", "lightskyblue", "lightslategray", "lightslategrey", "lightsteelblue",
  "lightyellow", "lime", "limegreen", "linen", "magenta", "maroon", "mediumaquamarine", "mediumblue",
  "mediumorchid", "mediumpurple", "mediumseagreen", "mediumslateblue", "mediumspringgreen",
  "mediumturquoise", "mediumvioletred", "midnightblue", "mintcream", "mistyrose", "moccasin",
  "navajowhite", "navy", "oldlace", "olive", "olivedrab", "orange", "orangered", "orchid",
  "palegoldenrod", "palegreen", "paleturquoise", "palevioletred", "papayawhip", "peachpuff", "peru",
  "pink", "plum", "powderblue", "purple", "rebeccapurple", "red", "rosybrown", "royalblue",
  "saddlebrown", "salmon", "sandybrown", "seagreen", "seashell", "sienna", "silver", "skyblue",
  "slateblue", "slategray", "slategrey", "snow", "springgreen", "steelblue", "tan", "teal", "thistle",
  "tomato", "turquoise", "violet", "wheat", "white", "whitesmoke", "yellow", "yellowgreen",
];

// A utility prefix that takes a colour: bg-, text-, border-, ring-, and so on.
const COLOR_UTILITIES =
  "bg|text|border|border-[xytrblse]|ring|ring-offset|outline|fill|stroke|from|via|to|divide|decoration|accent|caret|shadow|placeholder";
const PALETTE_NAMES =
  "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
// The regexes below go into esquery selectors, which cannot contain a slash: `\x2f` is one.
const ALLOWED_OPACITY = DERIVED_STATES.map(
  ({ token, percent }) => String.raw`${token}\x2f${percent}(?![\w.])`,
).join("|");

/** @typedef {{ tag: string, message: string, patterns: string[], flags?: string }} DesignRule */
/** @type {DesignRule[]} */
const DESIGN_RULES = [
  {
    tag: "design:color-literal",
    message:
      "No hard-coded colours (ADR 0009 rule 11): a hex value, rgb(), hsl() and the other colour functions, or a named colour. Every colour is one of the seven semantic tokens, used through a class such as text-muted. Raw colours exist only in apps/web/src/styles/tokens.css.",
    patterns: [
      String.raw`#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![0-9a-zA-Z_])`,
      String.raw`(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\(`,
      String.raw`^\s*(?:${CSS_COLOR_NAMES.join("|")})\s*$`,
      String.raw`(?:color|background|border|fill|stroke|outline|shadow)[\w-]*\s*:[^;]*?(?<![\w-])(?:${CSS_COLOR_NAMES.join("|")})(?![\w-])`,
    ],
    flags: "i",
  },
  {
    tag: "design:arbitrary-value",
    message:
      "No Tailwind arbitrary values (ADR 0009 rule 1): no bracket classes (w-[13px], data-[open]:, [&>*]:) and no variable shorthand (w-(--x)). Use a token class, a state variant such as data-selected:, or add a named utility to apps/web/src/styles/utilities.css.",
    patterns: [
      String.raw`(?:^|\s)(?:[^\s\[\]]*[-:]\[[^\]]+\]|\[(?:&|[\w-]+:)[^\]]*\])`,
      // The start of one inside a template string, before an interpolation: `w-[${size}px]`.
      String.raw`(?:^|\s)[^\s\[\]]*[-:]\[[^\]]*$`,
      String.raw`(?:^|\s)[^\s()]*[-:]\(--[\w-]+\)`,
    ],
  },
  {
    tag: "design:default-palette",
    message:
      "No Tailwind default palette classes (ADR 0009 rule 1): bg-red-500, text-slate-700, text-white, bg-black and the like. The only colours are the seven semantic tokens.",
    patterns: [
      String.raw`(?<![\w-])(?:${COLOR_UTILITIES})-(?:${PALETTE_NAMES})-\d{2,3}(?![\w-])`,
      String.raw`(?<![\w-])(?:${COLOR_UTILITIES})-(?:white|black)(?![\w-])`,
    ],
  },
  {
    tag: "design:token-role",
    message:
      "hairline and control-border have one job each (ADR 0009, the hairline tension): hairline is decorative and control-border marks a control's edge, so neither is a text colour.",
    patterns: [String.raw`(?<![\w-])text-(?:hairline|control-border)(?![\w-])`],
  },
  {
    tag: "design:outline-none",
    message:
      "Never remove the focus ring (design principles R13, ADR 0009 rule 7): outline-none, outline-0 and outline-hidden hide it. Every interactive element keeps the one global ring (a 2px accent outline), which survives Windows forced-colors mode.",
    patterns: [String.raw`(?<![\w-])outline-(?:none|0|hidden)(?![\w-])`],
  },
  {
    tag: "design:opacity",
    message:
      "A colour with an opacity must be one of the derived states in apps/web/src/design/derived-states.json (hover-tint, pressed-tint, selected-tint, accent-hover, danger-hover): the contrast test classifies exactly those. Any other mix of a token and an opacity is unchecked.",
    patterns: [
      String.raw`(?<![\w-])(?:${COLOR_UTILITIES})-(?!(?:${ALLOWED_OPACITY}))(?:${SEMANTIC_TOKENS.join("|")})\x2f`,
    ],
  },
];

/** @param {DesignRule} rule */
function designSelectors({ tag, message, patterns, flags = "" }) {
  const text = `[${tag}] ${message}`;
  return patterns
    .flatMap((pattern) => [
      `Literal[value=/${pattern}/${flags}]`,
      `TemplateElement[value.cooked=/${pattern}/${flags}]`,
    ])
    .map((selector) => ({ selector, message: text }));
}

const DESIGN_SELECTORS = [
  ...DESIGN_RULES.flatMap(designSelectors),
  {
    selector: "JSXAttribute[name.name='style']",
    message:
      "[design:inline-style] No inline styles (ADR 0009 rule 11): they bypass the tokens and the lint. Use token classes, or add a named utility to apps/web/src/styles/utilities.css.",
  },
];

// React Aria (step d2). Two rules, both about where the library may appear:
// - React Aria is imported only inside apps/web/src/components/, the wrappers, so every dialog, menu and
//   select is styled in one place and a page cannot bypass it.
// - Its UNSTABLE_ exports are banned everywhere in apps/web/src. The spike showed the library toast fails
//   the live-region criterion, so our own toast is used (components/toast.tsx) and nothing needs them.
//   The probe test that runs the library toast (apps/web/test/spike/toast-library.test.tsx) is a test, and
//   tests are outside these rules.

/** @type {Boundary} */
const REACT_ARIA = {
  tag: "design:react-aria",
  message:
    "Import React Aria only inside apps/web/src/components/ (the wrappers). A page imports a wrapper, so every dialog, menu and select is styled in one place and behaves the same.",
  regex: `^react-(?:aria|stately)(?:-components)?(?:${SEP}|$)|^@react-(?:aria|stately|types)${SEP}`,
};

// Icons (step d3c). The icon library is imported only by apps/web/src/components/icon.tsx, which fixes the
// stroke width, hides the icon from assistive technology unless it carries a meaning, and names the closed set
// of icons the application uses. Everything else asks for an icon by name.

/** @type {Boundary} */
const LUCIDE = {
  tag: "design:icon-import",
  message:
    'Import the icon library only in apps/web/src/components/icon.tsx. A page or component uses <Icon name="..." />, so every icon has the same stroke width, is hidden from screen readers unless it has a label, and the set of icons stays one list.',
  regex: `^lucide-react(?:${SEP}|$)`,
};

const UNSTABLE_MESSAGE =
  "[design:unstable-api] React Aria's UNSTABLE_ exports are banned in apps/web/src. The spike (decision note N107) showed the library toast fails the live-region criterion, so components/toast.tsx is our own; nothing else needs an unstable API.";

const UNSTABLE_SELECTORS = [
  "ImportSpecifier[imported.name=/^UNSTABLE_/]",
  "ImportSpecifier[imported.value=/^UNSTABLE_/]",
  "ExportSpecifier[local.name=/^UNSTABLE_/]",
  "MemberExpression[computed=false][property.name=/^UNSTABLE_/]",
  "MemberExpression[computed=true][property.value=/^UNSTABLE_/]",
  "ObjectPattern > Property[key.name=/^UNSTABLE_/]",
].map((selector) => ({ selector, message: UNSTABLE_MESSAGE }));

// A block's rules replace the earlier ones, so the apps/web boundaries are repeated in full.
const APPS_WEB_BOUNDARIES =
  PROFILES.find((profile) => profile.name === "apps-web")?.boundaries ?? [];

const designBlocks = [
  {
    name: "design/apps-web-src",
    files: ["apps/web/src/**/*.{ts,tsx}"],
    ignores: ["apps/web/src/components/**"],
    rules: boundaryRules([...APPS_WEB_BOUNDARIES, REACT_ARIA, LUCIDE], {
      tests: false,
      extra: [...DESIGN_SELECTORS, ...UNSTABLE_SELECTORS],
    }),
  },
  {
    name: "design/apps-web-components",
    files: ["apps/web/src/components/**/*.{ts,tsx}"],
    rules: boundaryRules([...APPS_WEB_BOUNDARIES, LUCIDE], {
      tests: false,
      extra: [...DESIGN_SELECTORS, ...UNSTABLE_SELECTORS],
    }),
  },
  // The one file that may import the icon library, named by its exact path (no glob).
  {
    name: "design/apps-web-icon",
    files: ["apps/web/src/components/icon.tsx"],
    rules: boundaryRules(APPS_WEB_BOUNDARIES, {
      tests: false,
      extra: [...DESIGN_SELECTORS, ...UNSTABLE_SELECTORS],
    }),
  },
  // A test that lives in src/ keeps the boundaries and the skipped-test rule but may hold violations.
  {
    name: "design/apps-web-src-tests",
    files: ["apps/web/src/**/*.test.{ts,tsx}"],
    rules: boundaryRules(APPS_WEB_BOUNDARIES, { tests: true }),
  },
];

/**
 * The files of packages/db/src that legitimately use something the in-package boundaries ban
 * (decision note N71). One block per file, naming the exact path (no glob), lifting only what the
 * file needs, and each carries its row in the exceptions register of the brief. Row #16 (the lock
 * module) is Proposed: its block is added together with its file, because a block for a file that
 * does not exist is an exception granted in advance. Row #23 (verifyMembership, in context.ts) has no
 * entry here on purpose: that file uses nothing these rules ban, so there is nothing to lift.
 * tools/test/lint-db-exceptions.test.ts checks every entry.
 * @type {{ file: string, lifts: string[], register: number, reason: string }[]}
 */
export const DB_EXCEPTIONS = [
  {
    file: "packages/db/src/migrate.ts",
    lifts: [DB_CONNECTION.tag],
    register: 13,
    reason:
      "runMigrations opens its own single-connection pool to apply the reviewed SQL migrations under the migration role.",
  },
  {
    file: "packages/db/src/jobs/install.ts",
    lifts: [DB_CONNECTION.tag, RAW_CALL.tag],
    register: 14,
    reason:
      "The pg-boss schema helpers (the version check, the runtime role's grants and the role check of the migrate command) run SELECT, GRANT and REVOKE on their own client under the migration role.",
  },
  {
    file: "packages/db/src/jobs/enqueue.ts",
    lifts: [RAW_SQL.tag],
    register: 15,
    reason:
      "enqueue hands the caller's Drizzle transaction to pg-boss with fromDrizzle(tx, sql), which needs the sql tag.",
  },
  {
    file: "packages/db/src/roles/bootstrap.ts",
    lifts: [DB_CONNECTION.tag, RAW_CALL.tag],
    register: 19,
    reason:
      "bootstrapRoles creates the three database roles and sets the database- and schema-level access: CREATE ROLE, GRANT and REVOKE are SQL text, run as the admin on its own client.",
  },
  {
    file: "packages/db/src/schema/tables.ts",
    lifts: [RAW_SQL.tag],
    register: 21,
    reason:
      "The schema describes the CHECK constraints and the lower(email) unique index with the sql tag, which the query builder cannot express; the file defines tables and runs no query.",
  },
  {
    file: "packages/db/src/database.ts",
    lifts: [DB_CONNECTION.tag],
    register: 22,
    reason:
      "The database module owns the one pg pool and the single transaction entry point: it checks a client out of the pool and releases it in finally (the Drizzle issue #6241 workaround, note N64).",
  },
  {
    file: "packages/db/src/email.ts",
    lifts: [RAW_SQL.tag, RAW_CALL.tag],
    register: 17,
    reason:
      "The email lookup and insert are the one place that owns lower(email): they use the sql tag and .execute() for lower(email) = lower($1) and INSERT ... ON CONFLICT (lower(email)) DO NOTHING, which the query builder cannot express.",
  },
  {
    file: "packages/db/src/repositories/sessions.ts",
    lifts: [RAW_SQL.tag],
    register: 25,
    reason:
      "The sessions repository writes the expiry arithmetic with the sql tag (now() + make_interval(...), least(now() + idle, absolute_expires_at), and the cleanup predicates), because expiry is decided by the database clock and the query builder cannot express it.",
  },
  {
    file: "packages/db/src/repositories/auth-tokens.ts",
    lifts: [RAW_SQL.tag],
    register: 26,
    reason:
      "The auth-tokens repository writes the token expiry (now() + make_interval(...), expires_at > now()) and the consumed_at time with the sql tag: a token is used by one UPDATE ... WHERE <live> RETURNING on the database clock.",
  },
  {
    file: "packages/db/src/repositories/rate-limits.ts",
    lifts: [RAW_SQL.tag],
    register: 27,
    reason:
      "The rate-limits repository writes the fixed-window start (to_timestamp(floor(epoch(now()) / seconds) * seconds)), the atomic increment and the retention cutoff with the sql tag: the window is computed by the database, never by the application.",
  },
  {
    file: "packages/db/src/repositories/credentials.ts",
    lifts: [RAW_SQL.tag],
    register: 28,
    reason:
      "The credentials repository sets password_changed_at to the database's now() in the upsert with the sql tag.",
  },
  {
    file: "packages/db/src/repositories/audit.ts",
    lifts: [RAW_SQL.tag, RAW_CALL.tag],
    register: 31,
    reason:
      "The audit writer inserts the event and its subjects in ONE statement (WITH event AS (INSERT ... RETURNING) ... INSERT ... SELECT FROM event JOIN users) with the sql tag and .execute(): the time never leaves the database, and the audit tables are not described in schema.ts. The read (scope.audit.list, stop 5) is one keyset SELECT with two LEFT JOINs to audit_subjects, its time formatted as text in SQL, on the same tables.",
  },
  {
    file: "packages/db/src/repositories/invitations.ts",
    lifts: [RAW_SQL.tag, RAW_CALL.tag],
    register: 32,
    reason:
      "The invitations repository inserts a new invitation with ONE raw statement that names only the four columns the runtime role may insert (organization_id, email, role, invited_by_user_id; migration 0007), with the sql tag and .execute(): Drizzle's insert names every column and sends DEFAULT, which the column grant refuses (42501). Its address comparisons are lower() on both sides, as the unique index is.",
  },
  {
    file: "packages/db/src/repositories/projects.ts",
    lifts: [RAW_SQL.tag],
    register: 33,
    reason:
      "The projects repository sets updated_at to the database's now() in the rename with the sql tag (ADR 0015 D2 = A): the clock created_at defaults to, so one row never holds two clocks. Every statement is the query builder; the tag is used for that one fragment.",
  },
  {
    file: "packages/db/src/audit-maintenance.ts",
    lifts: [DB_CONNECTION.tag, RAW_CALL.tag],
    register: 29,
    reason:
      "The audit partition maintenance (ops audit-partitions and the create-ahead of ops migrate) runs partition DDL with computed names and bounds, the advisory lock, LOCK TABLE and the DEFAULT repair on its own client under the migration role: SQL text the query builder cannot express.",
  },
  {
    file: "packages/db/src/audit-erasure.ts",
    lifts: [DB_CONNECTION.tag, RAW_CALL.tag],
    register: 30,
    reason:
      "The audit erasure (ops erasure) runs on its own client under the erasure role, which the application's pool never holds: the read-only lookup of register row 1 and one DELETE on audit.audit_subjects per organization, with organization_id and subject_user_id in every statement; the audit tables are not described in schema.ts.",
  },
  {
    file: "packages/db/src/repositories/demo.ts",
    lifts: [RAW_SQL.tag, RAW_CALL.tag],
    register: 39,
    reason:
      "The demo repository inserts a demo_organizations row and the seed's invitations with raw statements that name only the columns the runtime role may insert (migrations 0007 and 0011), with the sql tag and .execute(): Drizzle's insert names every column and sends DEFAULT, which a column grant refuses (42501). Its liveness reads compare expires_at with the database's now() through the sql tag.",
  },
  {
    file: "packages/db/src/runtime-identity.ts",
    lifts: [RAW_CALL.tag],
    register: 34,
    reason:
      "The startup identity check of the API and the worker (going-public stop 2) runs ONE read-only SELECT of current_user, rolsuper and the two timeouts from pg_roles and pg_settings, on a client the database module checked out: catalog views the query builder does not describe. It imports no driver.",
  },
  {
    file: "packages/db/src/storage-size.ts",
    lifts: [RAW_CALL.tag],
    register: 40,
    reason:
      "The storage fuse of the demo route (going-public stop 6.2, N451) runs ONE read-only SELECT of sum(pg_database_size(datname)) over pg_database, the branch's logical data size as Neon's documentation reads the figure its limit counts, on a client the database module checked out: a catalog function the query builder does not describe. It imports no driver.",
  },
];

const exceptionBlocks = DB_EXCEPTIONS.map(({ file, lifts }) => ({
  name: `exceptions/${file}`,
  files: [file],
  rules: boundaryRules(
    SRC_BOUNDARIES.filter((boundary) => !lifts.includes(boundary.tag)),
    { tests: false },
  ),
}));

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
  // Every code file: no relative import into another workspace (note N18). A separate rule from the
  // profiles' no-restricted-* options, so no profile block replaces it.
  {
    name: "boundaries/relative-workspace",
    files: CODE_FILES,
    plugins: { workspace: relativeWorkspace },
    rules: { "workspace/no-cross-workspace-relative-import": "error" },
  },
  // Every code file but the authorization module and the tests: no role compared by name (ADR 0004 rule 1,
  // `authz:role-name`, eslint-rules/role-name.js). Its own rule key, like the block above, so no profile replaces it.
  // The exempt module is named by its exact path, not a glob; tools/test/role-name-rule.test.ts checks this block.
  {
    name: "authz/role-name",
    files: CODE_FILES,
    ignores: [AUTHORIZATION_MODULE, ...TEST_FILES],
    plugins: { authz: roleName },
    rules: { "authz/no-role-check": "error" },
  },
  // Every code file but the context module and the tests: no cast to VerifiedContext (ADR 0011 rule 3, decision D7,
  // `authz:verified-context-cast`, eslint-rules/verified-context-cast.js). Its own rule key, so no profile replaces it; the
  // exempt module is named by its exact path, and tools/test/verified-context-cast-rule.test.ts checks this block.
  {
    name: "authz/verified-context-cast",
    files: CODE_FILES,
    ignores: [CONTEXT_MODULE, ...TEST_FILES],
    plugins: { authzContext: verifiedContextCast },
    rules: { "authzContext/no-verified-context-cast": "error" },
  },
  // The same for the organization-bound JobContext (`authz:job-context-cast`, register row 24): every code file but the module that
  // issues it and the tests. tools/test/verified-context-cast-rule.test.ts checks this block too.
  {
    name: "authz/job-context-cast",
    files: CODE_FILES,
    ignores: [JOB_CONTEXT_MODULE, ...TEST_FILES],
    plugins: { authzContext: verifiedContextCast },
    rules: { "authzContext/no-job-context-cast": "error" },
  },
  ...designBlocks,
  // Last, so that they replace the packages-db-src block for their one file (see boundaryRules).
  ...exceptionBlocks,
]);
