import { cpSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runMigrations } from "../src/index.js";
import config from "../spike/drizzle.config.js";
import { dumpCatalog } from "./support/catalog.js";
import {
  assertSpikeDatabaseName,
  createdAt,
  dropStaleThrowawayDatabases,
  databaseExists,
  dropDatabase,
  urlForDatabase,
  requireDatabase,
  trackThrowawayDatabases,
  type ThrowawayDatabase,
} from "./support/database.js";
import {
  listFiles,
  makeScratchFolder,
  packageRoot,
  pendingMigrations,
  runKit,
  spikeMigrations,
  spikeSchema,
  writeConfig,
} from "./support/kit.js";

// Runnable spike, sub-step B (assumptions 16 and 3; checklist S6; candidate amendments A1 and A2).
// Real PostgreSQL from docker compose, a throwaway database per test group, the real drizzle-kit command
// line. Every check has a negative control: a deliberately broken variant that must be caught.
// These tests fail loudly when the database is unreachable. They never skip.

const SLOW = { timeout: 180_000 };

const expectedCatalog = readFileSync(
  path.join(packageRoot, "spike", "expected-catalog.txt"),
  "utf8",
);

/** How many migrations the committed journal lists. */
function journalLength(): number {
  const journal = JSON.parse(
    readFileSync(path.join(spikeMigrations, "meta", "_journal.json"), "utf8"),
  ) as { entries: unknown[] };
  return journal.entries.length;
}

async function migrated(database: ThrowawayDatabase, folder: string = spikeMigrations) {
  await runMigrations({ connectionString: database.url, migrationsFolder: folder });
}

async function scalar<T>(database: ThrowawayDatabase, sql: string): Promise<T> {
  const client = await database.connect();
  try {
    const result = await client.query(sql);
    return result.rows[0][Object.keys(result.rows[0])[0]!] as T;
  } finally {
    await client.end();
  }
}

describe("the test database is the pinned, real PostgreSQL", () => {
  it("is PostgreSQL 18.x (the version of compose.yaml and CI)", async () => {
    const version = await requireDatabase();
    expect(version).toMatch(/^18\./);
  });
});

describe("migrations run on a real PostgreSQL (assumptions 3 and 16, S6)", SLOW, () => {
  const databases = trackThrowawayDatabases();
  afterAll(() => databases.finish(), 120_000);

  it("migrates an empty database with the reviewed SQL, in journal order, once each", async () => {
    const database = await databases.create();
    await migrated(database);

    const client = await database.connect();
    try {
      const tables = await client.query(
        "SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND relkind IN ('r', 'p') AND NOT relispartition ORDER BY 1",
      );
      expect(tables.rows.map((row) => row.relname)).toEqual([
        "spike_audit_like",
        "spike_organizations",
        "spike_projects",
        "spike_task_notes",
        "spike_tasks",
        "spike_users_citext",
        "spike_users_lower",
      ]);
      const applied = await client.query(
        "SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations",
      );
      expect(applied.rows[0].n).toBe(journalLength());
    } finally {
      await client.end();
    }

    await migrated(database); // a second run applies nothing
    expect(
      await scalar<number>(database, "SELECT count(*)::int FROM drizzle.__drizzle_migrations"),
    ).toBe(journalLength());
  });

  it("the migrate and drop commands refuse any database that is not a spike database", () => {
    for (const name of [
      "saas_dev",
      "postgres",
      "template1",
      "spike_",
      "spike_X",
      "spike_a;drop",
      undefined,
    ]) {
      expect(() => assertSpikeDatabaseName(name), String(name)).toThrow(/only spike_\* databases/);
    }
    expect(() => assertSpikeDatabaseName("spike_0a1b2c3d4e5f")).not.toThrow();
  });

  it("sweeps a stale throwaway database, and leaves a fresh one and one that is in use", async () => {
    const { Client } = await import("pg");
    const { adminUrl } = await import("./support/database.js");
    const make = async (name: string) => {
      const admin = new Client({ connectionString: adminUrl() });
      await admin.connect();
      try {
        await admin.query(`CREATE DATABASE ${name}`);
      } finally {
        await admin.end();
      }
    };
    const now = Date.now();
    const stale = `spike_${(now - 2 * 3_600_000).toString(36)}_aaaaaaaa`;
    const staleInUse = `spike_${(now - 2 * 3_600_000).toString(36)}_bbbbbbbb`;
    const fresh = `spike_${now.toString(36)}_cccccccc`;
    for (const name of [stale, staleInUse, fresh]) await make(name);
    const inUse = new Client({ connectionString: urlForDatabase(staleInUse) });
    await inUse.connect();
    try {
      expect(createdAt(stale)).toBe(now - 2 * 3_600_000);
      expect(createdAt("saas_dev")).toBeUndefined();
      // Test files run in several processes at once, and each sweeps stale spike_* databases when it creates
      // its first one, so another process may have dropped `stale` before this call. So the test asserts the
      // final state, not who dropped it; the returned names only have to leave out what must not be dropped.
      const dropped = await dropStaleThrowawayDatabases(3_600_000, now);
      expect(dropped).not.toContain(fresh);
      expect(dropped).not.toContain(staleInUse);
      expect(await databaseExists(stale)).toBe(false);
      expect(await databaseExists(staleInUse)).toBe(true); // somebody is connected: not touched
      expect(await databaseExists(fresh)).toBe(true); // not old enough: not touched
    } finally {
      await inUse.end();
      await dropDatabase(staleInUse);
      await dropDatabase(fresh);
    }
  });

  it("drops the throwaway database it created (no leftovers)", async () => {
    const database = await databases.create();
    expect(await databaseExists(database.name)).toBe(true);
    await database.drop();
    expect(await databaseExists(database.name)).toBe(false);
  });
});

describe("drift check, prong 1: drizzle-kit generate finds nothing to add (S6, 16g)", SLOW, () => {
  const databases = trackThrowawayDatabases();
  afterAll(() => databases.finish(), 120_000);

  it("after a fresh database is migrated, generate produces no new migration", async () => {
    const database = await databases.create();
    await migrated(database);

    const check = await pendingMigrations();
    expect(check.output).toContain("No schema changes, nothing to migrate");
    expect(check.pending).toEqual([]);
    expect(check.code).toBe(0);
  });

  it("negative control: a schema change without a migration is detected", async () => {
    const scratch = makeScratchFolder();
    try {
      const changed = path.join(scratch.dir, "schema.ts");
      const original = readFileSync(spikeSchema, "utf8");
      const edited = original.replace(
        'name: text("name").notNull(),\n    createdAt',
        'name: text("name").notNull(),\n    description: text("description"),\n    createdAt',
      );
      expect(edited).not.toBe(original); // the edit really happened
      writeFileSync(changed, edited);

      const check = await pendingMigrations(changed);
      expect(check.pending.some((file) => file.endsWith(".sql"))).toBe(true);
      expect(check.output).toContain("spike_projects");
      expect(check.output).not.toContain("No schema changes");
    } finally {
      scratch.remove();
    }
  });

  it("the check runs on a copy: the real migrations folder is unchanged after a failing run", async () => {
    const before = listFiles(spikeMigrations);
    const scratch = makeScratchFolder();
    try {
      const changed = path.join(scratch.dir, "schema.ts");
      writeFileSync(
        changed,
        readFileSync(spikeSchema, "utf8").replace(
          'name: text("name").notNull(),\n    createdAt',
          'name: text("name").notNull(),\n    extra: text("extra"),\n    createdAt',
        ),
      );
      await pendingMigrations(changed);
    } finally {
      scratch.remove();
    }
    expect(listFiles(spikeMigrations)).toEqual(before);
  });
});

describe(
  "drift check, prong 2: the migrated database matches the expected catalog (S6, 16g)",
  SLOW,
  () => {
    const databases = trackThrowawayDatabases();
    afterAll(() => databases.finish(), 120_000);

    it("a fresh database migrated by the committed SQL has exactly the expected tables, columns, constraints and indexes", async () => {
      const database = await databases.create();
      await migrated(database);
      const client = await database.connect();
      try {
        expect(await dumpCatalog(client)).toBe(expectedCatalog);
      } finally {
        await client.end();
      }
    });

    it("negative control: a migration whose SQL was edited by hand no longer matches, and generate cannot see it", async () => {
      const scratch = makeScratchFolder();
      const database = await databases.create();
      try {
        const copy = path.join(scratch.dir, "drizzle");
        cpSync(spikeMigrations, copy, { recursive: true });
        const sqlFile = path.join(copy, "0000_spike_initial.sql");
        const original = readFileSync(sqlFile, "utf8");
        const edited = original.replace(
          'CREATE TABLE "spike_projects" (\n\t"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,\n\t"organization_id" uuid NOT NULL,\n\t"name" text NOT NULL,',
          'CREATE TABLE "spike_projects" (\n\t"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,\n\t"organization_id" uuid NOT NULL,\n\t"name" varchar(10) NOT NULL,',
        );
        expect(edited).not.toBe(original);
        writeFileSync(sqlFile, edited);

        await migrated(database, copy);
        const client = await database.connect();
        try {
          const dump = await dumpCatalog(client);
          expect(dump).not.toBe(expectedCatalog);
          expect(dump).toContain("column name character varying(10) NOT NULL");
        } finally {
          await client.end();
        }

        // Prong 1 is blind to this edit: the snapshot and the schema still agree with each other.
        const check = await pendingMigrations(spikeSchema, copy);
        expect(check.pending).toEqual([]);
      } finally {
        scratch.remove();
      }
    });
  },
);

describe("a hand-written PARTITION BY table survives drizzle-kit (A1, 16f)", SLOW, () => {
  const databases = trackThrowawayDatabases();
  afterAll(() => databases.finish(), 120_000);

  const filter = config.tablesFilter as string[];

  async function migratedWithRow() {
    const database = await databases.create();
    await migrated(database);
    const client = await database.connect();
    try {
      await client.query(
        "INSERT INTO spike_audit_like (id, occurred_at, organization_id, action) VALUES (1, '2026-10-15T12:00:00Z', gen_random_uuid(), 'spike.row')",
      );
    } finally {
      await client.end();
    }
    return database;
  }

  async function push(database: ThrowawayDatabase, tablesFilter?: string[]) {
    const scratch = makeScratchFolder();
    try {
      const file = writeConfig(scratch.dir, {
        schema: spikeSchema,
        out: spikeMigrations,
        databaseUrl: database.url,
        ...(tablesFilter ? { tablesFilter } : {}),
      });
      return await runKit(["push", "--config", file, "--force", "--verbose"]);
    } finally {
      scratch.remove();
    }
  }

  it("is plain SQL in a migration, is not in the TypeScript schema, and exists as a partitioned table", async () => {
    expect(readFileSync(spikeSchema, "utf8")).not.toContain("spike_audit_like");
    expect(listFiles(spikeMigrations).some((file) => file.includes("partitioned_stand_in"))).toBe(
      true,
    );
    const database = await databases.create();
    await migrated(database);
    expect(
      await scalar<string>(
        database,
        "SELECT relkind::text FROM pg_class WHERE relname = 'spike_audit_like'",
      ),
    ).toBe("p");
  });

  it("generate leaves it alone: no new migration, no mention of it", async () => {
    const check = await pendingMigrations();
    expect(check.pending).toEqual([]);
    expect(check.output).not.toContain("spike_audit_like");
  });

  it("the committed tablesFilter covers the parent and its partitions", () => {
    expect(filter).toEqual(["!spike_audit_like*"]);
  });

  it("push WITH the tablesFilter never mentions the partitioned table: it, its partitions and its row stay", async () => {
    const database = await migratedWithRow();
    const result = await push(database, filter);
    expect(result.output).not.toContain("spike_audit_like");
    expect(await scalar<number>(database, "SELECT count(*)::int FROM spike_audit_like")).toBe(1);
    expect(
      await scalar<number>(
        database,
        "SELECT count(*)::int FROM pg_inherits WHERE inhparent = 'spike_audit_like'::regclass",
      ),
    ).toBe(2);
  });

  it("FINDING (16g, issue #6256): on a database that matches the schema, push proposes to drop and re-create the composite foreign keys", async () => {
    const database = await migratedWithRow();
    const result = await push(database, filter);
    // The stable finding: both composite foreign keys, the ones that keep one organization's rows away from
    // another's, are on the list to be dropped and added again, with their exact names and columns.
    for (const [name, columns] of [
      ["spike_tasks_project_fk", '"organization_id","project_id"'],
      ["spike_task_notes_task_fk", '"organization_id","task_id"'],
    ] as const) {
      expect(result.output).toContain(`DROP CONSTRAINT "${name}"`);
      expect(result.output).toContain(`ADD CONSTRAINT "${name}" FOREIGN KEY (${columns})`);
    }
    // What push does with that list is NOT asserted: it depends on the server, not on the schema. drizzle-kit
    // reads the columns of a unique constraint from an unordered catalog join, and the order that join returns
    // follows the OID of the constraint. On a server with a high OID counter (a long-lived development
    // database) the order is reversed, push also proposes the unique constraints, and PostgreSQL refuses the
    // first statement (2BP01, "cannot drop constraint"), so nothing changes. On a fresh server (CI) it proposes
    // only the foreign keys and APPLIES them. Neither is a safeguard. The guard below only says that push ended
    // in one of those two known ways, not in a third one nobody has looked at.
    expect(result.output).toMatch(/cannot drop constraint|Changes applied/);
  });

  it("negative control: push WITHOUT the tablesFilter drops the partitions and the row with them", async () => {
    const database = await migratedWithRow();
    const result = await push(database);
    expect(result.output).toContain('DROP TABLE "spike_audit_like_2026_10"');
    expect(result.output).toContain('DROP TABLE "spike_audit_like_default"');
    expect(await scalar<number>(database, "SELECT count(*)::int FROM spike_audit_like")).toBe(0);
    expect(
      await scalar<number>(
        database,
        "SELECT count(*)::int FROM pg_inherits WHERE inhparent = 'spike_audit_like'::regclass",
      ),
    ).toBe(0);
  });
});
