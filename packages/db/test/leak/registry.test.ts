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
  REGISTRY,
  TITLE_READER_SAMPLE,
  WRITE_KINDS,
  entriesWithoutTable,
  notYetReachedGrowth,
  operationGaps,
  reachedWhileListed,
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
    ).toEqual(["public.memberships", "public.organizations", "public.projects"]);
  });

  it("[registry] the tables not reached yet are tenant-owned, have no model, and the list is frozen: it may only shrink (decision D11)", () => {
    expect(notYetReachedGrowth(NOT_YET_REACHED)).toEqual([]);
    const modelled = new Set(Object.values(REGISTRY).map((model) => model.table as string));
    for (const [table, reason] of Object.entries(NOT_YET_REACHED)) {
      expect(TABLE_DECLARATIONS[table]?.kind, table).toBe("tenant-owned");
      expect(modelled.has(table), table).toBe(false);
      expect(reason.trim(), table).not.toBe("");
    }
    expect([...NOT_YET_REACHED_AT_BIRTH]).toEqual(["audit.audit_logs", "audit.audit_subjects"]);
  });

  it(
    "[registry] no listed table is reachable: no repository or scope source names it, and no scope of either kind has a key for it",
    async () => {
      // The repositories and the scope that assembles them (repositories/scope.ts). The classification and the role
      // names mention the audit tables as data and are not ways in.
      const folder = fileURLToPath(new URL("../../src/repositories/", import.meta.url));
      const files = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) =>
        name.endsWith(".ts"),
      );
      expect(files).toContain("scope.ts"); // the scan saw the scopes and the repositories
      expect(files.length).toBeGreaterThan(5);
      const sources = Object.fromEntries(
        files.map((name) => [name, readFileSync(path.join(folder, name), "utf8")]),
      );
      const organizationKeys = await withOrganization(
        world.database,
        world.ctx.a.owner,
        async (scope) => Object.keys(scope),
      );
      const unscopedKeys = await withUnscoped(world.database, async (scope) => Object.keys(scope));
      expect(organizationKeys).toContain("projects"); // the keys were really read
      expect(unscopedKeys).toContain("users");
      expect(
        reachedWhileListed(NOT_YET_REACHED, sources, [...organizationKeys, ...unscopedKeys]),
      ).toEqual([]);
    },
    SLOW,
  );

  it("[registry] controls: an added entry is growth, a repository naming a listed table or a scope key for it is reported, and without the list both audit tables need a model", () => {
    expect(
      notYetReachedGrowth({ ...NOT_YET_REACHED, "public.scratch_widgets": "A scratch entry." }),
    ).toEqual(["public.scratch_widgets"]);
    // Removing an entry is allowed: the list may shrink.
    expect(notYetReachedGrowth({ "audit.audit_subjects": "Still listed." })).toEqual([]);
    expect(
      reachedWhileListed(
        NOT_YET_REACHED,
        { "audit.ts": 'await client.query("SELECT 1 FROM audit.audit_logs")' },
        [],
      ),
    ).toEqual(["audit.audit_logs: named in audit.ts", "audit.audit_subjects: named in audit.ts"]);
    expect(
      reachedWhileListed(NOT_YET_REACHED, { "projects.ts": "no audit word here" }, [
        "auditSubjects",
      ]),
    ).toEqual(["audit.audit_subjects: a scope has the key auditSubjects"]);
    expect(reachedWhileListed(NOT_YET_REACHED, {}, ["audit"])).toEqual([
      "audit.audit_logs: a scope has the key audit",
      "audit.audit_subjects: a scope has the key audit",
    ]);
    expect(tablesWithoutEntry(TABLE_DECLARATIONS, REGISTRY, {})).toEqual([
      "audit.audit_logs",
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
    expect("noWritePath" in REGISTRY.memberships).toBe(true);
    expect("noWritePath" in REGISTRY.organizations).toBe(true);
    expect("noWritePath" in REGISTRY.projects).toBe(false);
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
