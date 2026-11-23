import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { withOrganization, withUnscoped } from "../../src/index.js";
import { TABLE_DECLARATIONS, type TableDeclaration } from "../../src/schema/classification.js";
import { trackClones } from "../support/harness.js";
import { startLeakWorld, type LeakWorld } from "../support/leak-world.js";
import {
  NOT_YET_REACHED,
  NOT_YET_REACHED_AT_BIRTH,
  READS_BEFORE_REACHED,
  REGISTRY,
  notYetReachedGrowth,
  reachedWhileListed,
  staleReads,
  TITLE_READER_SAMPLE,
  WRITE_KINDS,
  entriesWithoutTable,
  operationGaps,
  registeredTags,
  tablesWithoutEntry,
  tagsIn,
  titlesOf,
} from "./registry.js";

// THE REGISTRATION CHECKS OF THE LEAK SUITE (sub-step 6): the suite cannot quietly stop covering something.
// Each check has a control that shows it fails: a scratch tenant-owned table, a repository with one function too
// many or too few, an operation nobody tests, a test nobody registered.

const SLOW = 120_000;
const template = inject("saasTemplate");
const clones = trackClones(template);
let world: LeakWorld;
let titles: string[];

beforeAll(async () => {
  world = await startLeakWorld(clones, { max: 2 });
  // The titles of every test file of this folder, read as text.
  const folder = fileURLToPath(new URL(".", import.meta.url));
  const files = readdirSync(folder).filter((name) => name.endsWith(".test.ts"));
  titles = files.flatMap((name) => titlesOf(readFileSync(path.join(folder, name), "utf8")));
}, SLOW);
afterAll(async () => {
  await world?.stop();
  await clones.finish();
}, SLOW);

const scratchTenantOwned: TableDeclaration = {
  kind: "tenant-owned",
  scopedBy: "organization_id",
  reason: "A scratch table.",
};

describe("rule 1: every tenant-owned table of the classification has an entry", () => {
  it("[registry] the real classification and the registry name the same tenant-owned tables", () => {
    expect(tablesWithoutEntry(TABLE_DECLARATIONS)).toEqual([]);
    expect(entriesWithoutTable(TABLE_DECLARATIONS)).toEqual([]);
    expect(
      Object.values(REGISTRY)
        .map((model) => model.table)
        .sort(),
    ).toEqual([
      "audit.audit_logs",
      "public.memberships",
      "public.organizations",
      "public.projects",
    ]);
  });

  it("[registry] the audit model stands for both audit tables: record writes the event and its subjects (the NOT_YET_REACHED list of stop 2 emptied here and is gone, D11)", () => {
    expect(REGISTRY.audit).toMatchObject({
      table: "audit.audit_logs",
      alsoCovers: ["audit.audit_subjects"],
      scope: "audit",
    });
    const withoutSubjects = { ...REGISTRY, audit: { ...REGISTRY.audit, alsoCovers: [] } };
    expect(tablesWithoutEntry(TABLE_DECLARATIONS, withoutSubjects)).toEqual([
      "audit.audit_subjects",
    ]);
  });

  it("[registry] control: a tenant-owned scratch table added to the classification, with no entry, is reported", () => {
    const withScratch = { ...TABLE_DECLARATIONS, "public.scratch_widgets": scratchTenantOwned };
    expect(tablesWithoutEntry(withScratch)).toEqual(["public.scratch_widgets"]);
    // A global table needs no entry, so the rule is about tenant-owned tables and not about every table.
    const withGlobal = {
      ...TABLE_DECLARATIONS,
      "public.scratch_plain": { kind: "global", reason: "A scratch table." } as const,
    };
    expect(tablesWithoutEntry(withGlobal)).toEqual([]);
  });

  it("[registry] control: an entry whose table is not tenant-owned (stale or mis-declared) is reported", () => {
    const withoutProjects = Object.fromEntries(
      Object.entries(TABLE_DECLARATIONS).filter(([name]) => name !== "public.projects"),
    );
    expect(entriesWithoutTable(withoutProjects)).toEqual(["public.projects"]);
  });
});

describe("rule 2: the operations of each scope equal the registered ones, in both directions", () => {
  it(
    "[registry] each scope's keys and each repository's function names equal the registry's",
    async () => {
      const found = await withOrganization(world.database, world.ctx.a.owner, async (scope) => ({
        scopes: Object.keys(scope).sort(),
        projects: Object.keys(scope.projects).sort(),
        memberships: Object.keys(scope.memberships).sort(),
        organization: Object.keys(scope.organization).sort(),
        audit: Object.keys(scope.audit).sort(),
      }));
      // `jobs` is the queue, not a model: its rules are in jobs-enqueue.test.ts.
      expect(found.scopes.filter((key) => key !== "jobs")).toEqual(
        Object.values(REGISTRY)
          .map((model) => model.scope)
          .sort(),
      );
      expect(found.scopes).toContain("jobs");
      for (const model of Object.values(REGISTRY)) {
        expect(operationGaps(found[model.scope], Object.keys(model.operations))).toEqual({
          unregistered: [],
          missing: [],
        });
      }
    },
    SLOW,
  );

  it("[registry] control: a repository with a function the registry does not list fails, and so does one that lost a function", () => {
    const registered = Object.keys(REGISTRY.projects.operations);
    expect(operationGaps([...registered, "purge"], registered)).toEqual({
      unregistered: ["purge"],
      missing: [],
    });
    expect(
      operationGaps(
        registered.filter((name) => name !== "remove"),
        registered,
      ),
    ).toEqual({ unregistered: [], missing: ["remove"] });
  });

  it("[registry] the models that say they have no write path have none: no create, update or delete is registered for them", () => {
    for (const model of Object.values(REGISTRY)) {
      const writes = Object.values(model.operations).filter((operation) =>
        WRITE_KINDS.includes(operation.kind),
      );
      if ("noWritePath" in model) expect(writes, model.table).toEqual([]);
      else expect(writes.length, model.table).toBeGreaterThan(0);
    }
    // Until orgs-and-invites stop 3, memberships and organizations had no write path; they have their audited writes now, so
    // no model claims to have none. The rule stays for the next read-only model, and the control below keeps it able to fail.
    for (const model of Object.values(REGISTRY))
      expect("noWritePath" in model, model.table).toBe(false);
    const claims = { ...REGISTRY.memberships, noWritePath: "a claim the operations contradict" };
    const contradicted = Object.values(claims.operations).filter((operation) =>
      WRITE_KINDS.includes(operation.kind),
    );
    expect(contradicted.length).toBeGreaterThan(0);
  });
});

describe("rule 3: every registered operation is carried by a test, and every test is registered", () => {
  it("[registry] every tag the registry asks for appears in the title of a test of this folder", () => {
    const present = tagsIn(titles);
    expect(registeredTags().filter((tag) => !present.has(tag))).toEqual([]);
  });

  it("[registry] every tag written in a title is registered: no typo, no orphan test", () => {
    const registered = new Set(registeredTags());
    expect([...tagsIn(titles)].filter((tag) => !registered.has(tag)).sort()).toEqual([]);
  });

  it("[registry] control: an operation with no test, and a test with an unregistered tag, are both reported", () => {
    const withNew = {
      ...REGISTRY,
      projects: {
        ...REGISTRY.projects,
        operations: {
          ...REGISTRY.projects.operations,
          purge: { kind: "delete" as const, covers: ["[projects.purge]"] },
        },
      },
    };
    const present = tagsIn(titles);
    expect(registeredTags(withNew).filter((tag) => !present.has(tag))).toEqual([
      "[projects.purge]",
    ]);
    const extra = tagsIn([...titles, "[projects.unregistered] a test nobody listed"]);
    expect([...extra].filter((tag) => !new Set(registeredTags()).has(tag))).toEqual([
      "[projects.unregistered]",
    ]);
  });

  it("[registry] the title reader finds the titles of plain tests, of each() tests and of describe blocks", () => {
    expect([...tagsIn(titlesOf(TITLE_READER_SAMPLE))].sort()).toEqual([
      "[a.four]",
      "[a.one]",
      "[a.three]",
      "[a.two]",
    ]);
  });
});

// NOT YET REACHED (orgs-and-invites stop 2, note N335): invitations exists from migration 0006 and no scope reaches it until
// stop 4. The guards of N265, rebuilt: the list is frozen, a listed table that becomes reachable fails, the one pinned read
// (the audit writer's target check, ADR 0014 D7) cannot grow, and without the list the table would need a model.
describe("the frozen list of tenant-owned tables that no scope reaches yet", () => {
  const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
  /** Every source of src/repositories/, keyed by its path relative to packages/db, with forward slashes. */
  const repositorySources = (): Record<string, string> => {
    const folder = path.join(packageRoot, "src", "repositories");
    return Object.fromEntries(
      readdirSync(folder, { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".ts"))
        .map((file) => [
          `src/repositories/${file.split(path.sep).join("/")}`,
          readFileSync(path.join(folder, file), "utf8"),
        ]),
    );
  };
  const scopeKeys = async (): Promise<string[]> => [
    ...(await withOrganization(world.database, world.ctx.a.owner, async (scope) =>
      Object.keys(scope),
    )),
    ...(await withUnscoped(world.database, async (scope) => Object.keys(scope))),
  ];

  it(
    "[registry] invitations is listed, the list has not grown, and invitations is not reached: no repository names it beyond the pinned read, and no scope key is named after it",
    async () => {
      expect([...NOT_YET_REACHED]).toEqual(["public.invitations"]);
      expect([...NOT_YET_REACHED_AT_BIRTH]).toEqual(["public.invitations"]);
      expect(Object.isFrozen(NOT_YET_REACHED_AT_BIRTH)).toBe(true);
      expect(notYetReachedGrowth()).toEqual([]);
      const sources = repositorySources();
      expect(Object.keys(sources)).toContain("src/repositories/scope.ts");
      expect(Object.keys(sources)).toContain("src/repositories/audit.ts");
      const keys = await scopeKeys();
      expect(keys).toContain("projects");
      expect(keys).toContain("users");
      expect(reachedWhileListed(NOT_YET_REACHED, sources, keys)).toEqual([]);
      expect(staleReads(sources)).toEqual([]);
      expect(TABLE_DECLARATIONS["public.invitations"]?.kind).toBe("tenant-owned");
    },
    SLOW,
  );

  it("[registry] control: an entry added to the list is growth, and a removed one is not", () => {
    expect(notYetReachedGrowth([...NOT_YET_REACHED, "public.scratch_widgets"])).toEqual([
      "public.scratch_widgets",
    ]);
    expect(notYetReachedGrowth([])).toEqual([]);
  });

  it("[registry] control: a repository that names invitations, a second mention in audit.ts, or a scope key named after it is reached", () => {
    const sources = repositorySources();
    const naming = {
      ...sources,
      "src/repositories/projects.ts": `${sources["src/repositories/projects.ts"]}\n// reads invitations too`,
    };
    expect(reachedWhileListed(NOT_YET_REACHED, naming, [])).toEqual(["public.invitations"]);
    const twice = {
      ...sources,
      "src/repositories/audit.ts": `${sources["src/repositories/audit.ts"]}\nconst t = "invitations";`,
    };
    expect(reachedWhileListed(NOT_YET_REACHED, twice, [])).toEqual(["public.invitations"]);
    expect(reachedWhileListed(NOT_YET_REACHED, sources, ["invitations"])).toEqual([
      "public.invitations",
    ]);
    expect(reachedWhileListed(NOT_YET_REACHED, sources, ["invitation"])).toEqual([
      "public.invitations",
    ]);
    // A key that only contains the word is another key.
    expect(reachedWhileListed(NOT_YET_REACHED, sources, ["invitationsCount"])).toEqual([]);
  });

  it("[registry] control: a pinned read that is no longer there is stale, so the pin cannot outlive the read", () => {
    const sources = repositorySources();
    const read = READS_BEFORE_REACHED["public.invitations"]!;
    const without = {
      ...sources,
      [read.file]: sources[read.file]!.replace(/\binvitations\b/g, "projects"),
    };
    expect(staleReads(without)).toEqual(["public.invitations"]);
  });

  it("[registry] control: without the list, invitations is a tenant-owned table with no model", () => {
    expect(tablesWithoutEntry(TABLE_DECLARATIONS, REGISTRY, [])).toEqual(["public.invitations"]);
    expect(tablesWithoutEntry(TABLE_DECLARATIONS)).toEqual([]);
  });
});
