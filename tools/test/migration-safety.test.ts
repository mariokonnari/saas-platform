import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { contractAfter } from "../src/deploy/plan.js";
import {
  migrationProblems,
  statementsOf,
  unsafeStatements,
} from "../src/policy/migration-safety.js";

// Going-public stop 5, D6 (note N446): the pipeline migrates before it deploys and rolls back without migrating, so a migration must
// leave a schema the previous version still works on. The migrations of the repository are checked, and every refused form is shown
// being refused.

const folder = path.join(fileURLToPath(new URL("../../", import.meta.url)), "packages/db/drizzle");
const COMMIT = "a".repeat(40);

describe("the repository's migrations", () => {
  const files = new Map(
    readdirSync(folder)
      .filter((name) => name.endsWith(".sql"))
      .map((name) => [name, readFileSync(path.join(folder, name), "utf8")]),
  );

  it("are all safe for the version before them, or say after which commit", () => {
    expect(files.size).toBeGreaterThanOrEqual(10);
    expect(migrationProblems(files)).toEqual([]);
  });

  it("negative control: the same folder with one DROP added as the next migration fails, by name", () => {
    const next = new Map([...files, ["9999_drop.sql", 'DROP TABLE "projects";']]);
    expect(migrationProblems(next)).toEqual([
      '9999_drop.sql: an older version may not survive: DROP TABLE "projects"',
    ]);
  });

  it("the rule starts at 0010, and a file that is not named like a migration is refused", () => {
    const drop = 'DROP TABLE "projects";';
    expect(migrationProblems(new Map([["0009_a.sql", drop]]))).toEqual([]);
    expect(migrationProblems(new Map([["0010_a.sql", drop]]))).toHaveLength(1);
    expect(migrationProblems(new Map([["fix.sql", "GRANT SELECT ON a TO b;"]]))).toHaveLength(1);
  });

  it("real forms: the older migrations that only add would pass it, so it is not a rule nothing can meet", () => {
    for (const name of [...files.keys()].filter((file) => /^000[3-9]/.test(file))) {
      expect(unsafeStatements(files.get(name)!), name).toEqual([]);
    }
  });
});

describe("what an older version may not survive", () => {
  it.each([
    'DROP TABLE "projects"',
    'DROP INDEX "projects_name_idx"',
    'DROP SCHEMA "audit" CASCADE',
    'ALTER TABLE "projects" DROP COLUMN "name"',
    'ALTER TABLE "projects" RENAME COLUMN "name" TO "title"',
    'ALTER TABLE "projects" RENAME TO "works"',
    'ALTER TABLE "projects" ALTER COLUMN "name" SET DATA TYPE integer',
    'ALTER TABLE "projects" ALTER COLUMN "name" SET NOT NULL',
    'ALTER TABLE "projects" ALTER COLUMN "name" DROP DEFAULT',
    'ALTER TABLE "projects" ALTER COLUMN "name" DROP NOT NULL',
    'ALTER TABLE "projects" ADD COLUMN "code" text NOT NULL',
    `ALTER TABLE "projects" ADD COLUMN "code" text DEFAULT '' NOT NULL UNIQUE`,
    'ALTER TABLE "projects" ADD COLUMN "a" text, DROP COLUMN "name"',
    'ALTER TABLE "projects" ADD CONSTRAINT "c" CHECK (length("name") > 3)',
    'ALTER TABLE "projects" ENABLE ROW LEVEL SECURITY',
    'CREATE UNIQUE INDEX "u" ON "projects" ("name")',
    'CREATE TRIGGER "t" BEFORE UPDATE ON "projects" FOR EACH ROW EXECUTE FUNCTION "f"()',
    'CREATE OR REPLACE FUNCTION "f"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN END $$',
    'REVOKE SELECT ON "projects" FROM saas_runtime',
    'UPDATE "projects" SET "name" = upper("name")',
    'DELETE FROM "projects"',
    'TRUNCATE "projects"',
    `DO $$ BEGIN EXECUTE 'DROP TABLE projects'; END $$`,
    "SELECT pg_catalog.setval('s', 1)",
  ])("refused: %s", (statement) => {
    expect(unsafeStatements(`GRANT SELECT ON "a" TO b;\n${statement};`)).toHaveLength(1);
  });

  it("not fooled: IF NOT EXISTS does not make a table new, and a comment or a string does not hide or invent a statement", () => {
    const alter = 'ALTER TABLE "projects" DROP COLUMN "name"';
    expect(unsafeStatements(`CREATE TABLE IF NOT EXISTS "projects" (id int); ${alter};`)).toEqual([
      alter,
    ]);
    expect(unsafeStatements(`CREATE TABLE "other" (id int); ${alter};`)).toEqual([alter]);
    expect(unsafeStatements(`CREATE TABLE "x"."projects" (id int); ${alter};`)).toEqual([alter]);
    expect(unsafeStatements(`/* CREATE TABLE "projects" (id int); */ ${alter};`)).toEqual([alter]);
    expect(unsafeStatements(`-- it's fine\n${alter};\n-- isn't it`)).toEqual([alter]);
    expect(unsafeStatements(`COMMENT ON TABLE "projects" IS 'a; DROP TABLE x; b';`)).toEqual([]);
  });
});

describe("what it lets through", () => {
  it.each([
    'CREATE TABLE "n" ("id" uuid PRIMARY KEY)',
    'CREATE INDEX "i" ON "projects" ("name")',
    'GRANT SELECT ("a", "b") ON "projects" TO saas_runtime',
    'ALTER TABLE "projects" ADD COLUMN "note" text',
    'ALTER TABLE "projects" ADD COLUMN "price" numeric(10, 2)',
    'ALTER TABLE "projects" ADD COLUMN "n" integer DEFAULT 0 NOT NULL',
    `ALTER TABLE "projects" ALTER COLUMN "name" SET DEFAULT 'x'`,
  ])("allowed: %s", (statement) => {
    expect(unsafeStatements(`${statement};--> statement-breakpoint`)).toEqual([]);
  });

  it("anything on a table or function made in the same migration", () => {
    const sql = `CREATE TABLE "app"."n" ("id" uuid, "o" uuid);--> statement-breakpoint
ALTER TABLE "app"."n" ADD CONSTRAINT "fk" FOREIGN KEY ("o") REFERENCES "organizations"("id");--> statement-breakpoint
CREATE UNIQUE INDEX "u" ON "app"."n" USING btree ("o");--> statement-breakpoint
CREATE FUNCTION "app"."f"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no; never'; END $$;
REVOKE EXECUTE ON FUNCTION "app"."f"() FROM PUBLIC;
CREATE TRIGGER "t" BEFORE UPDATE OR DELETE ON "app"."n" FOR EACH ROW EXECUTE FUNCTION "app"."f"();`;
    expect(statementsOf(sql)).toHaveLength(6);
    expect(unsafeStatements(sql)).toEqual([]);
  });

  it("a refused statement under the header, which must be the first line and a whole commit; the deploy plan reads the same line", () => {
    const drop = 'DROP TABLE "projects";';
    const header = `-- contract-after: ${COMMIT}\n`;
    expect(unsafeStatements(header + drop)).toEqual([]);
    expect(unsafeStatements((header + drop).replaceAll("\n", "\r\n"))).toEqual([]);
    expect(contractAfter(header + drop)).toBe(COMMIT);
    for (const not of [`\n${header}`, "-- contract-after: abc123\n", "-- contract-after: soon\n"]) {
      expect(unsafeStatements(not + drop), not).toHaveLength(1);
    }
  });
});
