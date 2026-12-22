import { cpSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { runMigrations } from "../src/ops.js";
import { dumpCatalog } from "./support/catalog.js";
import { trackThrowawayDatabases, type ThrowawayDatabase } from "./support/database.js";
import {
  listFiles,
  makeScratchFolder,
  packageRoot,
  pendingMigrations,
  realMigrations,
  realSchema,
  realSchemaTables,
  runKit,
  writeConfig,
} from "./support/kit.js";

// ADR 0007 amendment A1, RE-PROVED (audit foundation stop 1, the landing row of note N132): a hand-written
// `PARTITION BY` migration survives `drizzle-kit generate`. The test that showed it on the spike's stand-in was
// deleted with the spike (note N134); this one runs on a COPY of the REAL migrations folder, with the hand-written
// migration made the way the audit tables will be made (`generate --custom`, then the SQL written into the file).
// And decision D9 (note N257): the real drizzle.config.ts names `schemaFilter: ["public"]`, so the commands that read
// a database (`pull`, `studio`, and the banned `push`) never see schema `audit`. Each claim has a control.

const SLOW = { timeout: 300_000 };
const databases = trackThrowawayDatabases();
afterAll(() => databases.finish(), 120_000);

/**
 * The stand-in: a hand-written partitioned table in schema `audit`, plus one in `public`. Since stop 2 the copied folder
 * holds the real `0005_audit`, which creates the schema, so the stand-in (the next migration) only adds tables to it.
 */
const STAND_IN = `-- HAND-WRITTEN (audit foundation stop 1, the A1 re-proof): drizzle-kit cannot express PARTITION BY.
-- Schema audit comes from 0005_audit (stop 2).
CREATE TABLE "audit"."a1_events" (
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"organization_id" uuid NOT NULL REFERENCES "public"."organizations"("id"),
	CONSTRAINT "a1_events_pkey" PRIMARY KEY ("id", "occurred_at")
) PARTITION BY RANGE ("occurred_at");
--> statement-breakpoint
CREATE TABLE "audit"."a1_events_202611" PARTITION OF "audit"."a1_events" FOR VALUES FROM ('2026-11-01 00:00:00+00') TO ('2026-12-01 00:00:00+00');
--> statement-breakpoint
CREATE TABLE "audit"."a1_events_default" PARTITION OF "audit"."a1_events" DEFAULT;
--> statement-breakpoint
CREATE TABLE "audit"."a1_plain" ("id" uuid PRIMARY KEY);
--> statement-breakpoint
CREATE TABLE "public"."a1_public_events" (
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "a1_public_events_pkey" PRIMARY KEY ("id", "occurred_at")
) PARTITION BY RANGE ("occurred_at");
--> statement-breakpoint
CREATE TABLE "public"."a1_public_events_202611" PARTITION OF "public"."a1_public_events" FOR VALUES FROM ('2026-11-01 00:00:00+00') TO ('2026-12-01 00:00:00+00');
--> statement-breakpoint
CREATE TABLE "public"."a1_public_events_default" PARTITION OF "public"."a1_public_events" DEFAULT;
`;

interface Folder {
  dir: string;
  migrations: string;
  /** The file `generate --custom` made, relative to the migrations folder. */
  custom: string;
  remove(): void;
}

/** A copy of the real migrations folder with the stand-in added as a custom migration, made by drizzle-kit itself. */
async function folderWithStandIn(): Promise<Folder> {
  const scratch = makeScratchFolder();
  const migrations = path.join(scratch.dir, "drizzle");
  cpSync(realMigrations, migrations, { recursive: true });
  const before = listFiles(migrations);
  const config = writeConfig(scratch.dir, { schema: realSchema, out: migrations });
  const made = await runKit(["generate", "--custom", "--name", "a1_stand_in", "--config", config]);
  expect(made.code, made.output).toBe(0);
  const added = listFiles(migrations).filter((file) => !before.includes(file));
  const custom = added.find((file) => file.endsWith(".sql"));
  expect(custom, `generate --custom wrote ${added.join(", ")}`).toBeDefined();
  const file = path.join(migrations, custom!);
  writeFileSync(file, `${readFileSync(file, "utf8")}\n${STAND_IN}`);
  return { dir: scratch.dir, migrations, custom: custom!, remove: scratch.remove };
}

async function migrated(migrations: string): Promise<ThrowawayDatabase> {
  const database = await databases.create();
  await runMigrations({ connectionString: database.url, migrationsFolder: migrations });
  return database;
}

describe("A1: a hand-written PARTITION BY migration survives drizzle-kit generate", SLOW, () => {
  it("generate --custom adds one empty migration (SQL, snapshot, journal entry); filled with partitioned tables, a second generate says No schema changes and writes nothing", async () => {
    const folder = await folderWithStandIn();
    try {
      // RESULT: one .sql file, one snapshot and a changed journal (what --custom makes). Its number is the one after the
      // real folder's last migration, read from the real journal (it was a fixed 0006 until orgs-and-invites stop 2 added
      // 0006 and 0007): the real 0005 is the audit migration, itself made the same way.
      const next = String(
        (
          JSON.parse(readFileSync(path.join(realMigrations, "meta", "_journal.json"), "utf8")) as {
            entries: unknown[];
          }
        ).entries.length,
      ).padStart(4, "0");
      // 0011 is the hand-written demo grants of going-public stop 6.1 (0009 was orgs-and-invites stop 4b's), so the stand-in is 0012.
      expect(next).toBe("0012");
      expect(folder.custom).toBe(`${next}_a1_stand_in.sql`);
      expect(listFiles(folder.migrations)).toContain(`meta/${next}_snapshot.json`);
      const journal = JSON.parse(
        readFileSync(path.join(folder.migrations, "meta", "_journal.json"), "utf8"),
      ) as { entries: { tag: string }[] };
      expect(journal.entries.at(-1)?.tag).toBe(`${next}_a1_stand_in`);
      // The second generate, on the folder that now holds the hand-written partitioned tables:
      const check = await pendingMigrations(realSchema, folder.migrations);
      // RESULT: "No schema changes, nothing to migrate", no new file, exit 0. generate compares schema.ts with the
      // snapshots and never reads the SQL, so a hand-written table is invisible to it (A1).
      expect(check.output).toContain("No schema changes, nothing to migrate");
      expect(check.pending).toEqual([]);
      expect(check.code).toBe(0);
    } finally {
      folder.remove();
    }
  });

  it("CONTROL: with the custom migration in the folder, generate still sees a column added to schema.ts without a migration", async () => {
    const folder = await folderWithStandIn();
    try {
      const changed = path.join(folder.dir, "tables.ts");
      const original = readFileSync(realSchemaTables, "utf8");
      const edited = original.replace(
        '    name: text("name").notNull(),\n    // Who created the project;',
        '    name: text("name").notNull(),\n    description: text("description"),\n    // Who created the project;',
      );
      expect(edited).not.toBe(original);
      writeFileSync(changed, edited);
      const check = await pendingMigrations(changed, folder.migrations);
      expect(check.pending.some((file) => file.endsWith(".sql"))).toBe(true);
      expect(check.output).not.toContain("No schema changes");
    } finally {
      folder.remove();
    }
  });

  it("the real runMigrations applies the copy: the partitioned parents exist with their month and DEFAULT partitions", async () => {
    const folder = await folderWithStandIn();
    try {
      const database = await migrated(folder.migrations);
      const client = await database.connect();
      try {
        const { rows } = await client.query<{ child: string }>(
          `SELECT i.inhparent::regclass::text || ' <- ' || i.inhrelid::regclass::text AS child
             FROM pg_inherits i JOIN pg_partitioned_table p ON p.partrelid = i.inhparent ORDER BY 1`,
        );
        // pg-boss's own partitioned tables are not here: this database was migrated without the pg-boss step.
        expect(rows.map((row) => row.child)).toEqual([
          "a1_public_events <- a1_public_events_202611",
          "a1_public_events <- a1_public_events_default",
          "audit.a1_events <- audit.a1_events_202611",
          "audit.a1_events <- audit.a1_events_default",
          "audit.audit_logs <- audit.audit_logs_default",
          "audit.audit_subjects <- audit.audit_subjects_default",
        ]);
      } finally {
        await client.end();
      }
    } finally {
      folder.remove();
    }
  });

  it("drift prong 2 lists a hand-written partitioned table of public with its partitions; CONTROL: the real folder's dump does not", async () => {
    const folder = await folderWithStandIn();
    try {
      const withStandIn = await migrated(folder.migrations);
      const real = await migrated(realMigrations);
      const [a, b] = [await withStandIn.connect(), await real.connect()];
      try {
        const dump = await dumpCatalog(a);
        expect(dump).toContain(
          "partitioned table a1_public_events\n  partition by RANGE (occurred_at)",
        );
        expect(dump).toContain(
          "table a1_public_events_202611\n  partition of a1_public_events FOR VALUES FROM",
        );
        expect(dump).toContain(
          "table a1_public_events_default\n  partition of a1_public_events DEFAULT",
        );
        expect(await dumpCatalog(b)).not.toContain("a1_public_events");
      } finally {
        await a.end();
        await b.end();
      }
    } finally {
      folder.remove();
    }
  });

  it("drift prong 2 reads schema audit (the gap of stop 1, closed in stop 2): a hand-written audit table and its partitions are in the dump; CONTROL: the real folder's dump has the real audit tables and not the stand-in", async () => {
    // Stop 1 recorded the opposite as a KNOWN GAP (dumpCatalog read `public` only). Stop 2 extended the dump to
    // `audit` and turned this test around, so a hand-edited audit migration is now a difference in prong 2.
    const folder = await folderWithStandIn();
    try {
      const withStandIn = await migrated(folder.migrations);
      const real = await migrated(realMigrations);
      const [a, b] = [await withStandIn.connect(), await real.connect()];
      try {
        const dump = await dumpCatalog(a);
        expect(dump).toContain(
          "partitioned table audit.a1_events\n  partition by RANGE (occurred_at)",
        );
        expect(dump).toContain(
          "table audit.a1_events_202611\n  partition of audit.a1_events FOR VALUES FROM",
        );
        expect(dump).toContain(
          "table audit.a1_events_default\n  partition of audit.a1_events DEFAULT",
        );
        expect(dump).toContain("table audit.a1_plain\n");
        const realDump = await dumpCatalog(b);
        expect(realDump).not.toContain("a1_events");
        expect(realDump).toContain("partitioned table audit.audit_logs\n");
        expect(realDump).toContain(
          "table audit.audit_logs_default\n  partition of audit.audit_logs DEFAULT",
        );
      } finally {
        await a.end();
        await b.end();
      }
    } finally {
      folder.remove();
    }
  });
});

/** The schemaFilter of the REAL drizzle.config.ts, read by importing it (not by a text match). */
async function realSchemaFilter(): Promise<unknown> {
  const url = pathToFileURL(path.join(packageRoot, "drizzle.config.ts")).href;
  const module = (await import(url)) as { default: { schemaFilter?: unknown } };
  return module.default.schemaFilter;
}

describe("D9: schemaFilter keeps drizzle-kit's database commands out of schema audit", SLOW, () => {
  it('the real drizzle.config.ts names schemaFilter ["public"]', async () => {
    expect(await realSchemaFilter()).toEqual(["public"]);
  });

  it("generate with the real filter still says No schema changes for the real folder (generate never connects)", async () => {
    const scratch = makeScratchFolder();
    try {
      const out = path.join(scratch.dir, "drizzle");
      cpSync(realMigrations, out, { recursive: true });
      const config = writeConfig(scratch.dir, {
        schema: realSchema,
        out,
        schemaFilter: (await realSchemaFilter()) as string[],
      });
      const result = await runKit(["generate", "--config", config]);
      expect(result.output).toContain("No schema changes, nothing to migrate");
    } finally {
      scratch.remove();
    }
  });

  async function pull(database: ThrowawayDatabase, schemaFilter: string[]): Promise<string> {
    const scratch = makeScratchFolder();
    try {
      const out = path.join(scratch.dir, "pulled");
      const config = writeConfig(scratch.dir, {
        schema: realSchema,
        out,
        schemaFilter,
        databaseUrl: database.url,
      });
      const result = await runKit(["pull", "--config", config]);
      expect(result.code, result.output).toBe(0);
      return listFiles(out)
        .filter((file) => file.endsWith(".ts"))
        .map((file) => readFileSync(path.join(out, file), "utf8"))
        .join("\n");
    } finally {
      scratch.remove();
    }
  }

  it("pull with the real filter describes public and nothing of audit; CONTROL: with audit added to the filter, it describes the audit table", async () => {
    const folder = await folderWithStandIn();
    try {
      const database = await migrated(folder.migrations);
      const withReal = await pull(database, (await realSchemaFilter()) as string[]);
      expect(withReal).toContain("organizations");
      expect(withReal).not.toContain("a1_plain");
      expect(withReal).not.toContain('pgSchema("audit")');
      const withAudit = await pull(database, ["public", "audit"]);
      expect(withAudit).toContain("a1_plain");
      // RECORDED FACT (drizzle-kit 0.31.11): with no schemaFilter at all, pull also stays in public. So the config
      // line makes today's default explicit and reviewable, and this test catches a drizzle-kit upgrade that changes
      // it; it is not a protection the default lacks (note N260).
      expect(await pull(database, undefined as unknown as string[])).not.toContain("a1_plain");
    } finally {
      folder.remove();
    }
  });

  async function push(database: ThrowawayDatabase, schemaFilter: string[]) {
    const scratch = makeScratchFolder();
    try {
      const config = writeConfig(scratch.dir, {
        schema: realSchema,
        out: path.join(scratch.dir, "unused"),
        schemaFilter,
        databaseUrl: database.url,
      });
      // `push` is banned for every real database (note N56). It runs here only on a throwaway database, to show what
      // the filter protects.
      return await runKit(["push", "--config", config, "--force", "--verbose"]);
    } finally {
      scratch.remove();
    }
  }

  const auditState = async (database: ThrowawayDatabase) => {
    const client = await database.connect();
    try {
      const { rows } = await client.query<{ name: string }>(
        `SELECT c.relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'audit' AND c.relkind IN ('r', 'p') ORDER BY 1`,
      );
      const events = await client
        .query<{ n: number }>("SELECT count(*)::int AS n FROM audit.a1_events")
        .then((r) => r.rows[0]!.n)
        .catch(() => -1);
      return { tables: rows.map((row) => row.name), events };
    } finally {
      await client.end();
    }
  };

  it("push with the real filter leaves the audit schema, its partitions and its rows alone; CONTROL: with audit in the filter, push changes it", async () => {
    const folder = await folderWithStandIn();
    try {
      const database = await migrated(folder.migrations);
      const seed = await database.connect();
      try {
        const org = await seed.query<{ id: string }>(
          "INSERT INTO organizations (name) VALUES ('A1') RETURNING id",
        );
        await seed.query(
          "INSERT INTO audit.a1_events (occurred_at, organization_id) VALUES ('2026-11-15+00', $1)",
          [org.rows[0]!.id],
        );
      } finally {
        await seed.end();
      }
      const before = await auditState(database);
      // Since stop 2 the schema also holds the real audit tables of 0005, which the filter must protect too.
      expect(before).toEqual({
        tables: [
          "a1_events",
          "a1_events_202611",
          "a1_events_default",
          "a1_plain",
          "audit_logs",
          "audit_logs_default",
          "audit_subjects",
          "audit_subjects_default",
        ],
        events: 1,
      });
      await push(database, (await realSchemaFilter()) as string[]);
      expect(await auditState(database)).toEqual(before);
      // CONTROL (note N55 again, on the planned layout): with audit in the filter, push drops the plain table and both
      // partitions with the row in them, keeps only the partitioned parent (which it cannot describe), and then fails
      // to drop the schema.
      const control = await push(database, ["public", "audit"]);
      expect(await auditState(database), control.output).toEqual({
        tables: ["a1_events", "audit_logs", "audit_subjects"],
        events: 0,
      });
      expect(control.output).toContain('DROP TABLE "audit"."a1_events_202611" CASCADE');
    } finally {
      folder.remove();
    }
  });
});
