import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  analysePublicSurfaces,
  compareWithAllowlist,
  compareWithKnownGaps,
  type KnownGap,
  type SurfaceViolation,
} from "../src/db-surface/check.js";

// Decision note N71 and exceptions-register row #18: nothing an app can import from @saas/db may be a
// way to run raw SQL or to reach a connection. The check reads the types of packages/db/src/index.ts, so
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
const virtualDir = path.join(dbRoot, "src", "__virtual__");

/** Row #18: createJobs returns a PgBoss, and PgBoss#getDb().executeSql() runs raw SQL. Close this
 * before any app imports createJobs, and delete the entry in the same change. */
const KNOWN_GAPS: KnownGap[] = [{ exportName: "createJobs", detailIncludes: 'the member "getDb"' }];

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
/** The frozen allowlist of export names (note N73): edited only in the change that adds or removes an export. */
const allowed = JSON.parse(
  readFileSync(path.join(repoRoot, "tools", "src", "db-surface", "allowed-exports.json"), "utf8"),
) as string[];
// Controls for the allowlist: copies of the real entry (two folders below src, so the relative imports are moved up
// two levels) with one export added and one removed. They share the program of the controls below.
const copyOfReal = realText.replaceAll('from "./', 'from "../../');
const nameControls = {
  "adds an export nobody listed": `${copyOfReal}\nexport const surprise = 1;\n`,
  "removes a listed export": copyOfReal.replace(/^export \{ enqueue \} from .*\n/m, ""),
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
    "returns a PgBoss (the real leak of row #18)",
    'import type { PgBoss } from "pg-boss";\nexport function jobs(): PgBoss { throw new Error(); }',
    "jobs",
    'member "getDb"',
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
      ...controls.map((_, index) => entryOf(index)),
      ...(Object.keys(nameControls) as (keyof typeof nameControls)[]).map(nameEntry),
    ],
    tsconfig,
    virtualFiles,
  });
  results = analysis.violations;
  exportNames = analysis.exportNames;
}, 120_000);

describe("the real public entry of @saas/db", () => {
  it("has exactly the known gaps and no other leak (row #18)", () => {
    const { unexpected, closed } = compareWithKnownGaps(results.get(realEntry)!, KNOWN_GAPS);
    expect(unexpected, "a leak nobody registered").toEqual([]);
    expect(
      closed,
      "a registered gap that is gone: remove it from KNOWN_GAPS and from row #18",
    ).toEqual([]);
  });

  it("flags createJobs because the PgBoss it returns can run SQL text", () => {
    expect(results.get(realEntry)).toEqual([
      expect.objectContaining({
        exportName: "createJobs",
        detail: expect.stringContaining("getDb"),
      }),
    ]);
  });

  it("exposes the package only through its root: package.json#exports has no subpath", () => {
    const manifest = JSON.parse(readFileSync(path.join(dbRoot, "package.json"), "utf8")) as {
      exports: Record<string, unknown>;
    };
    expect(Object.keys(manifest.exports)).toEqual(["."]);
  });

  it("refuses a deep import at resolution time too, which is the second guard of boundary:db-deep", () => {
    const fromApi = createRequire(path.join(repoRoot, "apps", "api", "package.json"));
    for (const deep of [
      "@saas/db/dist/src/migrate.js",
      "@saas/db/src/index.ts",
      "@saas/db/package.json",
    ]) {
      expect(() => fromApi.resolve(deep), deep).toThrow(
        expect.objectContaining({ code: "ERR_PACKAGE_PATH_NOT_EXPORTED" }),
      );
    }
    // The root is exported: if the package is built it resolves, if not it is a missing file, and
    // either way it is not refused by the exports map.
    try {
      fromApi.resolve("@saas/db");
    } catch (error) {
      expect((error as { code?: string }).code).toBe("MODULE_NOT_FOUND");
    }
  });
});

describe("the frozen allowlist of export names (note N73)", () => {
  it("the real entry exports exactly the names on the list: none added, none removed", () => {
    expect(compareWithAllowlist(exportNames.get(realEntry)!, allowed)).toEqual({
      added: [],
      removed: [],
    });
  });

  it("the list is sorted, has no duplicate, and is not empty (so an empty list cannot pass)", () => {
    expect(allowed.length).toBeGreaterThan(30);
    expect(allowed).toEqual([...allowed].sort());
    expect(new Set(allowed).size).toBe(allowed.length);
  });

  it("has the names of the scoped layer, and none of its internals", () => {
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

  it("negative control: an entry that adds an export nobody listed is reported as added", () => {
    const names = exportNames.get(nameEntry("adds an export nobody listed"))!;
    expect(compareWithAllowlist(names, allowed)).toEqual({ added: ["surprise"], removed: [] });
  });

  it("negative control: an entry that removes a listed export is reported as removed", () => {
    const names = exportNames.get(nameEntry("removes a listed export"))!;
    expect(compareWithAllowlist(names, allowed)).toEqual({ added: [], removed: ["enqueue"] });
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

  it("the copy of the real entry reports the new leak and, besides the known gap, nothing else", () => {
    const index = controls.findIndex((c) => c.name.startsWith("is a copy of the real entry"));
    const { unexpected } = compareWithKnownGaps(results.get(entryOf(index))!, KNOWN_GAPS);
    expect(names(unexpected)).toEqual(["sql"]);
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

describe("the known-gap list cannot hide a change", () => {
  const found: SurfaceViolation = {
    exportName: "createJobs",
    detail: 'its type has the member "getDb"',
  };

  it("reports a leak that is not on the list", () => {
    expect(compareWithKnownGaps([found], []).unexpected).toEqual([found]);
  });

  it("reports a listed gap that no longer exists, so it has to be removed from the list", () => {
    expect(compareWithKnownGaps([], KNOWN_GAPS).closed).toEqual(KNOWN_GAPS);
  });

  it("does not let a listed name cover a different leak", () => {
    const swapped: SurfaceViolation = { exportName: "createJobs", detail: "it is declared in pg" };
    const { unexpected, closed } = compareWithKnownGaps([swapped], KNOWN_GAPS);
    expect(unexpected).toEqual([swapped]);
    expect(closed).toEqual(KNOWN_GAPS);
  });

  it("accepts the listed gap exactly", () => {
    expect(compareWithKnownGaps([found], KNOWN_GAPS)).toEqual({ unexpected: [], closed: [] });
  });
});
