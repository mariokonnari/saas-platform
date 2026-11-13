import type { TableDeclaration } from "../../src/schema/classification.js";

// THE REGISTRY OF THE LEAK SUITE (sub-step 6, note N137). The suite is only as good as its list of what it must
// attack, so the list is written down here and CI checks it three ways (registry.test.ts):
//
//   1. every TENANT-OWNED table of the classification (ADR 0001 rule 6) has an entry, so a new tenant-owned table
//      cannot ship without someone writing down what the suite does about it; a table that no scope reaches yet is
//      listed in NOT_YET_REACHED instead, with its reason; that list is frozen (it may only shrink), a test fails
//      the moment a listed table is reachable from a scope or a repository, and it must be empty by audit
//      foundation stop 5 (the owner's decision D11, note N265; the auth step's temporary list is the precedent);
//   2. the operations of each scope equal the operations registered here, in both directions, so a NEW repository
//      function with no test fails CI, and a registered operation that was removed fails too;
//   3. every registered operation and path is carried by a test: a test whose TITLE contains the operation's tag,
//      such as `[projects.get]`. And every tag found in a title is registered, so a typo cannot hide a gap.
//
// Read this file as the answer to one question: "what can organization A do to organization B's data, and which
// test shows it cannot?". Tags are the link between the two.

/** What an operation does to a row. A model that says it has no write path may have none of the last three. */
export type Kind = "read" | "list" | "create" | "update" | "delete";
export const WRITE_KINDS: readonly Kind[] = ["create", "update", "delete"];

export interface RegisteredOperation {
  kind: Kind;
  /** Each of these must appear in the title of at least one test of this folder. */
  covers: readonly string[];
}

export interface RegisteredModel {
  /** The tenant-owned table of the classification that this model stands for, keyed `schema.table`. */
  table: string;
  /** Where the model sits in `OrganizationScope`. (The organization is `organization`, singular: one row.) */
  scope: "projects" | "memberships" | "organization";
  /** One entry per function of the repository, by its real name: `Object.keys(scope.projects)` must equal these. */
  operations: Record<string, RegisteredOperation>;
  /** The other ways into the table that the suite attacks: constraints and the second organization. */
  paths: readonly string[];
  /** Present when the scope deliberately has no write path, with the reason. The test holds it to that. */
  noWritePath?: string;
}

export const REGISTRY = {
  projects: {
    table: "public.projects",
    scope: "projects",
    operations: {
      create: { kind: "create", covers: ["[projects.create]"] },
      get: { kind: "read", covers: ["[projects.get]"] },
      list: { kind: "list", covers: ["[projects.list]"] },
      rename: { kind: "update", covers: ["[projects.rename]"] },
      remove: { kind: "delete", covers: ["[projects.remove]"] },
    },
    paths: ["[projects.unique]", "[projects.composite-key]", "[projects.catalog]"],
  },
  memberships: {
    table: "public.memberships",
    scope: "memberships",
    operations: {
      get: { kind: "read", covers: ["[memberships.get]"] },
      list: { kind: "list", covers: ["[memberships.list]"] },
    },
    paths: [
      "[memberships.both-organizations]",
      "[memberships.unique]",
      "[memberships.role-check]",
      "[memberships.no-write]",
    ],
    noWritePath:
      "removing a member or changing a role needs the audit writer in the same transaction (ADR 0002 rule 8), which does not exist yet",
  },
  organizations: {
    table: "public.organizations",
    scope: "organization",
    operations: {
      get: { kind: "read", covers: ["[organizations.get]"] },
    },
    paths: [],
    noWritePath: "creating an organization has no organization context yet (register row 11)",
  },
} satisfies Record<string, RegisteredModel>;

/**
 * Tenant-owned tables that exist and that NO scope reaches yet, so the suite has nothing to attack there: no
 * repository function reads or writes them (registry.test.ts scans the repositories to hold this true). Each entry
 * names the stop that brings its model; an entry may only leave this list by becoming a model of REGISTRY.
 * FROZEN (decision D11): an entry may be removed, never added; NOT_YET_REACHED_AT_BIRTH is what it may hold at most,
 * and the list must be EMPTY by audit foundation stop 5 (a landing row of the brief says so).
 */
export const NOT_YET_REACHED: Readonly<Record<string, string>> = {
  "audit.audit_logs":
    "built in audit foundation stop 2 with no repository; scope.audit.record (stop 4) and scope.audit.list (stop 5) bring its model",
  "audit.audit_subjects":
    "built in audit foundation stop 2 with no repository; written by scope.audit.record (stop 4) and read by scope.audit.list (stop 5)",
};

/** The list as it was born in audit foundation stop 2. Never edit this line except to empty it with the list. */
export const NOT_YET_REACHED_AT_BIRTH: readonly string[] = [
  "audit.audit_logs",
  "audit.audit_subjects",
];

/** Entries of a not-yet-reached list that were not in it at birth: the growth that decision D11 forbids. */
export function notYetReachedGrowth(
  list: Readonly<Record<string, string>>,
  birth: readonly string[] = NOT_YET_REACHED_AT_BIRTH,
): string[] {
  return Object.keys(list)
    .filter((key) => !birth.includes(key))
    .sort();
}

/**
 * The listed tables that something can already reach: a source file (a repository or the scope that assembles them)
 * names the table or its schema, or a scope has a key named after the table or its schema. A text check, like the
 * other scans of this repository: a name built from parts would pass it (the strongest argument against D11's A).
 */
export function reachedWhileListed(
  list: Readonly<Record<string, string>>,
  sources: Readonly<Record<string, string>>,
  scopeKeys: readonly string[],
): string[] {
  const reached: string[] = [];
  for (const key of Object.keys(list).sort()) {
    const [schema, table] = key.split(".") as [string, string];
    const camel = table.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
    const inSource = Object.entries(sources).filter(([, text]) =>
      new RegExp(`\\b${table}\\b|\\b${schema}\\.|["'\`]${schema}["'\`]`).test(text),
    );
    const inScope = scopeKeys.filter((name) => [schema, table, camel].includes(name));
    for (const [file] of inSource) reached.push(`${key}: named in ${file}`);
    for (const name of inScope) reached.push(`${key}: a scope has the key ${name}`);
  }
  return reached;
}

/** Paths that belong to no model: the door, the lock on it, the pool, hostile input, and the registry itself. */
export const CROSS_CUTTING = [
  "[verifyMembership]",
  "[no-context]",
  "[type-level]",
  "[isolation.parallel]",
  "[isolation.pool]",
  "[isolation.hostile-input]",
  "[control.leaks]",
  "[registry]",
] as const;

type Registry = Record<string, RegisteredModel>;

/** Every tag the registry asks for, once each. */
export function registeredTags(registry: Registry = REGISTRY): string[] {
  const tags = Object.values(registry).flatMap((model) => [
    ...Object.values(model.operations).flatMap((operation) => operation.covers),
    ...model.paths,
  ]);
  return [...new Set([...tags, ...CROSS_CUTTING])].sort();
}

/** The tenant-owned tables of a classification that have no entry in the registry: the gap rule 1 closes. */
export function tablesWithoutEntry(
  declarations: Readonly<Record<string, TableDeclaration>>,
  registry: Registry = REGISTRY,
  notYetReached: Readonly<Record<string, string>> = NOT_YET_REACHED,
): string[] {
  const registered = new Set(Object.values(registry).map((model) => model.table));
  return Object.entries(declarations)
    .filter(([, declaration]) => declaration.kind === "tenant-owned")
    .map(([table]) => table)
    .filter((table) => !registered.has(table) && !(table in notYetReached))
    .sort();
}

/** Registry entries whose table is not a tenant-owned table of the classification (a stale entry). */
export function entriesWithoutTable(
  declarations: Readonly<Record<string, TableDeclaration>>,
  registry: Registry = REGISTRY,
): string[] {
  return Object.values(registry)
    .filter((model) => declarations[model.table]?.kind !== "tenant-owned")
    .map((model) => model.table)
    .sort();
}

/** Rule 2: the names of a repository's functions against the names registered for it, in both directions. */
export function operationGaps(actual: readonly string[], registered: readonly string[]) {
  return {
    unregistered: actual.filter((name) => !registered.includes(name)).sort(),
    missing: registered.filter((name) => !actual.includes(name)).sort(),
  };
}

/**
 * The titles of the tests in a source file: the first string of `it(`, `test(` and `describe(`, also after
 * `.each(...)`. A text scan, like the other scans of this repository: it reads titles written as plain strings.
 */
export function titlesOf(source: string): string[] {
  const call =
    /\b(?:it|test|describe)(?:\.each\((?:[^()]|\([^()]*\))*\))?\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
  return [...source.matchAll(call)].map((match) => match[2]!);
}

/**
 * A sample of the forms `titlesOf` must read, for its test. It lives here and not in the test file because the
 * test files of this folder are themselves scanned for titles, and a sample written there would be read as tests.
 */
export const TITLE_READER_SAMPLE = [
  'it("[a.one] plain", () => {});',
  'it.each([1, 2])("[a.two] each %s", () => {});',
  'describe.each(ROLES)("[a.three] as the %s", () => {});',
  "test(`[a.four] backtick`, () => {});",
  'const notATest = "[a.five] just a string";',
].join("\n");

/** Every `[tag]` written in a list of titles. */
export function tagsIn(titles: readonly string[]): Set<string> {
  return new Set(titles.flatMap((title) => title.match(/\[[A-Za-z][\w.-]*\]/g) ?? []));
}
