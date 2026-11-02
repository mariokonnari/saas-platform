import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";

// Decision D6 (note N120): the cross-tenant leak suite, packages/db/test/leak, may not write SQL or open a
// connection. Raw SQL lives only in packages/db/test/support, so that every direct read of the database is a
// named function a reviewer can read, and the tests themselves read as attacks through the public API.
//
// The rule is a scoped lint profile ("packages-db-leak" in eslint.config.js). The fixtures
// (tools/lint-fixtures/packages/db/test/leak/) are linted by lint-boundaries.test.ts; THIS file is the meta-test
// of the scope: the same text is banned inside the folder and allowed beside it, so the profile can neither
// leak out to the support folder nor miss a new file inside the leak folder.

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
// The first ESLint run in a process loads the whole config and the TypeScript parser (see lint-db-exceptions.test.ts).
const TIMEOUT = 180_000;
const IN_PACKAGE_TAGS = ["boundary:raw-sql", "boundary:connection", "boundary:raw-call"];

let eslint: ESLint;
beforeAll(() => {
  eslint = new ESLint({ cwd: repoRoot });
}, 60_000);

const VIOLATIONS = [
  'import { sql } from "drizzle-orm";',
  'import pg from "pg";',
  "export const a = (c: C) => c.query('select 1');",
  "export const b = (tx: Tx) => tx.execute(q);",
  "export const c = [sql, pg];",
].join("\n");

async function tagsAt(relativePath: string, text = VIOLATIONS): Promise<string[]> {
  const [result] = await eslint.lintText(text, { filePath: path.join(repoRoot, relativePath) });
  return [
    ...new Set(
      result!.messages
        .map((m) => /\[([\w:-]+)\]/.exec(m.message)?.[1])
        .filter((tag): tag is string => tag !== undefined && IN_PACKAGE_TAGS.includes(tag)),
    ),
  ].sort();
}

describe("decision D6: the leak suite has no raw SQL, and the support folder may", () => {
  it(
    "inside packages/db/test/leak the sql tag, pg and the raw calls are all banned, in a test file and in a helper",
    async () => {
      const expected = [...IN_PACKAGE_TAGS].sort();
      expect(await tagsAt("packages/db/test/leak/new-attack.test.ts")).toEqual(expected);
      expect(await tagsAt("packages/db/test/leak/helper.ts")).toEqual(expected);
      expect(await tagsAt("packages/db/test/leak/nested/deeper.test.ts")).toEqual(expected);
    },
    TIMEOUT,
  );

  it(
    "the same text is allowed in packages/db/test/support and in the other tests of packages/db",
    async () => {
      expect(await tagsAt("packages/db/test/support/leak-db.ts")).toEqual([]);
      expect(await tagsAt("packages/db/test/support/anything-new.ts")).toEqual([]);
      expect(await tagsAt("packages/db/test/schema-constraints.test.ts")).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "the profile covers the folder and nothing that merely starts with its name",
    async () => {
      expect(await tagsAt("packages/db/test/leak-notes/helper.ts")).toEqual([]);
      expect(await tagsAt("packages/db/test/leakage.test.ts")).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "each form is banned on its own, so a single new form in the folder is caught",
    async () => {
      const alone: [string, string][] = [
        ['import { sql } from "drizzle-orm";\nexport const x = sql;', "boundary:raw-sql"],
        ['import pg from "pg";\nexport const x = pg;', "boundary:connection"],
        ["export const x = (c: C) => c.query('select 1');", "boundary:raw-call"],
        ["export const x = (db: Db) => db.$client;", "boundary:raw-call"],
      ];
      for (const [text, tag] of alone) {
        expect(await tagsAt("packages/db/test/leak/one-form.test.ts", text), text).toEqual([tag]);
      }
    },
    TIMEOUT,
  );

  it(
    "the real files of the leak folder lint clean, and the folder is not empty (so an empty list cannot pass)",
    async () => {
      const folder = path.join(repoRoot, "packages", "db", "test", "leak");
      const files = readdirSync(folder).filter((name) => name.endsWith(".ts"));
      expect(files).toEqual(
        expect.arrayContaining(["projects.test.ts", "registry.ts", "registry.test.ts"]),
      );
      const results = await eslint.lintFiles(files.map((name) => path.join(folder, name)));
      for (const result of results) expect(result.messages, result.filePath).toEqual([]);
    },
    TIMEOUT,
  );
});
