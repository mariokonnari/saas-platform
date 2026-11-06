import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  analysePublicSurfaces,
  compareWithAllowlist,
  type SurfaceViolation,
} from "../src/db-surface/check.js";

// Decision note N71: nothing an app can import from @saas/db may be a way to run raw SQL or to reach a connection.
// Since the jobs facade (exceptions-register row #18 closed, ADR 0005 amendment of 2026-11-02) there is no known gap
// left: BOTH entries (`@saas/db`, index.ts, and `@saas/db/ops`, ops.ts) must have no violation at all, and a pg-boss
// type counts as one. The check reads the types of the two entries, so
// it sees what a function returns, which no lint rule can. Every negative control is an entry that
// exists only in memory, so no leaky file sits in the repository.
//
// All entries (the real one and every control) are checked in ONE compiler program. Reading the types of
// drizzle-orm and pg is the expensive part, and a program per control starved the database tests that
// run beside this one (shown: with 18 programs, `pnpm test` timed out in packages/db; with one it did not).
//
// What this does NOT cover: parameter types, `any`, and a gap deeper than four levels (see check.ts).
// The frozen allowlist of export names planned for the data foundation is the second layer.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const dbRoot = path.join(repoRoot, "packages", "db");
const tsconfig = path.join(dbRoot, "tsconfig.json");
const realEntry = path.join(dbRoot, "src", "index.ts");
const opsEntry = path.join(dbRoot, "src", "ops.ts");
const virtualDir = path.join(dbRoot, "src", "__virtual__");

interface Control {
  name: string;
  /** The files of this control, relative to its own folder. `entry.ts` is the public entry. */
  files: Record<string, string>;
  /** The export that must be flagged, and a piece of the reason, or null for a clean control. */
  flagged: { exportName: string; why: string } | null;
}

const leak = (
  name: string,
  files: Record<string, string> | string,
  exportName: string,
  why: string,
) =>
  ({
    name,
    files: typeof files === "string" ? { "entry.ts": files } : files,
    flagged: { exportName, why },
  }) satisfies Control;
const clean = (name: string, text: string): Control => ({
  name,
  files: { "entry.ts": text },
  flagged: null,
});

const realText = readFileSync(realEntry, "utf8");
const opsText = readFileSync(opsEntry, "utf8");
/** The frozen allowlists of export names (note N73), one for each entry: edited only in the change that adds or removes an export. */
const readAllowed = (file: string) =>
  JSON.parse(
    readFileSync(path.join(repoRoot, "tools", "src", "db-surface", file), "utf8"),
  ) as string[];
const allowed = readAllowed("allowed-exports.json");
const allowedOps = readAllowed("allowed-exports-ops.json");
// Controls for the allowlist: copies of the real entry (two folders below src, so the relative imports are moved up
// two levels) with one export added and one removed. They share the program of the controls below.
const copyOfReal = realText.replaceAll('from "./', 'from "../../');
const copyOfOps = opsText.replaceAll('from "./', 'from "../../');
const nameControls = {
  "adds an export nobody listed": `${copyOfReal}\nexport const surprise = 1;\n`,
  "removes a listed export": copyOfReal.replace(/^export \{ verifyMembership \} from .*\n/m, ""),
  "ops adds an export nobody listed": `${copyOfOps}\nexport const surprise = 1;\n`,
  "ops removes a listed export": copyOfOps.replace(/^export \{ ROLE_NAMES \} from .*\n/m, ""),
} as const;

const controls: Control[] = [
  leak("re-exports sql", 'export { sql } from "drizzle-orm";', "sql", "name"),
  leak(
    "re-exports sql under a harmless name",
    'export { sql as helper } from "drizzle-orm";',
    "helper",
    "declared in drizzle-orm",
  ),
  leak(
    "re-exports the Pool class under a harmless name",
    'export { Pool as Thing } from "pg";',
    "Thing",
    "declared in",
  ),
  leak(
    "exports a pool instance",
    'import pg from "pg";\nexport const shared = new pg.Pool();',
    "shared",
    "declared in",
  ),
  leak(
    "has a function that returns a Pool",
    'import type { Pool } from "pg";\nexport function open(): Pool { throw new Error(); }',
    "open",
    "returned value",
  ),
  leak(
    "has an async function that returns Promise<Client>",
    'import type { Client } from "pg";\nexport async function open(): Promise<Client> { throw new Error(); }',
    "open",
    "type argument",
  ),
  leak(
    "returns a connection nested in an object",
    'import type { PoolClient } from "pg";\nexport async function open(): Promise<{ inner: { conn: PoolClient } }> { throw new Error(); }',
    "open",
    "declared in",
  ),
  leak(
    "returns a union with a Pool",
    'import type { Pool } from "pg";\nexport function maybe(): Pool | undefined { return undefined; }',
    "maybe",
    "declared in",
  ),
  leak(
    "returns an array of Pools",
    'import type { Pool } from "pg";\nexport function many(): Pool[] { return []; }',
    "many",
    "declared in",
  ),
  leak(
    "returns a Drizzle database",
    'import type { NodePgDatabase } from "drizzle-orm/node-postgres";\nexport function open(): NodePgDatabase { throw new Error(); }',
    "open",
    "declared in drizzle-orm",
  ),
  leak(
    "returns an SQL object",
    'import type { SQL } from "drizzle-orm";\nexport function build(): SQL { throw new Error(); }',
    "build",
    "declared in drizzle-orm",
  ),
  leak(
    "re-exports everything from a module that leaks",
    { "entry.ts": 'export * from "./leaky.js";', "leaky.ts": 'export { sql } from "drizzle-orm";' },
    "sql",
    "name",
  ),
  leak(
    "exports a function named execute",
    "export function execute(text: string): Promise<void> { return Promise.resolve(); }",
    "execute",
    "name",
  ),
  leak(
    "exports a function named getPool, whatever it returns",
    "export function getPool(): unknown { return undefined; }",
    "getPool",
    "name",
  ),
  leak(
    "exports an object with an executeSql method under a harmless name",
    "export const helper = { run(): void {}, executeSql(text: string): void {} };",
    "helper",
    'member "executeSql"',
  ),
  leak(
    "returns a PgBoss (the leak that row #18 registered)",
    'import type { PgBoss } from "pg-boss";\nexport function jobs(): PgBoss { throw new Error(); }',
    "jobs",
    "declared in pg-boss",
  ),
  leak(
    "returns a pg-boss type that has no SQL member (a Job), which still counts",
    'import type { Job } from "pg-boss";\nexport function one(): Job { throw new Error(); }',
    "one",
    "declared in pg-boss",
  ),
  leak(
    "re-exports a pg-boss class under a harmless name",
    'export { PgBoss as Queue } from "pg-boss";',
    "Queue",
    "declared in pg-boss",
  ),
  leak(
    "has a property of a pg-boss type, one level down",
    'import type { Job } from "pg-boss";\nexport interface Holder { inner: { job: Job } }',
    "Holder",
    "declared in pg-boss",
  ),
  leak(
    "exports an interface with a connection property",
    'import type { Pool } from "pg";\nexport interface Handle { owner: Pool }',
    "Handle",
    "declared in",
  ),
  // The control the plan names: a copy of the real entry that also exports sql. The copy sits two
  // folders below src, so its relative imports are moved up two levels to reach the real modules.
  leak(
    "is a copy of the real entry that also exports sql",
    `${realText.replaceAll('from "./', 'from "../../')}\nexport { sql } from "drizzle-orm";\n`,
    "sql",
    "name",
  ),
  clean(
    "is plain functions, types and constants",
    [
      "export type Id = string;",
      "export interface Options { name: string; limit?: number }",
      "export const LIMIT = 3;",
      "export function ok(options: Options): Promise<Id> { return Promise.resolve(options.name); }",
    ].join("\n"),
  ),
  clean(
    "takes a banned type as a parameter (taking an SQL object is not handing one out)",
    'import type { SQL } from "drizzle-orm";\nexport function takes(query: SQL): string { return String(query); }',
  ),
];

const entryOf = (index: number) => path.join(virtualDir, `c${index}`, "entry.ts");
const nameEntry = (key: keyof typeof nameControls) =>
  path.join(virtualDir, `n-${key.replaceAll(" ", "-")}`, "entry.ts");
let results: Map<string, SurfaceViolation[]>;
let exportNames: Map<string, string[]>;
const names = (violations: SurfaceViolation[]) => violations.map((v) => v.exportName);

beforeAll(() => {
  const virtualFiles: Record<string, string> = {};
  controls.forEach((control, index) => {
    for (const [file, text] of Object.entries(control.files)) {
      virtualFiles[path.join(virtualDir, `c${index}`, file)] = text;
    }
  });
  for (const key of Object.keys(nameControls) as (keyof typeof nameControls)[]) {
    virtualFiles[nameEntry(key)] = nameControls[key];
  }
  const analysis = analysePublicSurfaces({
    entries: [
      realEntry,
      opsEntry,
      ...controls.map((_, index) => entryOf(index)),
      ...(Object.keys(nameControls) as (keyof typeof nameControls)[]).map(nameEntry),
    ],
    tsconfig,
    virtualFiles,
  });
  results = analysis.violations;
  exportNames = analysis.exportNames;
}, 120_000);

describe("the real public entries of @saas/db", () => {
  it.each([
    ["@saas/db", realEntry],
    ["@saas/db/ops", opsEntry],
  ])("%s has no violation at all: no known gap is left (row #18 is closed)", (_name, entry) => {
    expect(results.get(entry)).toEqual([]);
  });

  it("no longer exports createJobs, installJobsSchema, the spike's enqueue helper or any pg-boss type, from either entry", () => {
    for (const entry of [realEntry, opsEntry]) {
      const exported = exportNames.get(entry)!;
      for (const gone of [
        "createJobs",
        "JobsOptions",
        "installJobsSchema",
        "enqueue",
        "EnqueueOptions",
        "PgBoss",
      ]) {
        expect(exported, `${gone} in ${entry}`).not.toContain(gone);
      }
    }
  });

  it("the two entries share no name: what an app imports and what only apps/ops imports are disjoint", () => {
    const app = new Set(exportNames.get(realEntry)!);
    expect(exportNames.get(opsEntry)!.filter((name) => app.has(name))).toEqual([]);
  });

  it("the app entry exports none of the ops names (migrate, bootstrap, the pg-boss schema)", () => {
    const exported = exportNames.get(realEntry)!;
    for (const name of [
      "migrateDatabase",
      "runMigrations",
      "bootstrapRoles",
      "installJobsSchema",
      "ROLE_NAMES",
    ]) {
      expect(exported, name).not.toContain(name);
    }
  });

  it("exposes the package through exactly two entries: package.json#exports is the root and ./ops", () => {
    const manifest = JSON.parse(readFileSync(path.join(dbRoot, "package.json"), "utf8")) as {
      exports: Record<string, unknown>;
    };
    expect(Object.keys(manifest.exports)).toEqual([".", "./ops"]);
  });

  it("refuses a deep import at resolution time too, which is the second guard of boundary:db-deep", () => {
    const fromApi = createRequire(path.join(repoRoot, "apps", "api", "package.json"));
    for (const deep of [
      "@saas/db/dist/src/migrate.js",
      "@saas/db/dist/src/ops.js",
      "@saas/db/src/index.ts",
      "@saas/db/src/ops.ts",
      "@saas/db/ops.js",
      "@saas/db/ops/migrate.js",
      "@saas/db/package.json",
    ]) {
      expect(() => fromApi.resolve(deep), deep).toThrow(
        expect.objectContaining({ code: "ERR_PACKAGE_PATH_NOT_EXPORTED" }),
      );
    }
    // The two entries are exported: if the package is built they resolve, if not it is a missing file, and
    // either way they are not refused by the exports map.
    for (const entry of ["@saas/db", "@saas/db/ops"]) {
      try {
        fromApi.resolve(entry);
      } catch (error) {
        expect((error as { code?: string }).code, entry).toBe("MODULE_NOT_FOUND");
      }
    }
  });
});

describe("the frozen allowlists of export names (note N73), one for each entry", () => {
  it.each([
    ["@saas/db", realEntry, () => allowed],
    ["@saas/db/ops", opsEntry, () => allowedOps],
  ])("%s exports exactly the names on its list: none added, none removed", (_name, entry, list) => {
    expect(compareWithAllowlist(exportNames.get(entry)!, list())).toEqual({
      added: [],
      removed: [],
    });
  });

  it.each([
    ["@saas/db", () => allowed, 10],
    ["@saas/db/ops", () => allowedOps, 10],
  ])(
    "the list of %s is sorted, has no duplicate, and is not empty (so an empty list cannot pass)",
    (_name, list, least) => {
      expect(list().length).toBeGreaterThanOrEqual(least);
      expect(list()).toEqual([...list()].sort());
      expect(new Set(list()).size).toBe(list().length);
    },
  );

  it("the app list has the names of the scoped layer, and none of its internals", () => {
    for (const name of [
      "createDatabase",
      "verifyMembership",
      "withOrganization",
      "withUnscoped",
      "VerifiedContext",
    ]) {
      expect(allowed, name).toContain(name);
    }
    for (const internal of [
      "databaseFromPool",
      "readOnce",
      "assertIssued",
      "attachReader",
      "organizationScope",
      "usersScope",
    ]) {
      expect(exportNames.get(realEntry), internal).not.toContain(internal);
    }
  });

  it("the ops list has the commands of apps/ops, and the two lists share no name", () => {
    for (const name of ["bootstrapRoles", "migrateDatabase", "ensureQueues", "ROLE_NAMES"]) {
      expect(allowedOps, name).toContain(name);
    }
    expect(allowed.filter((name) => allowedOps.includes(name))).toEqual([]);
  });

  it("negative control: an app entry that adds an export nobody listed is reported as added", () => {
    const names = exportNames.get(nameEntry("adds an export nobody listed"))!;
    expect(compareWithAllowlist(names, allowed)).toEqual({ added: ["surprise"], removed: [] });
  });

  it("negative control: an app entry that removes a listed export is reported as removed", () => {
    const names = exportNames.get(nameEntry("removes a listed export"))!;
    expect(compareWithAllowlist(names, allowed)).toEqual({
      added: [],
      removed: ["verifyMembership"],
    });
  });

  it("negative control: an ops entry that adds an export nobody listed is reported as added", () => {
    const names = exportNames.get(nameEntry("ops adds an export nobody listed"))!;
    expect(compareWithAllowlist(names, allowedOps)).toEqual({ added: ["surprise"], removed: [] });
  });

  it("negative control: an ops entry that removes a listed export is reported as removed", () => {
    const names = exportNames.get(nameEntry("ops removes a listed export"))!;
    expect(compareWithAllowlist(names, allowedOps)).toEqual({ added: [], removed: ["ROLE_NAMES"] });
  });

  it("negative control: an ops name added to the app entry is reported as added", () => {
    const names = [...exportNames.get(realEntry)!, "migrateDatabase"];
    expect(compareWithAllowlist(names, allowed)).toEqual({
      added: ["migrateDatabase"],
      removed: [],
    });
  });

  it("a renamed export shows as one added and one removed", () => {
    expect(compareWithAllowlist(["b", "c"], ["a", "c"])).toEqual({ added: ["b"], removed: ["a"] });
  });
});

describe("negative controls: an entry that leaks must fail", () => {
  const leaks = controls
    .map((control, index) => ({ control, index }))
    .filter(({ control }) => control.flagged !== null);

  it.each(leaks.map(({ control, index }) => [control.name, index] as const))(
    "an entry that %s is flagged",
    (_name, index) => {
      const { exportName, why } = controls[index]!.flagged!;
      const violations = results.get(entryOf(index))!;
      expect(names(violations)).toContain(exportName);
      expect(violations.find((v) => v.exportName === exportName)!.detail).toContain(why);
    },
  );

  it("the copy of the real entry reports the new leak and nothing else (the real entry has none)", () => {
    const index = controls.findIndex((c) => c.name.startsWith("is a copy of the real entry"));
    expect(names(results.get(entryOf(index))!)).toEqual(["sql"]);
  });
});

describe("positive controls: a clean entry must pass", () => {
  const cleans = controls
    .map((control, index) => ({ control, index }))
    .filter(({ control }) => control.flagged === null);

  it("has at least the controls this test relies on", () => {
    expect(cleans.length).toBe(2);
  });

  it.each(cleans.map(({ control, index }) => [control.name, index] as const))(
    "an entry that %s has no violation",
    (_name, index) => {
      expect(results.get(entryOf(index))).toEqual([]);
    },
  );
});
