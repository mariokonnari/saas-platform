import { cpSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type pg from "pg";
import { afterAll, describe, expect, inject, it } from "vitest";
import { migrateDatabase } from "../src/migrate.js";
import { ROLE_NAMES } from "../src/roles/names.js";
import { PERMISSION_DENIED, refused } from "./support/failure.js";
import {
  compareGrants,
  describeDiff,
  isClean,
  MANIFEST_PATH,
  readManifest,
  snapshotGrants,
  writeManifest,
} from "./support/grants.js";
import { trackClones, type CloneDatabase } from "./support/harness.js";
import { makeScratchFolder } from "./support/kit.js";

// The grants manifest (step c2, sub-step 3; decision D2 of note N81). `packages/db/grants-manifest.txt` lists
// every schema, table, sequence and function outside the system schemas, with its owner and the privileges of
// everyone but the owner. These tests read the same facts from the catalog of a freshly migrated clone and
// compare them with the file in both directions, and the controls show that each kind of difference is seen:
//   * a scratch migration that adds a table and grants nothing (the case the manifest exists for);
//   * a table that WAS granted, but nobody wrote it into the manifest;
//   * a privilege added, and a privilege taken away, by hand;
//   * a manifest line for an object that does not exist.
// The manifest says what we intend, so its text is also checked on its own: a rewrite that gave the erasure
// role anything, or PUBLIC a table, fails here even though it would match the database.

const SLOW = { timeout: 300_000 };
const template = inject("saasTemplate");
const clones = trackClones(template);
afterAll(() => clones.finish(), 120_000);

async function snapshotOf(clone: CloneDatabase): Promise<string[]> {
  const admin = await clone.connect("admin");
  try {
    return await snapshotGrants(admin);
  } finally {
    await admin.end();
  }
}

async function asMigration<T>(clone: CloneDatabase, run: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = await clone.connect("migration");
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

const manifestText = () => readManifest();
const lineFor = (key: string) =>
  manifestText()
    .split("\n")
    .find((line) => line.startsWith(`${key} owner=`));

describe(
  "the committed manifest matches a freshly migrated clone, in both directions",
  SLOW,
  () => {
    it("every object in the database is in the manifest with the same owner and privileges, and the reverse", async () => {
      const clone = await clones.create();
      const actual = await snapshotOf(clone);
      if (process.env["GRANTS_MANIFEST_WRITE"] === "1") {
        writeManifest(actual);
        throw new Error(
          `GRANTS_MANIFEST_WRITE=1: ${MANIFEST_PATH} was rewritten from a migrated clone (${actual.length} objects). ` +
            "This test fails on purpose, so a rewrite never passes by itself: read `git diff`, then run again without the variable.",
        );
      }
      const diff = compareGrants(manifestText(), actual);
      expect(
        isClean(diff),
        `the grants manifest and the database differ:\n${describeDiff(diff)}`,
      ).toBe(true);
      expect(actual.length).toBeGreaterThan(20); // the comparison saw the real schema, not an empty one
    });

    it("the migration has been run on the clone's template exactly as `ops migrate` does: a second run changes no grant", async () => {
      const clone = await clones.create();
      const before = await snapshotOf(clone);
      await migrateDatabase({ connectionString: clone.url.migration }); // the same code path as the command
      expect(await snapshotOf(clone)).toEqual(before); // idempotent: nothing was added, nothing taken
    });
  },
);

describe("the manifest says what we intend (checked on the file, not on the database)", () => {
  const lines = () =>
    manifestText()
      .split("\n")
      .filter((l) => l && !l.startsWith("#"));

  it("the runtime role has data access on the pg-boss tables and on nothing else but the schema it must use", () => {
    const tables = lines().filter((l) => /^(table|partitioned-table) pgboss\./.test(l));
    expect(tables.length).toBeGreaterThan(5);
    for (const line of tables) {
      expect(line, line).toContain(`${ROLE_NAMES.runtime}=DELETE,INSERT,SELECT,UPDATE `.trimEnd());
      expect(line, line).not.toMatch(/TRUNCATE|TRIGGER|REFERENCES/);
    }
    expect(lineFor("schema pgboss")).toContain(`${ROLE_NAMES.runtime}=USAGE`);
    expect(lineFor("schema pgboss")).not.toContain(`${ROLE_NAMES.runtime}=CREATE`);
    expect(lineFor("schema public")).not.toMatch(new RegExp(`${ROLE_NAMES.runtime}=[A-Z,]*CREATE`));
    // Nothing in the drizzle bookkeeping schema is reachable by the runtime role.
    for (const line of lines().filter((l) => /^\S+ drizzle[.\s]/.test(l))) {
      expect(line, line).not.toContain(ROLE_NAMES.runtime);
    }
  });

  it("the erasure role appears nowhere: it holds no privilege on any object yet (its table arrives with ADR 0010)", () => {
    expect(manifestText()).not.toContain(ROLE_NAMES.erasure);
  });

  it("PUBLIC holds nothing on a schema, table or sequence: it appears only on functions (the known limit of note N83)", () => {
    const withPublic = lines().filter((l) => l.includes("PUBLIC="));
    expect(withPublic.length).toBeGreaterThan(0); // the limit is real and listed, not hidden
    for (const line of withPublic) {
      expect(line, line).toMatch(/^function /);
      expect(line, line).toMatch(/PUBLIC=EXECUTE/);
    }
  });

  it("every object has an owner that is the migration role, except the public schema, which PostgreSQL gives to the database owner", () => {
    for (const line of lines()) {
      const owner = /owner=(\S+)/.exec(line)![1];
      if (line.startsWith("schema public ")) expect(owner).toBe("pg_database_owner");
      else expect(owner, line).toBe(ROLE_NAMES.migration);
    }
  });
});

describe("controls: each kind of difference is seen", SLOW, () => {
  it("a scratch migration that adds a table and grants nothing is reported as in the database and not in the manifest", async () => {
    const clone = await clones.create();
    const scratch = makeScratchFolder();
    try {
      const folder = path.join(scratch.dir, "drizzle");
      cpSync(path.join(path.dirname(MANIFEST_PATH), "drizzle"), folder, { recursive: true });
      writeFileSync(
        path.join(folder, "0001_scratch_no_grant.sql"),
        "CREATE TABLE scratch_no_grant (id int PRIMARY KEY, note text);\n",
      );
      const journalPath = path.join(folder, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
        entries: Array<{
          idx: number;
          version: string;
          when: number;
          tag: string;
          breakpoints: boolean;
        }>;
      };
      const last = journal.entries[journal.entries.length - 1]!;
      journal.entries.push({
        idx: last.idx + 1,
        version: last.version,
        when: last.when + 1000,
        tag: "0001_scratch_no_grant",
        breakpoints: true,
      });
      writeFileSync(journalPath, JSON.stringify(journal, null, 2));

      // The real migrate path, on the clone, as the migration role.
      await migrateDatabase({ connectionString: clone.url.migration, migrationsFolder: folder });

      const diff = compareGrants(manifestText(), await snapshotOf(clone));
      expect(isClean(diff)).toBe(false);
      expect(diff.notInManifest).toEqual([
        `table public.scratch_no_grant owner=${ROLE_NAMES.migration} grants: none`,
      ]);
      expect(diff.notInDatabase).toEqual([]);
      expect(diff.differs).toEqual([]);

      // And the missing grant is real: the runtime role cannot read the new table.
      const runtime = await clone.connect();
      try {
        const failure = await refused(() => runtime.query("SELECT 1 FROM scratch_no_grant"));
        expect(failure.code).toBe(PERMISSION_DENIED);
      } finally {
        await runtime.end();
      }
    } finally {
      scratch.remove();
    }
  });

  it("a table that WAS granted but is not in the manifest is still reported: the manifest is edited on purpose", async () => {
    const clone = await clones.create();
    await asMigration(clone, async (c) => {
      await c.query("CREATE TABLE reviewed_table (id int PRIMARY KEY)");
      await c.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON reviewed_table TO ${ROLE_NAMES.runtime}`,
      );
    });
    const diff = compareGrants(manifestText(), await snapshotOf(clone));
    expect(diff.notInManifest).toEqual([
      `table public.reviewed_table owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.runtime}=DELETE,INSERT,SELECT,UPDATE`,
    ]);
  });

  it("a privilege added by hand is reported as a difference, and so is one taken away", async () => {
    const clone = await clones.create();
    await asMigration(clone, async (c) => {
      await c.query(`GRANT TRUNCATE ON pgboss.job TO ${ROLE_NAMES.runtime}`);
      await c.query(`REVOKE DELETE ON pgboss.queue FROM ${ROLE_NAMES.runtime}`);
      await c.query(`GRANT SELECT ON pgboss.version TO ${ROLE_NAMES.erasure}`);
    });
    const diff = compareGrants(manifestText(), await snapshotOf(clone));
    expect(diff.notInManifest).toEqual([]);
    expect(diff.notInDatabase).toEqual([]);
    expect(diff.differs.map((d) => d.database.split(" owner=")[0]).sort()).toEqual([
      "partitioned-table pgboss.job",
      "table pgboss.queue",
      "table pgboss.version",
    ]);
    const job = diff.differs.find((d) => d.database.startsWith("partitioned-table pgboss.job "))!;
    expect(job.database).toContain("DELETE,INSERT,SELECT,TRUNCATE,UPDATE");
    const queue = diff.differs.find((d) => d.database.startsWith("table pgboss.queue "))!;
    expect(queue.database).toContain(`${ROLE_NAMES.runtime}=INSERT,SELECT,UPDATE`);
    const version = diff.differs.find((d) => d.database.startsWith("table pgboss.version "))!;
    expect(version.database).toContain(`${ROLE_NAMES.erasure}=SELECT`);
  });

  it("a grant on a function and on a sequence is seen too, and a dropped object is reported as in the manifest only", async () => {
    const clone = await clones.create();
    await asMigration(clone, async (c) => {
      await c.query("CREATE SEQUENCE scratch_seq");
      await c.query(`GRANT USAGE ON SEQUENCE scratch_seq TO ${ROLE_NAMES.runtime}`);
      await c.query("CREATE FUNCTION scratch_fn() RETURNS int LANGUAGE sql AS 'SELECT 1'");
      await c.query("REVOKE EXECUTE ON FUNCTION scratch_fn() FROM PUBLIC");
      await c.query("DROP TABLE pgboss.warning");
    });
    const diff = compareGrants(manifestText(), await snapshotOf(clone));
    expect(diff.notInManifest.sort()).toEqual([
      `function public.scratch_fn() owner=${ROLE_NAMES.migration} grants: none`,
      `sequence public.scratch_seq owner=${ROLE_NAMES.migration} grants: ${ROLE_NAMES.runtime}=USAGE`,
    ]);
    expect(diff.notInDatabase).toHaveLength(1);
    expect(diff.notInDatabase[0]).toMatch(/^table pgboss\.warning owner=/);
  });

  it("CONTROL: the clone of an untouched template is clean, so the differences above are the changes and nothing else", async () => {
    const clone = await clones.create();
    expect(isClean(compareGrants(manifestText(), await snapshotOf(clone)))).toBe(true);
  });
});
