import type { TableDeclaration } from "../../src/schema/classification.js";

// THE REGISTRY OF THE LEAK SUITE (sub-step 6, note N137). The suite is only as good as its list of what it must
// attack, so the list is written down here and CI checks it three ways (registry.test.ts):
//
//   1. every TENANT-OWNED table of the classification (ADR 0001 rule 6) has an entry, so a new tenant-owned table
//      cannot ship without someone writing down what the suite does about it (the audit tables waited on a frozen
//      NOT_YET_REACHED list from stop 2 until `scope.audit.record` reached them in stop 4, when it emptied and was
//      deleted with its guard: the owner's decision D11, notes N265 and N270). The same list is back for invitations
//      (orgs-and-invites stop 2, note N335): the table exists from migration 0006 and its repository arrives in stop 4;
//      until then it is in NOT_YET_REACHED below, frozen, and a guard fails the moment the table becomes reachable;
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
  /** Other tenant-owned tables the model's operations write (the audit model writes audit_subjects with each event). */
  alsoCovers?: readonly string[];
  /** Where the model sits in `OrganizationScope`. (The organization is `organization`, singular: one row.) */
  scope: "projects" | "memberships" | "organization" | "audit";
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
      changeRole: { kind: "update", covers: ["[memberships.changeRole]"] },
      remove: { kind: "delete", covers: ["[memberships.remove]"] },
      leave: { kind: "delete", covers: ["[memberships.leave]"] },
    },
    paths: [
      "[memberships.both-organizations]",
      "[memberships.unique]",
      "[memberships.role-check]",
      "[memberships.immutable]",
    ],
  },
  organizations: {
    table: "public.organizations",
    scope: "organization",
    operations: {
      get: { kind: "read", covers: ["[organizations.get]"] },
      rename: { kind: "update", covers: ["[organizations.rename]"] },
    },
    // Rename is its one write (orgs-and-invites stop 3). Creating an organization has no organization context: it is a named
    // user-scoped function (register row 11), outside this scope, with its cross-user tests in my-organizations.test.ts.
    paths: [],
  },
  // The audit writer (audit foundation stop 4): one event of the context's organization, with its subject snapshots in
  // audit_subjects. Its read (`list`, stop 5) pages the organization's events with the subjects joined, and is
  // attacked by a cursor made in B, filters that name B's people, actions or times, and B's real event ids.
  audit: {
    table: "audit.audit_logs",
    alsoCovers: ["audit.audit_subjects"],
    scope: "audit",
    operations: {
      record: { kind: "create", covers: ["[audit.record]"] },
      list: { kind: "list", covers: ["[audit.list]"] },
    },
    paths: [
      "[audit.input-scope]",
      "[audit.composite-key]",
      "[audit.cursor]",
      "[audit.filter]",
      "[audit.guessed-id]",
      "[audit.record-target]",
    ],
  },
} satisfies Record<string, RegisteredModel>;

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
  notYetReached: readonly string[] = NOT_YET_REACHED,
): string[] {
  const registered = new Set([
    ...Object.values(registry).flatMap((model) => [model.table, ...(model.alsoCovers ?? [])]),
    ...notYetReached,
  ]);
  return Object.entries(declarations)
    .filter(([, declaration]) => declaration.kind === "tenant-owned")
    .map(([table]) => table)
    .filter((table) => !registered.has(table))
    .sort();
}

/** Registry entries whose table is not a tenant-owned table of the classification (a stale entry). */
export function entriesWithoutTable(
  declarations: Readonly<Record<string, TableDeclaration>>,
  registry: Registry = REGISTRY,
): string[] {
  return Object.values(registry)
    .flatMap((model) => [model.table, ...(model.alsoCovers ?? [])])
    .filter((table) => declarations[table]?.kind !== "tenant-owned")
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

// ---------------------------------------------------------------------------------------------------------------------
// NOT YET REACHED (orgs-and-invites stop 2, note N335; the conditions of N265, which come from the auth step's frozen list).
// A tenant-owned table of the classification that no scope can reach yet. It needs no model while it is listed, because
// nothing can attack it through the data layer; the guards below keep that true:
//   - the list is FROZEN at birth: an entry not in NOT_YET_REACHED_AT_BIRTH is growth, and growth fails (it may only shrink);
//   - a listed table that is NAMED in src/repositories/ (the repositories and scope.ts), or that a key of the organization
//     scope or of the unscoped scope is named after, is REACHED, and a reached table that is still listed fails: it must
//     leave the list and get a model with its attacks in the same change;
//   - it must be EMPTY by stop 4, which builds the invitation repository (a landing row of the brief).
// One read is named here on purpose: the audit writer's target check (ADR 0014 D7) asks whether an invitation target is a
// row of the context's organization. It reads no column and returns no row, and [audit.record-target] attacks it from
// organization B. It is pinned by its exact number of mentions in audit.ts, so a second use there counts as reached.
// ---------------------------------------------------------------------------------------------------------------------

export const NOT_YET_REACHED: readonly string[] = ["public.invitations"];

/** The list as it was born. Never edited: an entry may leave NOT_YET_REACHED, none may join it. */
export const NOT_YET_REACHED_AT_BIRTH: readonly string[] = Object.freeze(["public.invitations"]);

/** Entries of the list that were not there at birth: growth. Must be empty. */
export function notYetReachedGrowth(list: readonly string[] = NOT_YET_REACHED): string[] {
  return list.filter((table) => !NOT_YET_REACHED_AT_BIRTH.includes(table)).sort();
}

/** The one named read that does not count as reaching a listed table: its file and its exact number of mentions. */
export const READS_BEFORE_REACHED: Readonly<
  Record<string, { file: string; mentions: number; why: string }>
> = {
  "public.invitations": {
    file: "src/repositories/audit.ts",
    mentions: 1,
    why: "ADR 0014 D7: record checks that an invitation target is a row of the organization (EXISTS, no column, no row returned); attacked by [audit.record-target].",
  },
};

/** How a table is written in source: `invitations` (the schema's export, or the table in SQL), as a whole word. */
function mentionsOf(table: string, text: string): number {
  const name = table.split(".").at(-1)!;
  return (text.match(new RegExp(`\\b${name}\\b`, "g")) ?? []).length;
}

/**
 * The listed tables that are reachable: named in a source file of src/repositories/ (beyond the one pinned read), or with a
 * scope key named after them (`invitations` or `invitation`). `sources` maps a path relative to packages/db to its text.
 */
export function reachedWhileListed(
  list: readonly string[],
  sources: Readonly<Record<string, string>>,
  scopeKeys: readonly string[],
  reads: typeof READS_BEFORE_REACHED = READS_BEFORE_REACHED,
): string[] {
  return list
    .filter((table) => {
      const name = table.split(".").at(-1)!;
      const singular = name.replace(/s$/, "");
      if (scopeKeys.some((key) => key === name || key === singular)) return true;
      return Object.entries(sources).some(([file, text]) => {
        const count = mentionsOf(table, text);
        const allowed = reads[table]?.file === file ? reads[table]!.mentions : 0;
        return count > allowed;
      });
    })
    .sort();
}

/** The pinned reads whose count no longer matches (a removed read must be unpinned, so the pin cannot go stale). */
export function staleReads(
  sources: Readonly<Record<string, string>>,
  reads: typeof READS_BEFORE_REACHED = READS_BEFORE_REACHED,
): string[] {
  return Object.entries(reads)
    .filter(([table, read]) => mentionsOf(table, sources[read.file] ?? "") !== read.mentions)
    .map(([table]) => table)
    .sort();
}
