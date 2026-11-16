import { cpSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AUTH_TOKEN_PURPOSES, ROLES } from "@saas/shared";
import { afterAll, describe, expect, inject, it } from "vitest";
import { createAuditPartitionsAhead } from "../src/audit-maintenance.js";
import { runMigrations } from "../src/ops.js";
import { dumpCatalog } from "./support/catalog.js";
import { trackThrowawayDatabases } from "./support/database.js";
import { trackClones } from "./support/harness.js";
import {
  expectedCatalogFile,
  listFiles,
  makeScratchFolder,
  pendingMigrations,
  realMigrations,
  realSchema,
  realSchemaTables,
} from "./support/kit.js";

// The migration drift check on the REAL schema and migrations (data foundation sub-step 3; ADR 0007 amendment A2,
// notes N55 and N127). It has two prongs because `drizzle-kit generate` compares schema.ts with the migration
// snapshots and never connects to a database:
//   prong 1: `generate` on a copy of the real migrations folder produces nothing, so schema.ts and the snapshots agree;
//   prong 2: the SQL really applied is dumped from the catalog and equals packages/db/expected-catalog.txt, so a
//            migration whose SQL was edited by hand (which prong 1 cannot see) is caught.
// Each prong has a negative control. The from-scratch check is here too: the real folder applied to an EMPTY
// database, not only the template the harness builds, gives the same catalog, and a second run applies nothing.
// Regenerate the expected catalog with EXPECTED_CATALOG_WRITE=1 (the test then fails once, on purpose).

const SLOW = { timeout: 300_000 };
const expectedCatalog = () => readFileSync(expectedCatalogFile, "utf8").replace(/\r\n/g, "\n");
const journalLength = () =>
  (
    JSON.parse(readFileSync(path.join(realMigrations, "meta", "_journal.json"), "utf8")) as {
      entries: unknown[];
    }
  ).entries.length;

describe("drift prong 1: drizzle-kit generate finds nothing to add (S6)", SLOW, () => {
  it("for the committed schema, generate produces no new migration", async () => {
    const check = await pendingMigrations(realSchema, realMigrations);
    expect(check.output).toContain("No schema changes, nothing to migrate");
    expect(check.pending).toEqual([]);
    expect(check.code).toBe(0);
  });

  it("negative control: a column added to a copy of the schema without a migration is detected", async () => {
    const scratch = makeScratchFolder();
    try {
      const changed = path.join(scratch.dir, "tables.ts");
      const original = readFileSync(realSchemaTables, "utf8");
      const edited = original.replace(
        '    name: text("name").notNull(),\n    // Who created the project;',
        '    name: text("name").notNull(),\n    description: text("description"),\n    // Who created the project;',
      );
      expect(edited).not.toBe(original); // the edit really happened
      writeFileSync(changed, edited);
      const check = await pendingMigrations(changed, realMigrations);
      expect(check.pending.some((file) => file.endsWith(".sql"))).toBe(true);
      expect(check.output).toContain("projects");
      expect(check.output).not.toContain("No schema changes");
    } finally {
      scratch.remove();
    }
  });

  it("negative control: a changed CHECK without a migration is detected too", async () => {
    const scratch = makeScratchFolder();
    try {
      const changed = path.join(scratch.dir, "tables.ts");
      const original = readFileSync(realSchemaTables, "utf8");
      // Whatever the formatting, the first `<= 200` after the projects CHECK's name becomes `<= 100`.
      const at = original.indexOf('"projects_name_check"');
      expect(at).toBeGreaterThan(-1);
      const limit = original.indexOf("<= 200", at);
      expect(limit).toBeGreaterThan(at);
      const edited = `${original.slice(0, limit)}<= 100${original.slice(limit + "<= 200".length)}`;
      expect(edited).not.toBe(original);
      writeFileSync(changed, edited);
      const check = await pendingMigrations(changed, realMigrations);
      expect(check.pending.some((file) => file.endsWith(".sql"))).toBe(true);
    } finally {
      scratch.remove();
    }
  });

  it("the check runs on a copy: the real migrations folder is unchanged after a failing run", async () => {
    const before = listFiles(realMigrations);
    const scratch = makeScratchFolder();
    try {
      const changed = path.join(scratch.dir, "tables.ts");
      writeFileSync(
        changed,
        readFileSync(realSchemaTables, "utf8").replace(
          '    name: text("name").notNull(),\n    // Who created the project;',
          '    name: text("name").notNull(),\n    extra: text("extra"),\n    // Who created the project;',
        ),
      );
      await pendingMigrations(changed, realMigrations);
    } finally {
      scratch.remove();
    }
    expect(listFiles(realMigrations)).toEqual(before);
  });
});

describe("drift prong 2: the migrated database matches the expected catalog (S6)", SLOW, () => {
  const template = inject("saasTemplate");
  const clones = trackClones(template);
  const databases = trackThrowawayDatabases();
  afterAll(async () => {
    await clones.finish();
    await databases.finish();
  }, 120_000);

  it("a clone of the template, built by the real `ops migrate`, has exactly the expected tables, columns, constraints and indexes", async () => {
    const clone = await clones.create();
    const admin = await clone.connect("admin");
    try {
      const dump = await dumpCatalog(admin);
      if (process.env["EXPECTED_CATALOG_WRITE"] === "1") {
        writeFileSync(expectedCatalogFile, dump, "utf8");
        throw new Error(
          `EXPECTED_CATALOG_WRITE=1: ${expectedCatalogFile} was rewritten from a migrated clone. This test fails on purpose, so a rewrite never passes by itself: read \`git diff\`, then run again without the variable.`,
        );
      }
      expect(dump).toBe(expectedCatalog());
    } finally {
      await admin.end();
    }
  });

  it("from scratch: the real folder applied to an EMPTY database, with the audit months of ops migrate, gives the same catalog, and a second run applies nothing", async () => {
    const database = await databases.create();
    await runMigrations({ connectionString: database.url, migrationsFolder: realMigrations });
    // The create-ahead of ops migrate, at a fixed month far from the template's (the next test uses two more).
    await createAuditPartitionsAhead({
      connectionString: database.url,
      now: new Date("2026-01-15T12:00:00Z"),
    });
    const client = await database.connect();
    try {
      expect(await dumpCatalog(client)).toBe(expectedCatalog());
      const count = () =>
        client
          .query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")
          .then((r) => r.rows[0].n as number);
      expect(await count()).toBe(journalLength());
      await runMigrations({ connectionString: database.url, migrationsFolder: realMigrations });
      expect(await count()).toBe(journalLength());
    } finally {
      await client.end();
    }
  });

  it("the calendar is normalised: databases migrated in two different months (2026-12 and 2031-07, across a year end) dump the same catalog as the template; CONTROL: a partition with a wrong bound is not hidden", async () => {
    const dumps: string[] = [];
    for (const now of ["2026-12-31T23:59:59Z", "2031-07-01T00:00:00Z"]) {
      const database = await databases.create();
      await runMigrations({ connectionString: database.url, migrationsFolder: realMigrations });
      const made = await createAuditPartitionsAhead({
        connectionString: database.url,
        now: new Date(now),
      });
      expect(made.createdMonths, now).toHaveLength(7);
      const client = await database.connect();
      try {
        dumps.push(await dumpCatalog(client));
        if (now.startsWith("2031")) {
          // CONTROL: a month partition of two months is not "that month", so its bound is written as it is.
          await client.query(
            `CREATE TABLE audit.audit_logs_203206 PARTITION OF audit.audit_logs
               FOR VALUES FROM ('2032-06-01 00:00:00+00') TO ('2032-08-01 00:00:00+00')`,
          );
          const wrong = await dumpCatalog(client);
          expect(wrong).not.toBe(expectedCatalog());
          expect(wrong).toContain(
            "FOR VALUES FROM ('2032-06-01 00:00:00+00') TO ('2032-08-01 00:00:00+00')",
          );
        }
      } finally {
        await client.end();
      }
    }
    expect(dumps[0]).toBe(dumps[1]);
    expect(dumps[0]).toBe(expectedCatalog());
    expect(dumps[0]).toContain("table audit.audit_logs_YYYYMM (x7)");
  });

  it("negative control: a migration whose SQL was edited by hand no longer matches, and generate cannot see it", async () => {
    const scratch = makeScratchFolder();
    const database = await databases.create();
    try {
      const copy = path.join(scratch.dir, "drizzle");
      cpSync(realMigrations, copy, { recursive: true });
      const sqlFile = path.join(copy, "0001_identity_tables.sql");
      const original = readFileSync(sqlFile, "utf8");
      const edited = original.replace(
        '\t"name" text NOT NULL,\n\t"created_by_user_id" uuid NOT NULL,',
        '\t"name" varchar(10) NOT NULL,\n\t"created_by_user_id" uuid NOT NULL,',
      );
      expect(edited).not.toBe(original);
      writeFileSync(sqlFile, edited);

      await runMigrations({ connectionString: database.url, migrationsFolder: copy });
      const client = await database.connect();
      try {
        const dump = await dumpCatalog(client);
        expect(dump).not.toBe(expectedCatalog());
        expect(dump).toContain("column name character varying(10) NOT NULL");
      } finally {
        await client.end();
      }

      // Prong 1 is blind to this edit: the snapshot and the schema still agree with each other.
      const check = await pendingMigrations(realSchema, copy);
      expect(check.pending).toEqual([]);
    } finally {
      scratch.remove();
    }
  });

  it("negative control: a constraint dropped by hand-edited SQL no longer matches either", async () => {
    const scratch = makeScratchFolder();
    const database = await databases.create();
    try {
      const copy = path.join(scratch.dir, "drizzle");
      cpSync(realMigrations, copy, { recursive: true });
      const sqlFile = path.join(copy, "0001_identity_tables.sql");
      const original = readFileSync(sqlFile, "utf8");
      const edited = original.replace(
        '\tCONSTRAINT "projects_organization_id_id_unique" UNIQUE("organization_id","id"),\n',
        "",
      );
      expect(edited).not.toBe(original);
      writeFileSync(sqlFile, edited);
      await runMigrations({ connectionString: database.url, migrationsFolder: copy });
      const client = await database.connect();
      try {
        const dump = await dumpCatalog(client);
        expect(dump).not.toBe(expectedCatalog());
        expect(dump).not.toContain("projects_organization_id_id_unique");
      } finally {
        await client.end();
      }
    } finally {
      scratch.remove();
    }
  });

  it("the purpose list in the database CHECK is exactly AUTH_TOKEN_PURPOSES, in order (ADR 0013: one source of truth)", async () => {
    const clone = await clones.create();
    const admin = await clone.connect("admin");
    try {
      const { rows } = await admin.query<{ def: string }>(
        "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'auth_tokens_purpose_check'",
      );
      expect(rows).toHaveLength(1);
      const inDatabase = [...rows[0]!.def.matchAll(/'([^']+)'/g)].map((m) => m[1]);
      expect(inDatabase).toEqual([...AUTH_TOKEN_PURPOSES]);
    } finally {
      await admin.end();
    }
  });

  it("the role list in the database CHECK is exactly ROLES, in order (ADR 0004 rule 7: one source of truth)", async () => {
    const clone = await clones.create();
    const admin = await clone.connect("admin");
    try {
      const { rows } = await admin.query<{ def: string }>(
        "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'memberships_role_check'",
      );
      expect(rows).toHaveLength(1);
      const inDatabase = [...rows[0]!.def.matchAll(/'([^']+)'/g)].map((m) => m[1]);
      expect(inDatabase).toEqual([...ROLES]);
    } finally {
      await admin.end();
    }
  });
});
