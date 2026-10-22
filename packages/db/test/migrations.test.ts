import { cpSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runMigrations } from "../src/index.js";
import config from "../spike/drizzle.config.js";
import { dumpCatalog } from "./support/catalog.js";
import {
  assertSpikeDatabaseName,
  createThrowawayDatabase,
  databaseExists,
  requireDatabase,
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

/** Created in beforeAll, dropped in afterAll, even when a test fails. */
function throwawayDatabases() {
  const created: ThrowawayDatabase[] = [];
  return {
    async create(): Promise<ThrowawayDatabase> {
      const database = await createThrowawayDatabase();
      created.push(database);
      return database;
    },
    async dropAll() {
      await Promise.all(created.map((database) => database.drop()));
    },
    names: () => created.map((database) => database.name),
  };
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
  const databases = throwawayDatabases();
  afterAll(() => databases.dropAll());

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
      ]);
      const applied = await client.query(
        "SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations",
      );
      expect(applied.rows[0].n).toBe(2);
    } finally {
      await client.end();
    }

    await migrated(database); // a second run applies nothing
    expect(
      await scalar<number>(database, "SELECT count(*)::int FROM drizzle.__drizzle_migrations"),
    ).toBe(2);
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

  it("drops the throwaway database it created (no leftovers)", async () => {
    const database = await databases.create();
    expect(await databaseExists(database.name)).toBe(true);
    await database.drop();
    expect(await databaseExists(database.name)).toBe(false);
  });
});

describe("drift check, prong 1: drizzle-kit generate finds nothing to add (S6, 16g)", SLOW, () => {
  const databases = throwawayDatabases();
  afterAll(() => databases.dropAll());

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
    const databases = throwawayDatabases();
    afterAll(() => databases.dropAll());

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
  const databases = throwawayDatabases();
  afterAll(() => databases.dropAll());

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

  it("push WITH the tablesFilter changes nothing: the table, its partitions and its row stay", async () => {
    const database = await migratedWithRow();
    const result = await push(database, filter);
    expect(result.code).toBe(0);
    expect(result.output).toContain("No changes detected");
    expect(await scalar<number>(database, "SELECT count(*)::int FROM spike_audit_like")).toBe(1);
    expect(
      await scalar<number>(
        database,
        "SELECT count(*)::int FROM pg_inherits WHERE inhparent = 'spike_audit_like'::regclass",
      ),
    ).toBe(2);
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
